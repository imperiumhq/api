import type { SQL } from 'bun'
import { join } from 'node:path'
import type { Auth } from '../lib/auth'
import { token } from '../lib/crypto'
import { sql } from '../lib/db'
import { ApiError } from '../lib/http'
import { permFor } from '../lib/gamecmd'
import { fetchAt } from '../lib/net'
import { publicTarget } from '../lib/remote'
import { actsAsAdmin } from '../lib/scopes'
import { connect, ensureRole, migrateSchema } from './db'
import { nextRun, normalise as normaliseCron, validTimezone } from '../lib/cron'
import type { ProviderGrant } from './game'
import { isPanelMethod, panelCall, permissionFor } from './panel'
import { serviceIdentity } from './identity'
import { getPlugin, revealSettings, type PluginRow } from './registry'
import { connectRunner, runInSandbox, runnerSocket, type Child } from './runner/client'
import { inScope, scopedServer, serverFacts } from './scope'
import { serverKvDelete, serverKvGet, serverKvList, serverKvSet, serverSettings } from './server-data'
import type { PluginManifest } from './sdk/manifest'
import { decode, encode, lines, jobProblem, PANEL_METHODS, parseEvery, PROTOCOL, readActionFields, type ActionField, type PanelMethod, type PlayerActionInput, type ProviderPlayer, type ScheduleRun, type ChildCall, type ChildMessage, type Hello, type HostCall, type HostMessage, type PluginUser, type RouteRequest, type RouteResponse, type RpcError } from './sdk/server/protocol'
import { packageDir } from './store'
import { checkHop, MAX_HOPS, nextHop } from './redirects'
import { deleteSchedule, getSchedule, listSchedules, setSchedule } from './schedules'
import { guard } from './verify'

type Ctx = ({ kind: 'user'; auth: Auth } | { kind: 'plugin' }) & { provider?: ProviderGrant }

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }

type Isolation = 'runner' | 'sandbox' | 'process'

type Proc = {
  id: string
  row: PluginRow
  child: Child
  isolation: Isolation
  state: 'starting' | 'running' | 'stopping'
  hello: Hello | null
  ready: Promise<void>
  markReady: () => void
  failReady: (e: Error) => void
  pending: Map<number, Pending>
  seq: number
  ctxs: Map<string, Ctx>
  db: SQL | null
}

const procs = new Map<string, Proc>()
const crashes = new Map<string, number[]>()
const restarts = new Map<string, ReturnType<typeof setTimeout>>()
const logs = new Map<string, string[]>()

const runtimeDir = join(import.meta.dir, 'sdk', 'server')

const MAX_PENDING = 256
const ROUTE_TIMEOUT = 30_000
const JOB_TIMEOUT = 5 * 60_000
const EVENT_TIMEOUT = 30_000
const HELLO_TIMEOUT = 20_000
const MAX_RESPONSE = 5 * 1024 * 1024
const MAX_REQUEST = 1024 * 1024

const restartBase = () => Number(process.env.PLUGIN_RESTART_MS ?? 1000)
const maxCrashes = () => Number(process.env.PLUGIN_MAX_CRASHES ?? 5)
const CRASH_WINDOW = 10 * 60_000

export const network = {
  fetch: (url: string, init: RequestInit, ips: readonly string[]) => fetchAt(url, init, ips),
  check: async (url: string) => publicTarget(url, 'url'),
}

export async function readUpTo(res: Response, max: number): Promise<Uint8Array<ArrayBuffer> | null> {
  const reader = res.body?.getReader()
  if (!reader) return new Uint8Array()
  if (Number(res.headers.get('content-length') ?? 0) > max) {
    await reader.cancel().catch(() => {})
    return null
  }
  const parts: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > max) {
      await reader.cancel().catch(() => {})
      return null
    }
    parts.push(value)
  }
  const out = new Uint8Array(size)
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

let bwrapOk: boolean | undefined

export function bwrapAvailable() {
  if (bwrapOk === undefined) {
    try {
      bwrapOk = Bun.spawnSync(['bwrap', '--unshare-all', '--die-with-parent', '--ro-bind', '/', '/', 'true'], { stdout: 'ignore', stderr: 'ignore' }).exitCode === 0
    } catch {
      bwrapOk = false
    }
  }
  return bwrapOk
}

export function isolationFor(trusted: boolean): Isolation | null {
  const mode = process.env.PLUGIN_SANDBOX ?? 'auto'
  if (mode === 'off') return 'process'
  if (runnerSocket() && !trusted) return 'runner'
  if (bwrapAvailable()) return 'sandbox'
  if (mode === 'bwrap') return null
  return trusted ? 'process' : null
}

