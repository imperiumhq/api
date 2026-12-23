import { refusedTls } from '../mysql'
import { DumpError, type Row, type Tables } from './dump'
import { ACTIVITY_DAYS, needed, secret, wanted } from './tables'

export type MysqlSource = { host: string; port: number; database: string; username: string; password: string; tls: boolean }

const PAGE = 5000

type Reader = { unsafe(text: string, values?: unknown[]): Promise<any[]> }

const quoted = (name: string) => `\`${name.replace(/`/g, '``')}\``

const MESSAGES: [RegExp, string][] = [
  [/access denied/i, 'The database said no to that username and password. Check them, and that the user may connect from this panel.'],
  [/unknown database/i, 'There is no database with that name on the server.'],
  [/is not allowed to connect/i, 'The database does not let this panel connect. Allow its address for that user.'],
  [/refused|ECONNREFUSED/i, 'Nothing answered on that address and port. MySQL often only listens on 127.0.0.1, so check its bind-address and the firewall.'],
  [/timed? ?out|ETIMEDOUT/i, 'The database did not answer in time. Check the address and the firewall.'],
  [/tls|ssl|certificate/i, 'The database could not set up an encrypted connection.'],
  [/auth|plugin/i, 'The database uses a sign-in method this panel can not use. Make a user with mysql_native_password or caching_sha2_password.'],
]

export function mysqlError(e: unknown, tls = false) {
  if (e instanceof DumpError) return e
  if (refusedTls(e, tls)) return new DumpError('The database did not accept an encrypted connection. If it has no TLS, untick Encrypt the connection and try again.')
  const text = `${(e as { code?: string })?.code ?? ''} ${e instanceof Error ? e.message : ''}`
  return new DumpError(MESSAGES.find(([re]) => re.test(text))?.[1] ?? 'The database could not be read. Check the details and try again.')
}

async function readTable(db: Reader, table: string, columns: string[], where = '', values: unknown[] = []): Promise<Row[]> {
  const want = wanted[table]!
  const list = columns.filter((c) => !secret.has(c)).map((c) => `cast(${quoted(c)} as char) as ${quoted(c)}`).join(', ')
  const out: Row[] = []
  const clean = (rows: any[]) => rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v === null || v === undefined ? null : v instanceof Uint8Array ? Buffer.from(v).toString('utf8') : String(v)])))
  if (!columns.includes('id')) {
    const rows = await db.unsafe(`select ${list} from ${quoted(table)} limit ${want.max + 1}`)
    if (rows.length > want.max) throw new DumpError(`${table} has more rows than one import can hold.`)
    return clean(rows)
  }
  let after: string | null = null
  for (;;) {
    const rules = [where, after === null ? '' : `${quoted('id')} ${want.tail ? '<' : '>'} ?`].filter(Boolean).join(' and ')
    const rows = await db.unsafe(`select ${list} from ${quoted(table)}${rules ? ` where ${rules}` : ''} order by ${quoted('id')}${want.tail ? ' desc' : ''} limit ${PAGE}`, after === null ? values : [...values, after])
    out.push(...clean(rows))
    if (rows.length < PAGE) break
    if (out.length >= want.max) {
      if (want.tail) break
      throw new DumpError(`${table} has more than ${want.max.toLocaleString('en')} rows, which is more than one import can hold.`)
    }
    after = out[out.length - 1]!.id!
  }
  return want.tail ? out.slice(0, want.max).reverse() : out
}

export async function readMysql(src: MysqlSource, ips: string[], onTable: (name: string, done: number, total: number) => Promise<void> | void): Promise<Tables> {
  const db = new Bun.SQL({
    adapter: 'mysql',
    hostname: ips[0] ?? src.host,
    port: src.port,
    username: src.username,
    password: src.password,
    database: src.database,
    max: 1,
    connectionTimeout: 15,
    idleTimeout: 60,
    tls: src.tls ? { rejectUnauthorized: false, serverName: src.host } : false,
  } as never)
  try {
    return await db.begin('read only', async (tx) => {
      const read = tx as unknown as Reader
      const cols = await read.unsafe('select cast(table_name as char) as t, cast(column_name as char) as c from information_schema.columns where table_schema = database() order by table_name, ordinal_position')
      const has = new Map<string, string[]>()
      for (const r of cols) if (Object.hasOwn(wanted, r.t)) has.set(r.t, [...(has.get(r.t) ?? []), r.c])
      const missing = needed.filter((n) => !has.has(n))
      if (missing.length) throw new DumpError(`This does not look like a Pterodactyl or Pelican database. These tables are missing: ${missing.join(', ')}.`)
      const out: Tables = {}
      let done = 0
      for (const [name, columns] of has) {
        await onTable(name, done++, has.size)
        const recent = name === 'activity_logs' && columns.includes('timestamp')
        out[name] = await readTable(read, name, columns, recent ? `${quoted('timestamp')} > date_sub(now(), interval ${ACTIVITY_DAYS} day)` : '')
      }
      return out
    })
  } catch (e) {
    throw mysqlError(e, src.tls)
  } finally {
    await db.close({ timeout: 2 }).catch(() => {})
  }
}
