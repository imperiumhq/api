type Node =
  | { t: 'char'; src: string }
  | { t: 'seq'; list: Node[] }
  | { t: 'alt'; list: Node[] }
  | { t: 'rep'; of: Node; min: number; max: number }
  | { t: 'at'; kind: '^' | '$' | 'b' | 'B' }
  | { t: 'look'; of: Node; not: boolean }

type Step = { op: 'char'; fits: (c: string) => boolean } | { op: 'split'; to: number[] } | { op: 'at'; kind: '^' | '$' | 'b' | 'B' } | { op: 'look'; run: Step[]; id: number; not: boolean } | { op: 'done' }

const STEPS = 20_000
const BUDGET = 3_000_000
const SOURCE = 4096
const DEPTH = 200

class Beyond extends Error {}

class Reader {
  private at = 0
  private depth = 0

  constructor(
    private s: string,
    private unicode: boolean,
  ) {}

  all(): Node {
    const n = this.alt()
    if (this.at < this.s.length) throw new Beyond()
    return n
  }

  private alt(): Node {
    if (++this.depth > DEPTH) throw new Beyond()
    const list = [this.seq()]
    while (this.s[this.at] === '|') {
      this.at++
      list.push(this.seq())
    }
    this.depth--
    return list.length === 1 ? list[0]! : { t: 'alt', list }
  }

  private seq(): Node {
    const list: Node[] = []
    while (this.at < this.s.length && this.s[this.at] !== '|' && this.s[this.at] !== ')') list.push(this.repeated(this.atom()))
    return { t: 'seq', list }
  }