function note(id: string, line: string) {
  const list = logs.get(id) ?? []
  list.push(`${new Date().toISOString()} ${line.slice(0, 2000)}`)
  if (list.length > 200) list.splice(0, list.length - 200)
  logs.set(id, list)
  if (process.env.NODE_ENV !== 'test') console.log(`[plugin ${id}] ${line.slice(0, 2000)}`)
}

export const pluginLogs = (id: string) => [...(logs.get(id) ?? [])]

export function runtimeState(id: string) {
  const p = procs.get(id)
  return { state: p ? p.state : restarts.has(id) ? 'restarting' : 'stopped', isolation: p ? (p.isolation === 'process' ? 'process' : 'sandbox') : null, logs: pluginLogs(id).slice(-50) }
}

function command(row: PluginRow, isolation: Isolation) {
  const m = row.manifest as PluginManifest
  const dir = packageDir(row.id, row.package_hash)
  const env: Record<string, string> = {
    IMPERIUM_PLUGIN_ID: row.id,
    IMPERIUM_PLUGIN_VERSION: row.version,
    IMPERIUM_PLUGIN_TRUSTED: row.trusted ? '1' : '0',
    HOME: '/tmp',
    PATH: '/usr/bin:/bin',
    TMPDIR: '/tmp',
    TZ: 'UTC',
    NO_COLOR: '1',
    NODE_ENV: 'production',
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0',
  }
  const bun = process.execPath
  if (isolation === 'process') return { cmd: [bun, join(runtimeDir, 'runtime.ts'), join(dir, m.server!)], env, cwd: dir }
  const cmd = ['bwrap', '--unshare-all', ...(row.trusted ? ['--share-net'] : []), '--die-with-parent', '--new-session', '--clearenv']
  for (const [k, v] of Object.entries(env)) cmd.push('--setenv', k, v)
  cmd.push('--ro-bind', '/usr', '/usr', '--ro-bind-try', '/lib', '/lib', '--ro-bind-try', '/lib64', '/lib64', '--ro-bind-try', '/bin', '/bin')
  cmd.push('--ro-bind', bun, bun, '--ro-bind', runtimeDir, '/imperium/runtime', '--ro-bind', dir, '/imperium/plugin')
  cmd.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp')
  if (row.trusted) for (const f of ['/etc/resolv.conf', '/etc/hosts', '/etc/nsswitch.conf', '/etc/ssl', '/etc/pki', '/etc/ca-certificates']) cmd.push('--ro-bind-try', f, f)
  cmd.push('--chdir', '/imperium/plugin', bun, '/imperium/runtime/runtime.ts', `/imperium/plugin/${m.server}`)
  return { cmd, env: {}, cwd: '/' }
}

async function spawnPlugin(row: PluginRow, isolation: Isolation): Promise<Child> {
  if (isolation === 'runner') {
    const link = await connectRunner()
    return runInSandbox(link, { id: row.id, version: row.version, entry: (row.manifest as PluginManifest).server!, dir: packageDir(row.id, row.package_hash) })
  }
  const { cmd, env, cwd } = command(row, isolation)
  return Bun.spawn(cmd, { env, cwd, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
}

function send(p: Proc, m: HostMessage) {
  try {
    p.child.stdin.write(encode(m))
    p.child.stdin.flush()
  } catch {}
}

type CallInput = HostCall extends infer T ? (T extends HostCall ? Omit<T, 'id'> : never) : never

function hostCall(p: Proc, m: CallInput, timeout: number): Promise<unknown> {
  if (p.pending.size >= MAX_PENDING) return Promise.reject(new ApiError(503, 'plugin_busy', 'The plugin is busy. Try again in a moment.'))
  const id = ++p.seq
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      p.pending.delete(id)
      reject(new ApiError(503, 'plugin_timeout', 'The plugin took too long to answer.'))
    }, timeout)
    p.pending.set(id, { resolve, reject, timer })
    send(p, { ...m, id } as HostMessage)
  })
}

const has = (p: Proc, perm: string) => p.row.granted.includes(perm)

const deny = (message: string) => new ApiError(403, 'plugin_permission', message)

function asIdentity(p: Proc, ctx: Ctx): Auth {
  if (ctx.kind === 'user') return ctx.auth
  if (!has(p, 'jobs') && !has(p, 'events')) throw deny('This plugin can only act for a signed-in user.')
  return serviceIdentity(p.row)
}

const KV_MAX = 64 * 1024

function kvKey(v: unknown) {
  if (typeof v !== 'string' || !v || v.length > 200) throw new ApiError(422, 'invalid', 'kv keys are text from 1 to 200 characters.')
  return v
}

