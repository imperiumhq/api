export type Row = Record<string, string | null>
export type Tables = Record<string, Row[]>

export class DumpError extends Error {}

export type Want = { max: number; tail?: boolean }

const MAX_STATEMENT = 128 * 1024 * 1024
const HEAD = 256

const ESCAPES: Record<string, string> = { '0': '\0', n: '\n', r: '\r', t: '\t', b: '\b', Z: '\x1a' }

const NAME = '(?:`((?:[^`]|``)+)`|"([^"]+)"|([A-Za-z0-9_$]+))'
const INTO = new RegExp(`^(?:INSERT|REPLACE)\\s+(?:(?:LOW_PRIORITY|DELAYED|HIGH_PRIORITY|IGNORE)\\s+)*INTO\\s+${NAME}(?:\\s*\\.\\s*${NAME})?\\s*`, 'i')
const CREATE = new RegExp(`^CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${NAME}(?:\\s*\\.\\s*${NAME})?\\s*\\(`, 'i')
const USE = new RegExp(`^USE\\s+${NAME}`, 'i')

const nameAt = (m: RegExpExecArray, i: number) => (m[i]?.replace(/``/g, '`') ?? m[i + 1] ?? m[i + 2]) || undefined

const target = (m: RegExpExecArray) => {
  const a = nameAt(m, 1)!
  const b = nameAt(m, 4)
  return b ? { db: a as string | undefined, table: b } : { db: undefined, table: a }
}

const NOT_COLUMNS = /^(PRIMARY|UNIQUE|KEY|INDEX|FULLTEXT|SPATIAL|CONSTRAINT|CHECK|FOREIGN|PERIOD)\b/i

function skipQuoted(s: string, i: number): number {
  const q = s[i]!
  for (i++; i < s.length; i++) {
    const c = s[i]
    if (c === '\\' && q !== '`') i++
    else if (c === q) {
      if (s[i + 1] === q) i++
      else return i + 1
    }
  }
  throw new DumpError('The dump ends in the middle of some text.')
}

export function columnsOf(create: string, from: number): string[] {
  const out: string[] = []
  let depth = 0
  let start = from
  const take = (end: number) => {
    const def = create.slice(start, end).trim()
    const m = new RegExp(`^${NAME}\\s`).exec(def)
    if (m && (def[0] === '`' || def[0] === '"' || !NOT_COLUMNS.test(def))) out.push(nameAt(m, 1)!)
  }
  for (let i = from; i < create.length; ) {
    const c = create[i]!
    if (c === "'" || c === '"' || c === '`') {
      i = skipQuoted(create, i)
      continue
    }
    if (c === '(') depth++
    else if (c === ')') {
      if (!depth) {
        take(i)
        return out
      }
      depth--
    } else if (c === ',' && !depth) {
      take(i)
      start = i + 1
    }
    i++
  }
  throw new DumpError('A table definition in the dump is cut off.')
}

function readText(s: string, at: number): [string, number] {
  const q = s[at]!
  let i = at + 1
  let from = i
  let out = ''
  for (;;) {
    const c = s[i]
    if (c === undefined) throw new DumpError('The dump ends in the middle of some text.')
    if (c === '\\') {
      const n = s[i + 1]
      if (n === undefined) throw new DumpError('The dump ends in the middle of some text.')
      out += s.slice(from, i) + (n === '%' || n === '_' ? `\\${n}` : (ESCAPES[n] ?? n))
      i += 2
      from = i
    } else if (c === q) {
      if (s[i + 1] === q) {
        out += s.slice(from, i + 1)
        i += 2
        from = i
      } else return [out + s.slice(from, i), i + 1]
    } else i++
  }
}