  private repeated(of: Node): Node {
    const m = /^(?:([*+?])|\{(\d{1,6})(,?)(\d{0,6})\})\??/.exec(this.s.slice(this.at, this.at + 20))
    if (!m) {
      if (/^\{\d{7,}|^\{\d+,\d{7,}/.test(this.s.slice(this.at, this.at + 40))) throw new Beyond()
      return of
    }
    this.at += m[0].length
    if (m[1]) return { t: 'rep', of, min: m[1] === '+' ? 1 : 0, max: m[1] === '?' ? 1 : Infinity }
    return { t: 'rep', of, min: Number(m[2]), max: !m[3] ? Number(m[2]) : m[4] ? Number(m[4]) : Infinity }
  }

  private atom(): Node {
    const c = this.s[this.at]!
    if (c === '(') return this.group()
    if (c === '^' || c === '$') {
      this.at++
      return { t: 'at', kind: c }
    }
    if (c === '[') return this.set()
    if (c === '\\') return this.escape()
    const one = this.unicode ? String.fromCodePoint(this.s.codePointAt(this.at)!) : c
    this.at += one.length
    return { t: 'char', src: one === '.' ? '.' : one.replace(/[\\^$*+?()[\]{}|/]/g, '\\$&') }
  }

  private group(): Node {
    const rest = this.s.slice(this.at, this.at + 200)
    const open = /^\((?:\?(?:([:=!])|<[A-Za-z_$][\w$]*>))?/.exec(rest)!
    if (open[0] === '(' && rest[1] === '?') throw new Beyond()
    this.at += open[0].length
    const of = this.alt()
    if (this.s[this.at] !== ')') throw new Beyond()
    this.at++
    return open[1] === '=' || open[1] === '!' ? { t: 'look', of, not: open[1] === '!' } : of
  }

  private set(): Node {
    const from = this.at++
    while (this.at < this.s.length && this.s[this.at] !== ']') this.at += this.s[this.at] === '\\' ? 2 : 1
    this.at++
    return { t: 'char', src: this.s.slice(from, this.at) }
  }

  private escape(): Node {
    const m = /^\\(?:u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|c[A-Za-z]|[pP]\{[^}]*\}|[\s\S])/.exec(this.s.slice(this.at, this.at + 80))
    if (!m || /^\\[1-9k]/.test(m[0])) throw new Beyond()
    this.at += m[0].length
    if (m[0] === '\\b' || m[0] === '\\B') return { t: 'at', kind: m[0][1] as 'b' | 'B' }
    return { t: 'char', src: m[0] }
  }
}

function build(root: Node, flags: string): Step[] {
  const kept = new Map<string, (c: string) => boolean>()
  let size = 0
  let looks = 0

  const fits = (src: string) => {
    let f = kept.get(src)
    if (!f) {
      const re = new RegExp(`^(?:${src})$`, flags.replace(/[mgy]/g, ''))
      const seen = new Map<string, boolean>()
      f = (c) => {
        let r = seen.get(c)
        if (r === undefined) seen.set(c, (r = re.test(c)))
        return r
      }
      kept.set(src, f)
    }
    return f
  }

  const program = (top: Node) => {
    const out: Step[] = []
    const add = (s: Step) => {
      if (++size > STEPS) throw new Beyond()
      return out.push(s) - 1
    }
    const put = (n: Node): void => {
      if (++size > STEPS) throw new Beyond()
      if (n.t === 'char') add({ op: 'char', fits: fits(n.src) })
      else if (n.t === 'at') add({ op: 'at', kind: n.kind })
      else if (n.t === 'look') add({ op: 'look', run: program(n.of), id: looks++, not: n.not })
      else if (n.t === 'seq') n.list.forEach(put)
      else if (n.t === 'alt') {
        const split = { op: 'split' as const, to: [] as number[] }
        const ends: number[][] = []
        add(split)
        for (const x of n.list) {
          split.to.push(out.length)
          put(x)
          const to: number[] = []
          ends.push(to)
          add({ op: 'split', to })
        }
        for (const e of ends) e.push(out.length)
      } else {
        for (let i = 0; i < n.min; i++) put(n.of)
        if (n.max === Infinity) {
          const split = { op: 'split' as const, to: [] as number[] }
          const from = add(split)
          split.to.push(out.length)
          put(n.of)
          add({ op: 'split', to: [from] })
          split.to.push(out.length)
        } else {
          const skips: number[][] = []
          for (let i = n.min; i < n.max; i++) {
            const to = [out.length + 1]
            skips.push(to)
            add({ op: 'split', to })
            put(n.of)
          }
          for (const to of skips) to.push(out.length)
        }
      }
    }
    put(top)
    add({ op: 'done' })
    return out
  }
  return program(root)
}

function run(program: Step[], text: string[], multiline: boolean): boolean {
  let left = BUDGET
  const looked = new Map<string, boolean>()
  const word = (i: number) => i >= 0 && i < text.length && /^\w$/.test(text[i]!)
  const line = (i: number) => /^[\n\r\u2028\u2029]$/.test(text[i]!)
  const holds = (kind: '^' | '$' | 'b' | 'B', i: number) => {
    if (kind === '^') return i === 0 || (multiline && line(i - 1))
    if (kind === '$') return i === text.length || (multiline && line(i))
    return (word(i - 1) !== word(i)) === (kind === 'b')
  }

  const from = (steps: Step[], start: number, anywhere: boolean): boolean => {
    const mark = new Int32Array(steps.length).fill(-1)
    let now: number[] = []
    const reach = (into: number[], first: number, i: number) => {
      const stack = [first]
      while (stack.length) {
        const p = stack.pop()!
        if (--left < 0) throw new Beyond()
        if (mark[p] === i) continue
        mark[p] = i
        const s = steps[p]!
        if (s.op === 'done') return true
        if (s.op === 'char') into.push(p)
        else if (s.op === 'split') stack.push(...s.to)
        else if (s.op === 'at') {
          if (holds(s.kind, i)) stack.push(p + 1)
        } else {
          const key = `${s.id}:${i}`
          let hit = looked.get(key)
          if (hit === undefined) looked.set(key, (hit = from(s.run, i, false)))
          if (hit !== s.not) stack.push(p + 1)
        }
      }
      return false
    }
    if (reach(now, 0, start)) return true
    for (let i = start; i < text.length && (now.length || anywhere); i++) {
      const next: number[] = []
      for (const p of now) {
        if (--left < 0) throw new Beyond()
        if ((steps[p] as { fits: (c: string) => boolean }).fits(text[i]!) && reach(next, p + 1, i + 1)) return true
      }
      if (anywhere && reach(next, 0, i + 1)) return true
      now = next
    }
    return false
  }
  return from(program, 0, true)
}

const built = new Map<string, Step[] | null>()

export function matches(re: RegExp, value: string): boolean | null {
  if (re.source.length > SOURCE || value.length > SOURCE) return null
  const key = `${re.flags}/${re.source}`
  let program = built.get(key)
  try {
    if (program === undefined) {
      program = null
      if (built.size >= 200) built.clear()
      built.set(key, null)
      program = build(new Reader(re.source === '(?:)' ? '' : re.source, re.unicode).all(), re.flags)
      built.set(key, program)
    }
    return program && run(program, re.unicode ? [...value] : value.split(''), re.multiline)
  } catch (e) {
    if (e instanceof Beyond || e instanceof SyntaxError || e instanceof RangeError) return null
    throw e
  }
}