export async function kvGet(plugin: string, user: string | null, key: unknown) {
  const [r] = await sql`select value from plugin_kv where plugin_id = ${plugin} and coalesce(user_id, 0) = ${user ?? 0} and key = ${kvKey(key)}`
  return r ? r.value : null
}

export async function kvSet(plugin: string, user: string | null, key: unknown, value: unknown) {
  const k = kvKey(key)
  if (value === undefined) throw new ApiError(422, 'invalid', 'kv values cannot be undefined.')
  if (JSON.stringify(value).length > KV_MAX) throw new ApiError(422, 'invalid', 'kv values must be under 64 KB.')
  const [{ n, has }] = await sql`select count(*)::int as n, bool_or(key = ${k}) as has from plugin_kv where plugin_id = ${plugin} and coalesce(user_id, 0) = ${user ?? 0}`
  if (n >= 10_000 && !has) throw new ApiError(422, 'invalid', 'This plugin has stored 10,000 keys already.')
  await sql`insert into plugin_kv (plugin_id, user_id, key, value) values (${plugin}, ${user}, ${k}, ${JSON.stringify(value)}::text::jsonb)
    on conflict (plugin_id, coalesce(user_id, 0), key) do update set value = excluded.value, updated_at = now()`
}

export async function kvDelete(plugin: string, user: string | null, key: unknown) {
  await sql`delete from plugin_kv where plugin_id = ${plugin} and coalesce(user_id, 0) = ${user ?? 0} and key = ${kvKey(key)}`
}

export async function kvList(plugin: string, user: string | null, prefix: unknown) {
  const p = typeof prefix === 'string' ? prefix.slice(0, 200) : ''
  const like = `${p.replace(/[\\%_]/g, (m) => `\\${m}`)}%`
  return (await sql`select key, value from plugin_kv where plugin_id = ${plugin} and coalesce(user_id, 0) = ${user ?? 0} and key like ${like} order by key limit 1000`).map((r: { key: string; value: unknown }) => ({ key: r.key, value: r.value }))
}

const b64 = (s: Uint8Array) => Buffer.from(s).toString('base64')

const FETCH_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']
const DROP_HEADERS = ['host', 'cookie', 'connection', 'content-length', 'transfer-encoding', 'proxy-authorization']

export async function pluginFetch(row: PluginRow, params: Record<string, unknown>) {
  if (!row.granted.includes('network')) throw deny('This plugin does not have the network permission.')
  const raw = typeof params.url === 'string' ? params.url : ''
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    throw new ApiError(422, 'invalid', 'fetch needs a full https address.')
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new ApiError(422, 'invalid', 'fetch only supports http and https.')
  const method = typeof params.method === 'string' ? params.method.toUpperCase() : 'GET'
  if (!FETCH_METHODS.includes(method)) throw new ApiError(422, 'invalid', `${method} is not an allowed method.`)
  const headers: Record<string, string> = {}
  if (params.headers && typeof params.headers === 'object' && !Array.isArray(params.headers))
    for (const [k, v] of Object.entries(params.headers as Record<string, unknown>)) if (typeof v === 'string' && !DROP_HEADERS.includes(k.toLowerCase()) && Object.keys(headers).length < 50) headers[k] = v.slice(0, 8192)
  const body = typeof params.body === 'string' && params.body ? new Uint8Array(Buffer.from(params.body, 'base64')) : undefined
  if (body && body.length > MAX_REQUEST) throw new ApiError(422, 'invalid', 'Request bodies must be under 1 MB.')
  const follow = (method === 'GET' || method === 'HEAD') && params.redirect !== 'manual'
  const seen: string[] = []
  let res: Response
  for (let hop = 0; ; hop++) {
    const ips = await checkHop(row, u, seen)
    const origin = seen[0]
    seen.push(u.hostname.toLowerCase())
    const send = origin && origin !== u.hostname.toLowerCase() ? Object.fromEntries(Object.entries(headers).filter(([k]) => k.toLowerCase() !== 'authorization')) : headers
    try {
      res = await network.fetch(u.toString(), { method, headers: { 'user-agent': `imperium-plugin/${row.id}`, ...send }, body: method === 'GET' || method === 'HEAD' ? undefined : body, redirect: 'manual', signal: AbortSignal.timeout(15_000) }, ips)
    } catch {
      throw new ApiError(502, 'fetch_failed', `Could not reach ${u.hostname}.`)
    }
    const next = follow ? nextHop(res, u) : null
    if (!next) break
    await res.body?.cancel().catch(() => {})
    if (hop + 1 >= MAX_HOPS) throw new ApiError(502, 'fetch_failed', `${raw.slice(0, 200)} redirected more than ${MAX_HOPS} times.`)
    let to: URL
    try {
      to = new URL(next)
    } catch {
      throw new ApiError(502, 'fetch_failed', 'The redirect is not an address.')
    }
    if (to.username || to.password || (to.protocol !== 'https:' && !(to.protocol === 'http:' && u.protocol === 'http:'))) throw new ApiError(502, 'fetch_failed', `${u.hostname} redirected to an address that is not https.`)
    u = to
  }
  const buf = await readUpTo(res, MAX_RESPONSE).catch(() => {
    throw new ApiError(502, 'fetch_failed', `${u.hostname} stopped answering.`)
  })
  if (!buf) throw new ApiError(502, 'fetch_failed', 'The response was over 5 MB.')
  const out: Record<string, string> = {}
  res.headers.forEach((v, k) => {
    if (k !== 'set-cookie') out[k] = v
  })
  return { status: res.status, headers: out, body: b64(buf), url: u.toString() }
}

