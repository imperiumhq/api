import { SQL } from 'bun'
import { isIP } from 'node:net'
import { open } from './crypto'
import { sql } from './db'
import { ApiError, notFound } from './http'
import { PrivateAddress, addressesOf, privateAllowed } from './net'

export type TlsMode = 'off' | 'require' | 'verify'
export type HostLogin = { host: string; port: number; username: string; password: string; tls: TlsMode; ca: string | null }
export type Account = { name: string; username: string; remote: string }
export type HostCheck = { ok: boolean; engine: 'mysql' | 'mariadb' | null; version: string | null; error: string | null }
export type Found = { database: boolean; user: boolean }

export interface Provisioner {
  test(login: HostLogin): Promise<HostCheck>
  create(hostId: string, name: string, username: string, password: string, remote: string, maxConnections?: number): Promise<void>
  password(hostId: string, username: string, password: string, remote: string): Promise<void>
  change(hostId: string, username: string, from: string, to: string, maxConnections: number): Promise<void>
  drop(hostId: string, name: string, username: string, remote?: string): Promise<void>
  find(hostId: string, accounts: Account[]): Promise<Map<string, Found>>
  sizes(hostId: string, names: string[]): Promise<Map<string, number>>
}

export interface Conn {
  run(text: string): Promise<Record<string, unknown>[]>
  close(): Promise<void>
}

const CONNECT_SECS = 10
const RUN_MS = 20_000

const NAME = /^[A-Za-z0-9_]{1,64}$/
const USER = /^[A-Za-z0-9_]{1,32}$/
const REMOTE = /^[0-9A-Za-z.%:_\-/]{1,60}$/
const PASSWORD = /^[A-Za-z0-9]{12,128}$/

const refuse = (what: string) => new ApiError(422, 'invalid', `${what} has characters that are not allowed.`)

export const remoteOk = (v: string) => REMOTE.test(v)

export function ident(name: string) {
  if (!NAME.test(name)) throw refuse('The database name')
  return `\`${name}\``
}

export function grantIdent(name: string, literal: boolean) {
  if (!NAME.test(name)) throw refuse('The database name')
  return `\`${literal ? name : name.replace(/_/g, '\\_')}\``
}

export function account(username: string, remote: string) {
  if (!USER.test(username)) throw refuse('The username')
  if (!REMOTE.test(remote)) throw refuse('The allowed address')
  return `'${username}'@'${remote}'`
}

export function secret(password: string) {
  if (!PASSWORD.test(password)) throw refuse('The password')
  return `'${password}'`
}

const count = (n: number) => {
  if (!Number.isInteger(n) || n < 0 || n > 100_000) throw refuse('The connection limit')
  return String(n)
}

export const RIGHTS = 'SELECT, INSERT, UPDATE, DELETE, CREATE, DROP, ALTER, REFERENCES, INDEX, LOCK TABLES, CREATE ROUTINE, ALTER ROUTINE, EXECUTE, CREATE TEMPORARY TABLES, CREATE VIEW, SHOW VIEW, EVENT, TRIGGER'

export const statements = {
  database: (name: string) => `CREATE DATABASE ${ident(name)} CHARACTER SET utf8mb4`,
  user: (username: string, remote: string, password: string, max: number) => `CREATE USER ${account(username, remote)} IDENTIFIED BY ${secret(password)} WITH MAX_USER_CONNECTIONS ${count(max)}`,
  grant: (name: string, username: string, remote: string, literal: boolean) => `GRANT ${RIGHTS} ON ${grantIdent(name, literal)}.* TO ${account(username, remote)}`,
  password: (username: string, remote: string, password: string) => `ALTER USER ${account(username, remote)} IDENTIFIED BY ${secret(password)}`,
  rename: (username: string, from: string, to: string) => `RENAME USER ${account(username, from)} TO ${account(username, to)}`,
  limit: (username: string, remote: string, max: number) => `ALTER USER ${account(username, remote)} WITH MAX_USER_CONNECTIONS ${count(max)}`,
  dropDatabase: (name: string) => `DROP DATABASE IF EXISTS ${ident(name)}`,
  dropUser: (username: string, remote: string) => `DROP USER IF EXISTS ${account(username, remote)}`,
  databases: (names: string[]) => `SELECT CAST(schema_name AS CHAR) AS name FROM information_schema.schemata WHERE schema_name IN (${names.map((n) => `'${ident(n).slice(1, -1)}'`).join(', ')})`,
  users: (list: Account[]) => `SELECT CAST(user AS CHAR) AS username, CAST(host AS CHAR) AS remote FROM mysql.user WHERE user IN (${list.map((a) => account(a.username, a.remote).split('@')[0]).join(', ')})`,
  sizes: (names: string[]) => `SELECT CAST(table_schema AS CHAR) AS name, CAST(COALESCE(SUM(data_length + index_length), 0) AS CHAR) AS bytes FROM information_schema.tables WHERE table_schema IN (${names.map((n) => `'${ident(n).slice(1, -1)}'`).join(', ')}) GROUP BY table_schema`,
}

