import { beforeEach } from 'bun:test'
import { createApp } from '../src/app'
import { useDaemon, type Daemon, type Method } from '../src/daemon/client'
import { hash, token } from '../src/lib/crypto'
import { sql } from '../src/lib/db'
import { forgetLive } from '../src/lib/live'
import { forgetCounters } from '../src/lib/usage'

export const app = createApp()

export type Call = { node: string; method: Method; path: string; body?: unknown; query?: Record<string, string> }
export const calls: Call[] = []
const replies = new Map<string, unknown | ((c: Call) => unknown)>()

export const reply = (key: string, value: unknown | ((c: Call) => unknown)) => replies.set(key, value)

useDaemon(
  (node): Daemon => ({
    async call<T>(method: Method, path: string, body?: unknown, query?: Record<string, string>) {
      const c = { node, method, path, body, query }
      calls.push(c)
      const k = [...replies.keys()].find((k) => new RegExp(`^${k}$`).test(`${method} ${path}`))
      const v = k ? replies.get(k) : {}
      return (typeof v === 'function' ? (v as (c: Call) => unknown)(c) : v) as T
    },
    async raw(method: Method, path: string, body?: string, query?: Record<string, string>) {
      const c = { node, method, path, body, query }
      calls.push(c)
      const k = [...replies.keys()].find((k) => new RegExp(`^${k}$`).test(`${method} ${path}`))
      const v = k ? replies.get(k) : ''
      const out = typeof v === 'function' ? (v as (c: Call) => unknown)(c) : v
      return typeof out === 'string' ? out : JSON.stringify(out ?? '')
    },
  }),
)

const tables = async () => (await sql`select tablename from pg_tables where schemaname = 'public' and tablename <> 'schema_migrations'`).map((r: { tablename: string }) => r.tablename)

export async function reset() {
  calls.length = 0
  replies.clear()
  forgetLive()
  forgetCounters()
  await sql.unsafe(`truncate ${(await tables()).map((t: string) => `"${t}"`).join(', ')} restart identity cascade`)
}

beforeEach(reset)

export async function user(opts: { username?: string; admin?: boolean; password?: string } = {}) {
  const username = opts.username ?? `user${Math.random().toString(36).slice(2, 8)}`
  const pw = opts.password ? await Bun.password.hash(opts.password) : null
  const [u] = await sql`insert into users (username, email, name, password_hash, admin, email_verified_at) values (${username}, ${`${username}@example.com`}, ${username}, ${pw}, ${opts.admin ?? false}, now()) returning id::text, username`
  return u as { id: string; username: string }
}

export async function signIn(userId: string) {
  const t = token()
  await sql`insert into sessions (id, user_id, two_factor_ok, expires_at) values (${hash(t)}, ${userId}, true, now() + interval '1 day')`
  return `imperium_session=${t}`
}

export async function world() {
  const owner = await user({ username: 'owner' })
  const [loc] = await sql`insert into locations (short, name) values ('fsn', 'Falkenstein') returning id`
  const [node] = await sql`insert into nodes (location_id, name, fqdn, memory_mib, disk_mib, api_url) values (${loc.id}, 'Falkenstein 1', 'fsn1.example.com', 65536, 1048576, 'http://fake') returning id::text`
  const [tpl] = await sql`insert into templates (game, software, name, startup, images) values ('minecraft', 'paper', 'Paper', 'java -jar server.jar', ${[{ label: 'java21', image: 'ghcr.io/imperiumhq/java:21' }]}) returning id::text`
  const [alloc] = await sql`insert into allocations (node_id, ip, port) values (${node.id}, '10.0.0.1', 25565) returning id::text`
  const [srv] = await sql`insert into servers (owner_id, node_id, template_id, allocation_id, name, game, software, version, memory_mib, disk_mib, startup, image, short_id) values (${owner.id}, ${node.id}, ${tpl.id}, ${alloc.id}, 'Survival SMP', 'minecraft', 'paper', '1.21.4', 8192, 51200, 'java -jar server.jar', 'ghcr.io/imperiumhq/java:21', 'smp00001') returning id::text, uuid::text, short_id`
  await sql`update allocations set server_id = ${srv.id} where id = ${alloc.id}`
  return { owner, node: node.id as string, template: tpl.id as string, allocation: alloc.id as string, server: srv as { id: string; uuid: string; short_id: string }, cookie: await signIn(owner.id) }
}

export async function sendBytes(method: string, path: string, bytes: Uint8Array, cookie: string) {
  const res = await app.request(`/api${path}`, { method, headers: { cookie, 'content-type': 'application/octet-stream' }, body: new Uint8Array(bytes) })
  return { status: res.status, data: (await res.json()) as any }
}

export async function api(method: string, path: string, opts: { cookie?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const res = await app.request(`/api${path}`, {
    method,
    headers: { ...(opts.cookie ? { cookie: opts.cookie } : {}), ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}), ...opts.headers },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  })
  const text = await res.text()
  let data: any = text
  try {
    data = text ? JSON.parse(text) : null
  } catch {}
  return { status: res.status, data, headers: res.headers }
}