async function childCall(p: Proc, m: ChildCall): Promise<unknown> {
  await p.ready
  const ctx: Ctx | undefined = m.ctx === 'start' ? { kind: 'plugin' } : m.ctx ? p.ctxs.get(m.ctx) : undefined
  if (!ctx) throw new ApiError(409, 'expired', 'That request has already finished.')
  const params = m.params && typeof m.params === 'object' && !Array.isArray(m.params) ? m.params : {}
  switch (m.method) {
    case 'db.query': {
      if (!has(p, 'storage') || !p.db) throw deny('This plugin does not have the storage permission.')
      const text = params.text
      const args = Array.isArray(params.params) ? params.params : []
      if (typeof text !== 'string' || !text.trim() || text.length > 100_000) throw new ApiError(422, 'invalid', 'db.query needs SQL text under 100 KB.')
      if (args.length > 1000) throw new ApiError(422, 'invalid', 'db.query takes at most 1000 parameters.')
      try {
        const rows = (await p.db.unsafe(text, args)) as unknown[]
        return { rows: [...rows].slice(0, 10_000) }
      } catch (e) {
        throw new ApiError(422, 'db_error', e instanceof Error ? e.message : String(e))
      }
    }
    case 'kv.get':
    case 'kv.set':
    case 'kv.delete':
    case 'kv.list':
      if (!has(p, 'storage')) throw deny('This plugin does not have the storage permission.')
      if (m.method === 'kv.get') return kvGet(p.id, null, params.key)
      if (m.method === 'kv.set') return void (await kvSet(p.id, null, params.key, params.value))
      if (m.method === 'kv.delete') return void (await kvDelete(p.id, null, params.key))
      return kvList(p.id, null, params.prefix)
    case 'settings.get': {
      const row = await getPlugin(p.id)
      return row ? revealSettings(row) : {}
    }
    case 'panel': {
      const method = params.method
      if (!isPanelMethod(method)) throw new ApiError(422, 'invalid', `${String(method)} is not a panel method.`)
      const perm = permissionFor(method)
      if (!has(p, perm)) throw deny(`This plugin does not have the ${perm} permission.`)
      const inner = params.params && typeof params.params === 'object' && !Array.isArray(params.params) ? (params.params as Record<string, unknown>) : {}
      return panelCall(p.row, method, inner, asIdentity(p, ctx), { skipProvider: !!ctx.provider, provider: ctx.provider })
    }
    case 'capabilities': {
      const background = ctx.kind !== 'user'
      const m = p.row.manifest as { games?: string[]; match?: Record<string, string> }
      const methods = (Object.keys(PANEL_METHODS) as PanelMethod[]).filter((k) => has(p, PANEL_METHODS[k]) && (k !== 'files.pull' || has(p, 'network')) && !(background && k === 'console.socket'))
      return { protocol: PROTOCOL, permissions: [...p.row.granted], trusted: p.row.trusted, games: m.games ?? null, match: m.match ?? null, methods: background && !has(p, 'jobs') && !has(p, 'events') ? [] : methods, background }
    }
    case 'server.game': {
      if (!has(p, 'servers.read')) throw deny('This plugin does not have the servers.read permission.')
      const f = typeof params.server === 'string' ? await serverFacts(params.server) : null
      if (!f) throw new ApiError(404, 'not_found', 'Server was not found.')
      return { server: f.id, game: f.game, inScope: inScope(p.row.manifest, f) }
    }
    case 'server.settings.get': {
      const f = await scopedServer(p.row.manifest, params.server)
      const row = await getPlugin(p.id)
      return row ? serverSettings(row, f.pk, 'plugin') : {}
    }
    case 'server.kv.get':
    case 'server.kv.set':
    case 'server.kv.delete':
    case 'server.kv.list': {
      if (!has(p, 'storage')) throw deny('This plugin does not have the storage permission.')
      const f = await scopedServer(p.row.manifest, params.server)
      if (m.method === 'server.kv.get') return serverKvGet(p.id, f.pk, params.key)
      if (m.method === 'server.kv.set') return void (await serverKvSet(p.id, f.pk, params.key, params.value))
      if (m.method === 'server.kv.delete') return void (await serverKvDelete(p.id, f.pk, params.key))
      return serverKvList(p.id, f.pk, params.prefix)
    }
    case 'fetch':
      return pluginFetch(p.row, params)
    case 'schedules.set':
    case 'schedules.get':
    case 'schedules.list':
    case 'schedules.delete': {
      if (!has(p, 'jobs')) throw deny('This plugin does not have the jobs permission.')
      const auth = ctx.kind === 'user' ? ctx.auth : null
      if (m.method === 'schedules.set') return setSchedule(p.row, auth, params)
      if (m.method === 'schedules.get') return getSchedule(p.row, params)
      if (m.method === 'schedules.list') return listSchedules(p.row, params)
      return void (await deleteSchedule(p.row, auth, params))
    }
  }
  throw new ApiError(422, 'invalid', `${String(m.method)} is not a method.`)
}