type Raised = { code?: unknown; errno?: unknown; message?: unknown }

const offline = (message: string) => new ApiError(503, 'database_host_offline', message)
const denied = (message: string) => new ApiError(502, 'database_host_denied', message)

export const refusedTls = (e: unknown, tls: boolean) => tls && (e as Raised | null)?.code === 'ERR_MYSQL_AUTHENTICATION_FAILED'

export function explain(e: unknown, tls: HostLogin['tls'] = 'off'): ApiError {
  if (e instanceof ApiError) return e
  if (e instanceof PrivateAddress) return new ApiError(422, 'private_address', 'This database server is on a private address, which this panel may not reach.')
  const { code, errno, message } = (e ?? {}) as Raised
  const n = Number(errno)
  const text = `${typeof code === 'string' ? code : ''} ${typeof message === 'string' ? message : ''}`
  if (n === 1045 || n === 1698 || /access denied for user/i.test(text)) return denied('The database server refused the login this panel has for it. An admin has to check the username and password.')
  if (n === 1130) return denied('The database server does not let this panel connect. An admin has to allow its address there.')
  if (n === 1044 || n === 1142 || n === 1227 || n === 1410 || n === 1419) return denied('The login this panel has for the database server may not do that. It needs rights to create databases and users, with the grant option.')
  if (n === 1007) return new ApiError(409, 'database_exists', 'A database with that name is already on the database server.')
  if (n === 1396) return new ApiError(409, 'database_user', 'The database server could not change that user. It may already exist, or be gone.')
  if (n === 1040 || n === 1203) return offline('The database server has no free connections right now. Try again in a minute.')
  if (n === 1819) return denied('The password rules of the database server refused the password this panel made.')
  if (n === 1290) return denied('The database server is read only or runs without user accounts, so nothing can be made there.')
  if (n === 1021 || n === 1114) return denied('The database server is out of disk space.')
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(text)) return offline('The address of the database server could not be found.')
  if (refusedTls(e, tls !== 'off')) return denied('The database server did not accept an encrypted connection. If it has no TLS, set Encryption to Off for this host.')
  if (/PUBLIC_KEY|public key/i.test(text)) return denied('The database server only takes this login over TLS. Turn TLS on for this host.')
  if (/TLS|SSL|certificate/i.test(text)) return denied('The encrypted connection to the database server failed. Check the TLS setting and the certificate.')
  if (/AUTH_PLUGIN|authentication/i.test(text)) return denied('The database server uses a sign-in method this panel does not know. Use caching_sha2_password or mysql_native_password.')
  if (/timed? ?out|TIMEOUT/i.test(text)) return offline('The database server did not answer in time.')
  if (/refused|closed|ECONN|EHOST|ENET|FailedToOpen/i.test(text)) return offline('The database server is not answering right now.')
  return denied(`The database server refused that${Number.isInteger(n) && n > 0 ? ` with error ${n}` : ''}.`)
}

const LOCAL = new Set(['localhost', '127.0.0.1', '::1'])

export function options(login: HostLogin, ip: string) {
  const name = login.host.replace(/^\[|\]$/g, '')
  const serverName = isIP(name) ? {} : { serverName: name }
  return {
    adapter: 'mariadb',
    hostname: ip,
    port: login.port,
    username: login.username,
    password: login.password,
    database: 'information_schema',
    max: 1,
    connectionTimeout: CONNECT_SECS,
    idleTimeout: 30,
    allowPublicKeyRetrieval: LOCAL.has(name),
    tls: login.tls === 'off' ? 'disable' : login.tls === 'require' ? { rejectUnauthorized: false, ...serverName } : { rejectUnauthorized: true, ...serverName, ...(login.ca ? { ca: login.ca } : {}) },
  } as unknown as Bun.SQL.PostgresOrMySQLOptions
}

export async function connect(login: HostLogin): Promise<Conn> {
  const ips = await addressesOf(login.host, privateAllowed())
  const db = new SQL(options(login, ips[0]!))
  return {
    run: async (text) => [...((await db.unsafe(text)) as Record<string, unknown>[])],
    close: () => db.close({ timeout: 1 }).catch(() => {}),
  }
}

type Dial = (login: HostLogin) => Promise<Conn>