const space = /\s*/y
const bare = /[^\s,()'"`]+/y

const gap = (s: string, i: number) => {
  space.lastIndex = i
  space.exec(s)
  return space.lastIndex
}

function readValue(s: string, at: number): [string | null, number] {
  let i = gap(s, at)
  if (s[i] === "'" || s[i] === '"') return readText(s, i)
  bare.lastIndex = i
  const word = bare.exec(s)?.[0]
  if (!word) throw new DumpError('A row in the dump could not be read.')
  i += word.length
  if (word[0] === '_' && /^_[a-z0-9]+$/i.test(word)) {
    const next = gap(s, i)
    if (s[next] === "'" || s[next] === '"') return readText(s, next)
    return readValue(s, next)
  }
  if (/^[xb]$/i.test(word) && s[i] === "'") {
    const [text, end] = readText(s, i)
    return [word.toLowerCase() === 'x' ? Buffer.from(text, 'hex').toString('utf8') : String(parseInt(text || '0', 2)), end]
  }
  if (/^null$/i.test(word)) return [null, i]
  if (/^true$/i.test(word)) return ['1', i]
  if (/^false$/i.test(word)) return ['0', i]
  if (/^0x[0-9a-f]*$/i.test(word)) return [Buffer.from(word.slice(2), 'hex').toString('utf8'), i]
  if (/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(word)) return [word, i]
  throw new DumpError('A row in the dump holds something that is not a plain value.')
}

export class DumpReader {
  private buf = ''
  private pos = 0
  private start = 0
  private mode: '' | "'" | '"' | '`' | '--' | '/*' = ''
  private blank = true
  private skip: boolean | null = null
  private end = ';'
  private db = ''
  private columns = new Map<string, string[]>()
  private found = new Map<string, Tables>()
  rows = 0
  chars = 0

  constructor(
    private wanted: Record<string, Want>,
    private maxChars = 1024 * 1024 * 1024,
  ) {}

  write(text: string) {
    this.buf += text
    this.scan(false)
    const cut = this.skip === true ? this.pos : this.start
    if (cut > 0) {
      this.buf = this.buf.slice(cut)
      this.pos -= cut
      this.start = this.skip === true ? 0 : this.start - cut
    }
    if (this.buf.length > MAX_STATEMENT) throw new DumpError('One statement in the dump is over 128 MB. Make the dump again without --max-allowed-packet or --net-buffer-length.')
  }

  finish() {
    this.scan(true)
    if (this.mode === "'" || this.mode === '"' || this.mode === '`') throw new DumpError('The dump is cut off. Make it again and check that it finished.')
    if (!this.blank && this.skip !== true) this.statement(this.buf.slice(this.start, this.pos))
    this.buf = ''
  }

  private scan(last: boolean) {
    const s = this.buf
    const stop = last ? s.length : s.length - 2
    let i = this.pos
    while (i < stop) {
      if (this.mode === "'" || this.mode === '"' || this.mode === '`') {
        const q = this.mode
        while (i < stop) {
          const c = s[i]
          if (c === '\\' && q !== '`') i += 2
          else if (c === q) {
            if (s[i + 1] === q) i += 2
            else {
              i++
              this.mode = ''
              break
            }
          } else i++
        }
        continue
      }
      if (this.mode === '--') {
        const n = s.indexOf('\n', i)
        i = n < 0 ? stop : n + 1
        if (n >= 0) this.mode = ''
        if (this.blank) this.start = i
        continue
      }
      if (this.mode === '/*') {
        const n = s.indexOf('*/', i)
        i = n < 0 ? Math.max(i, stop) : n + 2
        if (n >= 0) this.mode = ''
        if (this.blank) this.start = i
        continue
      }
      const c = s[i]!
      if (this.blank) {
        if (c === ' ' || c === '\n' || c === '\r' || c === '\t' || c === '\ufeff') {
          this.start = ++i
          continue
        }
        if (c === 'D' || c === 'd') {
          const line = s.indexOf('\n', i)
          const word = s.slice(i, i + 9).toUpperCase()
          if ('DELIMITER'.startsWith(word) || word === 'DELIMITER') {
            if (line < 0 && !last) break
            const m = /^DELIMITER\s+(\S+)/i.exec(s.slice(i, line < 0 ? s.length : line))
            if (m) {
              this.end = m[1]!
              i = line < 0 ? s.length : line + 1
              this.start = i
              continue
            }
          }
        }
      }
      if (c === '-' && s[i + 1] === '-' && (s[i + 2] === undefined || /\s/.test(s[i + 2]!))) this.mode = '--'
      else if (c === '#') this.mode = '--'
      else if (c === '/' && s[i + 1] === '*') {
        this.mode = '/*'
        i += 2
      } else if (s.startsWith(this.end, i)) {
        if (!this.blank && this.skip !== true) this.statement(s.slice(this.start, i))
        i += this.end.length
        this.start = i
        this.blank = true
        this.skip = null
      } else {
        this.blank = false
        if (c === "'" || c === '"' || c === '`') this.mode = c
        i++
      }
      if (this.skip === null && !this.blank && i - this.start >= HEAD) this.skip = !this.interesting(s.slice(this.start, i))
    }
    this.pos = i
  }

  private interesting(head: string) {
    const m = INTO.exec(head) ?? CREATE.exec(head)
    if (m) return Object.hasOwn(this.wanted, target(m).table)
    return USE.test(head)
  }

  private statement(text: string) {
    const use = USE.exec(text)
    if (use) {
      this.db = nameAt(use, 1)!
      return
    }
    const create = CREATE.exec(text)
    if (create) {
      const { db, table } = target(create)
      if (!Object.hasOwn(this.wanted, table)) return
      this.columns.set(`${db ?? this.db}\0${table}`, columnsOf(text, create[0].length))
      this.tables(db ?? this.db)[table] ??= []
      return
    }
    const into = INTO.exec(text)
    if (!into) return
    const { db, table } = target(into)
    if (Object.hasOwn(this.wanted, table)) this.insert(text, into[0].length, db ?? this.db, table)
  }

  private tables(db: string) {
    let t = this.found.get(db)
    if (!t) this.found.set(db, (t = {}))
    return t
  }

  private insert(s: string, at: number, db: string, table: string) {
    const want = this.wanted[table]!
    let i = at
    let columns = this.columns.get(`${db}\0${table}`)
    if (s[i] === '(') {
      columns = []
      i++
      for (;;) {
        i = gap(s, i)
        const m = new RegExp(`${NAME}\\s*([,)])`, 'y')
        m.lastIndex = i
        const hit = m.exec(s)
        if (!hit) throw new DumpError(`The column list for ${table} could not be read.`)
        columns.push(nameAt(hit, 1)!)
        i = m.lastIndex
        if (hit[4] === ')') break
      }
    }
    if (!columns) throw new DumpError(`The dump has rows for ${table} but not its columns. Export the structure as well as the data.`)
    i = gap(s, i)
    if (!/^VALUES?\b/i.test(s.slice(i, i + 7))) return
    i = gap(s, i + (/^VALUES/i.test(s.slice(i, i + 6)) ? 6 : 5))
    const list = (this.tables(db)[table] ??= [])
    while (s[i] === '(') {
      i++
      const row: Row = {}
      for (let n = 0; ; n++) {
        const [value, next] = readValue(s, i)
        if (n >= columns.length) throw new DumpError(`A row for ${table} has more values than the table has columns.`)
        row[columns[n]!] = value
        i = gap(s, next)
        const c = s[i++]
        if (c === ',') continue
        if (c !== ')') throw new DumpError(`A row for ${table} could not be read.`)
        if (n !== columns.length - 1) throw new DumpError(`A row for ${table} has fewer values than the table has columns.`)
        break
      }
      list.push(row)
      this.rows++
      if (want.tail) {
        if (list.length > want.max * 2) list.splice(0, list.length - want.max)
      } else if (list.length > want.max) throw new DumpError(`${table} has more than ${want.max.toLocaleString('en')} rows, which is more than one import can hold.`)
      i = gap(s, i)
      if (s[i] !== ',') break
      i = gap(s, i + 1)
    }
    if (!want.tail) {
      this.chars += s.length
      if (this.chars > this.maxChars) throw new DumpError('The dump holds more than one import can keep in memory.')
    }
  }

  result(needed: string[]): Tables {
    const whole = [...this.found.entries()].filter(([, t]) => needed.every((n) => t[n]))
    if (!whole.length) throw new DumpError(`This does not look like a Pterodactyl or Pelican database. These tables are missing: ${needed.filter((n) => ![...this.found.values()].some((t) => t[n])).join(', ') || needed.join(', ')}.`)
    if (whole.length > 1) throw new DumpError(`The dump holds ${whole.length} panels (${whole.map(([d]) => d).join(', ')}). Export one database at a time.`)
    const tables = whole[0]![1]
    for (const [name, w] of Object.entries(this.wanted)) if (w.tail && tables[name] && tables[name]!.length > w.max) tables[name] = tables[name]!.slice(-w.max)
    return tables
  }
}

export async function readDump(body: ReadableStream<Uint8Array>, wanted: Record<string, Want>, needed: string[], opts: { maxBytes: number; onBytes?: (n: number) => void }): Promise<Tables> {
  let size = 0
  let first: Uint8Array | null = null
  const source = body.getReader()
  const head = await source.read()
  if (head.done || !head.value.length) throw new DumpError('That file is empty.')
  first = head.value
  if (first[0] === 0x50 && first[1] === 0x4b) throw new DumpError('That is a zip file. Unpack it first, then upload the .sql or .sql.gz file.')
  if ((first[0] === 0xfd && first[1] === 0x37) || (first[0] === 0x28 && first[1] === 0xb5) || (first[0] === 0x42 && first[1] === 0x5a)) throw new DumpError('That kind of compression is not supported. Upload a .sql or .sql.gz file.')
  const packed = first[0] === 0x1f && first[1] === 0x8b
  const raw = new ReadableStream<Uint8Array>({
    async pull(ctl) {
      const next = first ? { done: false as const, value: first } : await source.read()
      first = null
      if (next.done) return ctl.close()
      ctl.enqueue(next.value)
    },
    cancel: (why) => source.cancel(why),
  })
  const plain = packed ? raw.pipeThrough(new DecompressionStream('gzip') as unknown as TransformStream<Uint8Array, Uint8Array>) : raw
  const reader = new DumpReader(wanted)
  const decoder = new TextDecoder('utf-8')
  const parts = plain.getReader()
  try {
    for (;;) {
      const { done, value } = await parts.read()
      if (done) break
      size += value.length
      if (size > opts.maxBytes) throw new DumpError(`The dump is over ${Math.round(opts.maxBytes / 1024 ** 3)} GB when unpacked. Leave out activity_logs, or connect to the database instead.`)
      reader.write(decoder.decode(value, { stream: true }))
      opts.onBytes?.(size)
    }
    reader.write(decoder.decode())
    reader.finish()
  } catch (e) {
    await parts.cancel().catch(() => {})
    if (e instanceof DumpError) throw e
    if (packed) throw new DumpError('The .gz file is damaged or did not finish uploading.')
    throw e
  }
  return reader.result(needed)
}