const errOf = (e: unknown): RpcError => (e instanceof ApiError ? { code: e.code, message: e.message, status: e.status } : { code: 'host_error', message: 'The panel could not finish that call.' })

function actionInputs(raw: unknown) {
  const out: Record<string, ActionField[]> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [action, fields] of Object.entries(raw).slice(0, 50)) {
    const read = readActionFields(fields)
    if (/^[a-z_]{1,32}$/.test(action) && typeof read !== 'string') out[action] = read
  }
  return out
}

async function onHello(p: Proc, h: Hello) {
  if (h.protocol !== PROTOCOL) throw new Error(`The plugin speaks protocol ${h.protocol}; this panel speaks ${PROTOCOL}.`)
  const migrations = Array.isArray(h.migrations) ? h.migrations.filter((x) => typeof x === 'string') : []
  const skipped = [migrations.length && !has(p, 'storage') ? 'migrations (needs storage)' : '', h.routes && !has(p, 'routes') ? 'routes' : '', (h.jobs ?? []).length && !has(p, 'jobs') ? 'jobs' : '', (h.events ?? []).length && !has(p, 'events') ? 'events' : ''].filter(Boolean)
  if (skipped.length) note(p.id, `warn: ignoring ${skipped.join(', ')} because the permission was not granted`)
  const jobs = has(p, 'jobs') ? (Array.isArray(h.jobs) ? h.jobs : []).filter((j) => j && typeof j.id === 'string') : []
  if (p.db) await migrateSchema(p.db, migrations)
  const ids: string[] = []
  for (const j of jobs) {
    const problem = jobProblem(j)
    if (problem) throw new Error(`Job ${j.id} ${problem}.`)
    ids.push(j.id)
    if (j.cron !== undefined) {
      const tz = j.timezone ?? 'UTC'
      if (!validTimezone(tz)) throw new Error(`Job ${j.id} has an unknown timezone ${tz}.`)
      let cron: string
      try {
        cron = normaliseCron(j.cron)
      } catch (e) {
        throw new Error(`Job ${j.id} has an invalid cron: ${e instanceof Error ? e.message : String(e)}`)
      }
      const next = nextRun(cron, tz)
      if (!next) throw new Error(`Job ${j.id} has a cron that never runs.`)
      await sql`insert into plugin_jobs (plugin_id, job, every_ms, cron, timezone, next_run_at) values (${p.id}, ${j.id}, 0, ${cron}, ${tz}, ${next})
        on conflict (plugin_id, job) do update set every_ms = 0, next_run_at = case when plugin_jobs.cron is distinct from excluded.cron or plugin_jobs.timezone is distinct from excluded.timezone then excluded.next_run_at else plugin_jobs.next_run_at end, cron = excluded.cron, timezone = excluded.timezone`
      continue
    }
    const every = parseEvery(j.every!)!
    await sql`insert into plugin_jobs (plugin_id, job, every_ms, next_run_at) values (${p.id}, ${j.id}, ${every}, now() + make_interval(secs => ${every / 1000}))
      on conflict (plugin_id, job) do update set every_ms = excluded.every_ms, cron = null, timezone = null`
  }
  await sql`delete from plugin_jobs where plugin_id = ${p.id} and not (job = any(${ids}))`
  const players = h.players && typeof h.players === 'object' && has(p, 'players.read') ? { actions: has(p, 'players.manage') && Array.isArray(h.players.actions) ? h.players.actions.filter((a) => typeof a === 'string' && /^[a-z_]{1,32}$/.test(a)).slice(0, 50) : [], inputs: actionInputs(h.players.inputs) } : null
  if (h.players && !players) note(p.id, 'warn: ignoring its players provider because players.read was not granted')
  if (h.schedules && !has(p, 'jobs')) note(p.id, 'warn: ignoring its schedule handler because jobs was not granted')
  p.hello = { ...h, migrations, jobs, players, schedules: !!h.schedules && has(p, 'jobs'), routes: !!h.routes && has(p, 'routes'), events: has(p, 'events') && Array.isArray(h.events) ? h.events.filter((e) => typeof e === 'string') : [] }
}