export async function hostLogin(hostId: string): Promise<HostLogin> {
  const [h] = await sql`select host, port, username, password_enc, tls, ca from database_hosts where id = ${hostId}`
  if (!h) throw notFound('Database host')
  return { host: h.host, port: Number(h.port), username: h.username, password: await open(new Uint8Array(h.password_enc)), tls: h.tls, ca: h.ca }
}

async function within<T>(job: (db: Conn) => Promise<T>, dial: Dial, login: HostLogin): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let conn: Conn | undefined
  let over = false
  const work = (async () => {
    conn = await dial(login)
    if (over) {
      await conn.close()
      throw offline('The database server did not answer in time.')
    }
    return job(conn)
  })()
  work.catch(() => {})
  try {
    return await Promise.race([work, new Promise<never>((_, no) => (timer = setTimeout(() => no(offline('The database server did not answer in time.')), RUN_MS)))])
  } catch (e) {
    throw explain(e, login.tls)
  } finally {
    over = true
    clearTimeout(timer)
    await conn?.close()
  }
}

const text = (v: unknown) => (v instanceof Uint8Array ? Buffer.from(v).toString('utf8') : String(v ?? ''))

async function literalNames(db: Conn) {
  const rows = await db.run("SHOW VARIABLES LIKE 'partial_revokes'")
  return rows.some((r) => /^(on|1)$/i.test(text(r.Value ?? r.value)))
}

async function make(db: Conn, name: string, username: string, password: string, remote: string, max: number) {
  const literal = await literalNames(db)
  await db.run(statements.database(name))
  let user = false
  try {
    await db.run(statements.user(username, remote, password, max))
    user = true
    await db.run(statements.grant(name, username, remote, literal))
  } catch (e) {
    if (user) await db.run(statements.dropUser(username, remote)).catch(() => {})
    await db.run(statements.dropDatabase(name)).catch(() => {})
    throw e
  }
}

const random = (n: number) => Buffer.from(crypto.getRandomValues(new Uint8Array(n))).toString('hex')

export function provisioner(dial: Dial = connect, loginOf: (hostId: string) => Promise<HostLogin> = hostLogin): Provisioner {
  const on = async <T>(hostId: string, job: (db: Conn) => Promise<T>) => within(job, dial, await loginOf(hostId))
  return {
    async test(login) {
      let engine: HostCheck['engine'] = null
      let version: string | null = null
      try {
        await within(async (db) => {
          const [v] = await db.run('SELECT CAST(VERSION() AS CHAR) AS version')
          version = text(v?.version).slice(0, 100)
          engine = /mariadb/i.test(version) ? 'mariadb' : 'mysql'
          const id = random(6)
          await make(db, `imperium_test_${id}`, `imp_test_${id}`, random(16), '127.0.0.1', 1)
          await db.run(statements.dropUser(`imp_test_${id}`, '127.0.0.1'))
          await db.run(statements.dropDatabase(`imperium_test_${id}`))
        }, dial, login)
        return { ok: true, engine, version, error: null }
      } catch (e) {
        return { ok: false, engine, version, error: explain(e).message }
      }
    },
    create: (hostId, name, username, password, remote, max = 0) => on(hostId, (db) => make(db, name, username, password, remote, max)),
    password: (hostId, username, password, remote) => on(hostId, async (db) => void (await db.run(statements.password(username, remote, password)))),
    change: (hostId, username, from, to, max) =>
      on(hostId, async (db) => {
        await db.run(statements.limit(username, from, max))
        if (from !== to) await db.run(statements.rename(username, from, to))
      }),
    drop: (hostId, name, username, remote = '%') =>
      on(hostId, async (db) => {
        await db.run(statements.dropDatabase(name))
        await db.run(statements.dropUser(username, remote))
      }),
    async find(hostId, accounts) {
      const out = new Map<string, Found>()
      if (!accounts.length) return out
      return on(hostId, async (db) => {
        const names = new Set((await db.run(statements.databases(accounts.map((a) => a.name)))).map((r) => text(r.name)))
        const users = new Set((await db.run(statements.users(accounts))).map((r) => `${text(r.username)}@${text(r.remote).toLowerCase()}`))
        for (const a of accounts) out.set(a.name, { database: names.has(a.name), user: users.has(`${a.username}@${a.remote.toLowerCase()}`) })
        return out
      })
    },
    async sizes(hostId, names) {
      if (!names.length) return new Map()
      return on(hostId, async (db) => {
        const rows = await db.run(statements.sizes(names))
        const found = new Map(rows.map((r) => [text(r.name), Number(text(r.bytes)) || 0]))
        return new Map(names.map((n) => [n, found.get(n) ?? 0]))
      })
    },
  }
}

const real = provisioner()

let current: Provisioner = real
export const useMysql = (p?: Partial<Provisioner>) => (current = p ? { ...real, ...p } : real)
export const mysql = () => current