function onMessage(p: Proc, m: ChildMessage) {
  switch (m.t) {
    case 'hello':
      if (p.hello) return
      onHello(p, m).then(
        () => {
          p.state = 'running'
          p.markReady()
        },
        (e) => {
          note(p.id, `failed to start: ${e instanceof Error ? e.message : e}`)
          p.failReady(e instanceof Error ? e : new Error(String(e)))
          void disable(p.id, `It could not start: ${e instanceof Error ? e.message : e}`)
        },
      )
      return
    case 'fatal':
      note(p.id, `fatal: ${String(m.message)}`)
      p.failReady(new Error(String(m.message)))
      return
    case 'log':
      note(p.id, `${m.level}: ${String(m.message)}`)
      return
    case 'reply': {
      const w = p.pending.get(m.id)
      if (!w) return
      p.pending.delete(m.id)
      clearTimeout(w.timer)
      if (m.ok) w.resolve(m.value)
      else w.reject(new ApiError(502, 'plugin_error', String(m.error?.message ?? 'The plugin failed.').slice(0, 500)))
      return
    }
    case 'call':
      childCall(p, m).then(
        (value) => send(p, { t: 'reply', id: m.id, ok: true, value: value ?? null }),
        (e) => {
          if (!(e instanceof ApiError)) note(p.id, `error: ${m.method} failed on the host: ${e instanceof Error ? e.message : e}`)
          send(p, { t: 'reply', id: m.id, ok: false, error: errOf(e) })
        },
      )
      return
  }
}

async function pump(stream: ReadableStream<Uint8Array>, feed: (c: Uint8Array) => void) {
  try {
    for await (const chunk of stream) feed(chunk)
  } catch {}
}

export async function start(id: string): Promise<void> {
  if (procs.has(id)) return procs.get(id)!.ready
  const t = restarts.get(id)
  if (t) {
    clearTimeout(t)
    restarts.delete(id)
  }
  const row = await getPlugin(id)
  if (!row || !row.enabled || row.kind !== 'plugin' || !(row.manifest as PluginManifest).server) return
  await guard(row)
  const isolation = isolationFor(row.trusted)
  if (!isolation) throw new ApiError(503, 'sandbox_unavailable', 'This panel has no plugin sandbox, so sandboxed plugin code cannot run safely. Run the installer again to add one, or install bubblewrap (bwrap) if you run the API yourself.')
  let db: SQL | null = null
  if (row.granted.includes('storage')) {
    const r = await ensureRole(id)
    db = connect(r.role, r.password)
  }
  const child = await spawnPlugin(row, isolation).catch((e) => {
    void db?.close().catch(() => {})
    throw e
  })
  const other = procs.get(id)
  if (other) {
    child.kill(9)
    void db?.close().catch(() => {})
    return other.ready
  }
  let markReady!: () => void
  let failReady!: (e: Error) => void
  const ready = new Promise<void>((res, rej) => {
    markReady = res
    failReady = rej
  })
  ready.catch(() => {})
  const p: Proc = { id, row, child, isolation, state: 'starting', hello: null, ready, markReady, failReady, pending: new Map(), seq: 0, ctxs: new Map(), db }
  procs.set(id, p)
  note(id, `starting ${row.version} (${isolation === 'process' ? 'plain process' : 'sandboxed'}${row.trusted ? ', trusted' : ''})`)
  const helloTimer = setTimeout(() => {
    if (!p.hello) {
      note(id, 'did not say hello in time')
      child.kill()
    }
  }, HELLO_TIMEOUT)
  void pump(
    child.stdout,
    lines(
      (line) => {
        const m = decode<ChildMessage>(line)
        if (m) onMessage(p, m)
        else if (line.trim()) note(id, line)
      },
      () => {
        note(id, 'sent a message over 8 MB and was stopped')
        child.kill()
      },
    ),
  )
  void pump(
    child.stderr,
    lines(
      (line) => line.trim() && note(id, `stderr: ${line}`),
      () => {},
    ),
  )
  void child.exited.then((code) => {
    clearTimeout(helloTimer)
    if (procs.get(id) === p) procs.delete(id)
    for (const w of p.pending.values()) {
      clearTimeout(w.timer)
      w.reject(new ApiError(503, 'plugin_stopped', 'The plugin stopped while answering.'))
    }
    p.pending.clear()
    p.ctxs.clear()
    p.failReady(new Error('The plugin process exited.'))
    void p.db?.close().catch(() => {})
    if (p.state !== 'stopping') void crashed(id, code)
  })
  return ready
}

async function crashed(id: string, code: number | null) {
  note(id, `exited with code ${code}`)
  const now = Date.now()
  const recent = (crashes.get(id) ?? []).filter((t) => t > now - CRASH_WINDOW)
  recent.push(now)
  crashes.set(id, recent)
  const row = await getPlugin(id).catch(() => null)
  if (!row?.enabled) return
  if (recent.length >= maxCrashes()) {
    await disable(id, `It crashed ${recent.length} times in 10 minutes.`)
    return
  }
  const wait = Math.min(restartBase() * 2 ** (recent.length - 1), 60_000)
  startLater(id, wait)
}

const RUNNER_RETRY = 10_000

const sandboxDown = (e: unknown) => e instanceof ApiError && e.code === 'sandbox_unavailable' && !!runnerSocket()

function startLater(id: string, wait: number) {
  clearTimeout(restarts.get(id))
  restarts.set(
    id,
    setTimeout(() => {
      restarts.delete(id)
      start(id).catch((e) => {
        note(id, `restart failed: ${e instanceof Error ? e.message : e}`)
        if (sandboxDown(e) && !procs.has(id)) startLater(id, RUNNER_RETRY)
      })
    }, wait),
  )
}

export async function disable(id: string, reason: string) {
  await sql.begin(async (tx) => {
    const [row] = await tx`update plugins set enabled = false, disabled_reason = ${reason}, updated_at = now() where id = ${id} and enabled returning manifest`
    if (!row) return
    const name = (row.manifest as { name?: string }).name ?? id
    await tx`insert into notifications (user_id, kind, title, body) select id, 'plugin', ${`${name} was turned off`}, ${`${reason} Check its logs under Admin, Plugins before turning it back on.`} from users where admin and suspended_at is null`
    await tx`insert into audit_log (actor_id, action, target, before, after) values (null, 'plugins.auto_disable', ${id}, ${{ enabled: true }}, ${{ enabled: false, reason }})`
  }).finally(() => stop(id))
}

export async function stop(id: string) {
  const t = restarts.get(id)
  if (t) {
    clearTimeout(t)
    restarts.delete(id)
  }
  const p = procs.get(id)
  if (!p) return
  p.state = 'stopping'
  procs.delete(id)
  send(p, { t: 'stop' })
  const done = await Promise.race([p.child.exited.then(() => true), Bun.sleep(2000).then(() => false)])
  if (!done) {
    p.child.kill(9)
    await p.child.exited
  }
}

export async function restart(id: string) {
  await stop(id)
  crashes.delete(id)
  await start(id)
}

export async function stopAll() {
  await Promise.all([...procs.keys(), ...restarts.keys()].map((id) => stop(id)))
  crashes.clear()
}

export async function startAll() {
  const rows = await sql`select id, kind, manifest->>'server' as server from plugins where enabled`
  for (const r of rows) {
    const run = r.kind === 'plugin' && r.server ? start(r.id) : getPlugin(r.id).then((row) => row && guard(row))
    await run.catch((e) => {
      note(r.id, `could not start: ${e instanceof Error ? e.message : e}`)
      if (sandboxDown(e)) startLater(r.id, RUNNER_RETRY)
    })
  }
}

async function running(id: string) {
  let p = procs.get(id)
  if (!p) {
    await start(id).catch(() => {})
    p = procs.get(id)
  }
  if (!p) throw new ApiError(503, 'plugin_stopped', 'This plugin is not running.')
  try {
    await p.ready
  } catch {
    throw new ApiError(503, 'plugin_stopped', 'This plugin is not running.')
  }
  return p
}

async function withCtx<T>(p: Proc, ctx: Ctx, fn: (key: string) => Promise<T>) {
  const key = token(18)
  p.ctxs.set(key, ctx)
  try {
    return await fn(key)
  } finally {
    p.ctxs.delete(key)
  }
}

export async function forward(id: string, auth: Auth, req: Omit<RouteRequest, 'user'>): Promise<RouteResponse> {
  const p = await running(id)
  if (!p.hello?.routes) throw new ApiError(404, 'not_found', 'This plugin has no routes.')
  const user: PluginUser = { id: auth.user.id, username: auth.user.username, admin: actsAsAdmin(auth) }
  return withCtx(p, { kind: 'user', auth }, (ctx) => hostCall(p, { t: 'call', kind: 'route', ctx, req: { ...req, user } }, ROUTE_TIMEOUT) as Promise<RouteResponse>)
}

export async function runJob(id: string, job: string) {
  const p = await running(id)
  return withCtx(p, { kind: 'plugin' }, (ctx) => hostCall(p, { t: 'call', kind: 'job', ctx, job }, JOB_TIMEOUT))
}

export async function deliver(id: string, event: string, payload: unknown) {
  const p = procs.get(id)
  if (!p || p.state !== 'running' || !p.hello?.events.includes(event)) return false
  await withCtx(p, { kind: 'plugin' }, (ctx) => hostCall(p, { t: 'call', kind: 'event', ctx, event, payload }, EVENT_TIMEOUT))
  return true
}

export async function runSchedule(id: string, run: ScheduleRun) {
  const p = await running(id)
  if (!p.hello?.schedules) throw new ApiError(404, 'not_found', 'This plugin has no schedule handler.')
  return withCtx(p, { kind: 'plugin' }, (ctx) => hostCall(p, { t: 'call', kind: 'schedule', ctx, run }, JOB_TIMEOUT))
}

const PROVIDER_TIMEOUT = 10_000

export function playerProviders() {
  return [...procs.values()].filter((p) => p.state === 'running' && p.hello?.players).map((p) => ({ id: p.id, manifest: p.row.manifest, actions: p.hello!.players!.actions, inputs: p.hello!.players!.inputs ?? {} })).sort((a, b) => a.id.localeCompare(b.id))
}

const asUser = (auth: Auth): PluginUser | null => (auth.user.plugin ? null : { id: auth.user.id, username: auth.user.username, admin: actsAsAdmin(auth) })

export async function providePlayers(id: string, auth: Auth, server: string): Promise<ProviderPlayer[]> {
  const p = procs.get(id)
  if (!p || p.state !== 'running' || !p.hello?.players) throw new ApiError(503, 'plugin_stopped', 'The players provider is not running.')
  const r = await withCtx(p, { kind: 'user', auth, provider: { server, perm: 'players.read' } }, (ctx) => hostCall(p, { t: 'call', kind: 'players', ctx, op: 'list', server, user: asUser(auth) }, PROVIDER_TIMEOUT))
  return Array.isArray(r) ? (r as ProviderPlayer[]).slice(0, 1000) : []
}

export async function providePlayerAction(id: string, auth: Auth, server: string, input: PlayerActionInput): Promise<{ command?: string }> {
  const p = procs.get(id)
  if (!p || p.state !== 'running' || !p.hello?.players?.actions.includes(input.action)) throw new ApiError(503, 'plugin_stopped', 'The players provider is not running.')
  const r = await withCtx(p, { kind: 'user', auth, provider: { server, perm: permFor(input.action) } }, (ctx) => hostCall(p, { t: 'call', kind: 'players', ctx, op: 'action', server, input, user: asUser(auth) }, PROVIDER_TIMEOUT))
  return r && typeof r === 'object' ? (r as { command?: string }) : {}
}

export const runningPlugins = () => [...procs.values()].filter((p) => p.state === 'running').map((p) => ({ id: p.id, granted: p.row.granted, events: p.hello?.events ?? [], manifest: p.row.manifest }))

export async function runDueJobs() {
  const due = await sql`select j.plugin_id, j.job, j.every_ms, j.cron, j.timezone from plugin_jobs j join plugins p on p.id = j.plugin_id
    where p.enabled and 'jobs' = any(p.granted) and j.next_run_at <= now() order by j.next_run_at limit 100`
  let ran = 0
  for (const j of due) {
    const next = j.cron ? (nextRun(j.cron, j.timezone ?? 'UTC') ?? new Date(Date.now() + 366 * 86_400_000)) : new Date(Date.now() + Number(j.every_ms))
    await sql`update plugin_jobs set next_run_at = ${next} where plugin_id = ${j.plugin_id} and job = ${j.job}`
    try {
      await runJob(j.plugin_id, j.job)
      await sql`update plugin_jobs set last_run_at = now(), last_error = null where plugin_id = ${j.plugin_id} and job = ${j.job}`
      ran++
    } catch (e) {
      await sql`update plugin_jobs set last_run_at = now(), last_error = ${e instanceof Error ? e.message.slice(0, 1000) : String(e)} where plugin_id = ${j.plugin_id} and job = ${j.job}`
    }
  }
  return ran
}
