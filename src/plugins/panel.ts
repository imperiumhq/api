import type { Hono } from 'hono'
import { INTERNAL, type Auth } from '../lib/auth'
import { ApiError, bad, str } from '../lib/http'
import { sql } from '../lib/db'
import { cleanPath } from '../routes/files'
import { isService } from './identity'
import type { PluginRow } from './registry'
import { inScope, scoped, scopedServer, serverFactsMany } from './scope'
import { LIMITS, PANEL_METHODS, WAIT_STATES, type PanelMethod, type WaitState } from './sdk/server/protocol'
import { gameRcon } from './game'
import { parseHop, resolveDownload } from './redirects'

let app: Hono | undefined

export const usePanelApp = (a: Hono) => {
  app = a
}

export const waitStep = { ms: Number(process.env.PLUGIN_WAIT_MS ?? 2000) }

const enc = encodeURIComponent

type Call = { method: 'GET' | 'POST' | 'PUT'; path: string; body?: Record<string, unknown> }

type P = Record<string, unknown>

const server = (p: P) => enc(str(p.server, 'server', { max: 64 }))
const player = (p: P) => enc(str(p.player, 'player', { max: 128 }))
const qs = (o: Record<string, string | undefined>) => {
  const s = new URLSearchParams(Object.entries(o).filter((e): e is [string, string] => e[1] !== undefined && e[1] !== '')).toString()
  return s ? `?${s}` : ''
}
const opt = (v: unknown) => (v === undefined || v === null ? undefined : String(v))

const path = (v: unknown, field = 'path') => {
  const p = cleanPath(v, field)
  if (p === '/') throw bad(`${field} can't be the server's folder itself.`, field)
  return p
}
const parent = (p: string) => p.slice(0, p.lastIndexOf('/')) || '/'
const base = (p: string) => p.slice(p.lastIndexOf('/') + 1)
const paths = (v: unknown) => {
  const list = Array.isArray(v) ? v : typeof v === 'string' ? [v] : null
  if (!list || !list.length || list.length > 1000) throw bad('paths must list 1 to 1000 files.', 'paths')
  return list.map((x, i) => path(x, `paths.${i}`))
}
const dir = (v: unknown) => (v === undefined || v === null || v === '' ? '/' : cleanPath(v, 'dir'))

const routes: Partial<Record<PanelMethod, (p: P) => Call>> = {
  'servers.get': (p) => ({ method: 'GET', path: `/servers/${server(p)}?live=1` }),
  'servers.power': (p) => ({ method: 'POST', path: `/servers/${server(p)}/power`, body: { signal: p.signal } }),
  'servers.startup.get': (p) => ({ method: 'GET', path: `/servers/${server(p)}/startup` }),
  'servers.reinstall': (p) => ({ method: 'POST', path: `/servers/${server(p)}/reinstall` }),
  'console.logs': (p) => ({ method: 'GET', path: `/servers/${server(p)}/logs${qs({ lines: opt(p.lines) })}` }),
  'console.socket': (p) => ({ method: 'GET', path: `/servers/${server(p)}/ws-token` }),
  'console.send': (p) => ({ method: 'POST', path: `/servers/${server(p)}/command`, body: { command: p.command } }),
  'files.list': (p) => ({ method: 'GET', path: `/servers/${server(p)}/files${qs({ directory: opt(p.path) })}` }),
  'files.read': (p) => ({ method: 'GET', path: `/servers/${server(p)}/files/contents${qs({ file: opt(p.path) })}` }),
  'files.write': (p) => ({ method: 'PUT', path: `/servers/${server(p)}/files/contents`, body: { file: p.path, content: p.content } }),
  'files.writeBytes': (p) => ({ method: 'PUT', path: `/servers/${server(p)}/files/bytes`, body: { file: p.path, data: p.data } }),
  'files.search': (p) => ({ method: 'GET', path: `/servers/${server(p)}/files/search${qs({ root: dir(p.dir), query: opt(p.query), content: p.content ? '1' : undefined, limit: opt(p.limit) })}` }),
  'files.mkdir': (p) => {
    const full = path(p.path)
    return { method: 'POST', path: `/servers/${server(p)}/files/folder`, body: { path: parent(full), name: base(full) } }
  },
  'files.rename': (p) => ({ method: 'PUT', path: `/servers/${server(p)}/files/rename`, body: { root: '/', files: [{ from: path(p.from, 'from'), to: path(p.to, 'to') }] } }),
  'files.copy': (p) => ({ method: 'POST', path: `/servers/${server(p)}/files/copy`, body: { location: path(p.path) } }),
  'files.compress': (p) => ({ method: 'POST', path: `/servers/${server(p)}/files/compress`, body: { root: dir(p.dir), files: paths(p.paths), format: p.format, name: p.name } }),
  'files.decompress': (p) => {
    const file = path(p.path)
    const root = p.dir === undefined || p.dir === null || p.dir === '' ? parent(file) : cleanPath(p.dir, 'dir')
    const prefix = root === '/' ? '/' : `${root}/`
    if (!file.startsWith(prefix)) throw bad('dir must be a folder that holds the archive.', 'dir')
    return { method: 'POST', path: `/servers/${server(p)}/files/decompress`, body: { root, file: file.slice(prefix.length) } }
  },
  'game.query': (p) => ({ method: 'GET', path: `/servers/${server(p)}/query${qs({ protocol: opt(p.protocol), port: opt(p.port) })}` }),
  'players.list': (p) => ({ method: 'GET', path: `/servers/${server(p)}/players` }),
  'players.get': (p) => ({ method: 'GET', path: `/servers/${server(p)}/players/${player(p)}` }),
  'players.lists': (p) => ({ method: 'GET', path: `/servers/${server(p)}/players/lists` }),
  'players.action': (p) => {
    const { server: _s, player: _p, ...rest } = p
    return { method: 'POST', path: `/servers/${server(p)}/players/${player(p)}/actions`, body: rest }
  },
  'users.list': (p) => ({ method: 'GET', path: `/admin/users${qs({ q: opt(p.q), limit: opt(p.limit), cursor: opt(p.cursor) })}` }),
  'nodes.list': () => ({ method: 'GET', path: '/admin/nodes' }),
}

export const isPanelMethod = (m: unknown): m is PanelMethod => typeof m === 'string' && Object.hasOwn(PANEL_METHODS, m)

export const permissionFor = (m: PanelMethod) => PANEL_METHODS[m]

export const SKIP_PROVIDER = Symbol('imperium.skip-player-provider')

async function request(call: Call, auth: Auth, opts: { skipProvider?: boolean } = {}): Promise<any> {
  if (!app) throw new ApiError(503, 'unavailable', 'The panel is still starting.')
  const res = await app.request(`/api${call.path}`, { method: call.method, headers: call.body ? { 'content-type': 'application/json' } : {}, body: call.body ? JSON.stringify(call.body) : undefined }, { [INTERNAL]: auth, ...(opts.skipProvider ? { [SKIP_PROVIDER]: true } : {}) })
  const text = await res.text()
  let data: any = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = text
  }
  if (res.status >= 400) {
    const status = ([400, 401, 402, 403, 404, 409, 422, 429, 502, 503] as const).find((s) => s === res.status) ?? 502
    throw new ApiError(status, data?.error?.code ?? 'panel_error', data?.error?.message ?? 'The panel refused that call.', data?.error?.field)
  }
  return data
}

const waits = new Map<string, number>()

async function waitFor(row: PluginRow, p: P, auth: Auth) {
  const state = p.state as WaitState
  if (!WAIT_STATES.includes(state)) throw bad(`state must be one of ${WAIT_STATES.join(', ')}.`, 'state')
  const timeout = Math.min(LIMITS.waitFor, Math.max(1000, Number(p.timeout) || 60_000))
  const busy = waits.get(row.id) ?? 0
  if (busy >= 16) throw new ApiError(429, 'plugin_busy', 'This plugin is already waiting on 16 servers.')
  waits.set(row.id, busy + 1)
  try {
    const end = Date.now() + timeout
    for (;;) {
      const s = await request({ method: 'GET', path: `/servers/${server(p)}?live=1` }, auth)
      const now = state === 'installed' ? (s?.status === 'installing' ? 'installing' : s?.status === 'install_failed' ? 'install_failed' : 'installed') : String(s?.power ?? 'offline')
      if (now === state) return { state: now, reached: true }
      if (now === 'install_failed' || Date.now() + waitStep.ms > end) return { state: now, reached: false }
      await Bun.sleep(waitStep.ms)
    }
  } finally {
    const n = (waits.get(row.id) ?? 1) - 1
    if (n > 0) waits.set(row.id, n)
    else waits.delete(row.id)
  }
}

const join = (dir: string, name: string) => (dir === '/' ? `/${name}` : `${dir}/${name}`)

const isoOf = (v: unknown) => {
  if (typeof v === 'number' && Number.isFinite(v)) return new Date(v < 1e12 ? v * 1000 : v).toISOString()
  if (typeof v === 'string' && v && !Number.isNaN(Date.parse(v))) return new Date(v).toISOString()
  return null
}

const modeOf = (v: unknown) => {
  if (typeof v === 'number' && Number.isInteger(v) && v >= 0) return (v & 0o7777).toString(8).padStart(3, '0')
  if (typeof v === 'string' && v) return v
  return null
}

export function fileEntry(e: Record<string, unknown>, dir: string) {
  const name = String(e.name ?? '')
  const directory = e.kind === 'directory' || e.directory === true || e.isDirectory === true || e.file === false || e.isFile === false
  return { name, path: join(dir, name), directory, size: Number(e.size ?? 0) || 0, modified: isoOf(e.modifiedTs ?? e.modified_ts ?? e.modified ?? e.modifiedAt ?? e.mtime), mode: modeOf(e.mode) }
}

async function list(p: P, auth: Auth) {
  const r = await request(routes['files.list']!(p), auth)
  const directory = typeof r?.directory === 'string' ? r.directory : '/'
  const items: Record<string, unknown>[] = Array.isArray(r?.items) ? r.items : []
  return { directory, items: items.filter((x) => x && typeof x === 'object').map((x) => fileEntry(x, directory)) }
}

async function stat(p: P, auth: Auth) {
  const full = cleanPath(p.path, 'path')
  if (full === '/') return { name: '', path: '/', directory: true, size: 0, modified: null, mode: null }
  const listing = await list({ server: p.server, path: parent(full) }, auth).catch((e) => {
    if (e instanceof ApiError && e.status === 404) return { items: [] as ReturnType<typeof fileEntry>[] }
    throw e
  })
  return listing.items.find((x) => x.name === base(full)) ?? null
}

const HEX = { sha256: /^[0-9a-fA-F]{64}$/, sha512: /^[0-9a-fA-F]{128}$/ }

async function pull(row: PluginRow, p: P, auth: Auth) {
  const raw = typeof p.url === 'string' ? p.url : ''
  parseHop(raw)
  for (const k of ['sha256', 'sha512'] as const) if (p[k] !== undefined && (typeof p[k] !== 'string' || !HEX[k].test(p[k] as string))) throw bad(`${k} must be a hex digest.`, k)
  const name = p.name === undefined || p.name === null || p.name === '' ? undefined : str(p.name, 'name', { max: 255 })
  const root = dir(p.dir)
  const { url, hops } = await resolveDownload(row, raw)
  const r = await request({ method: 'POST', path: `/servers/${server(p)}/files/pull`, body: { root, url: url.toString(), fileName: name, sha256: p.sha256, sha512: p.sha512 } }, auth)
  return { path: r?.path ?? null, bytes: r?.bytes ?? null, verified: r?.verified === true, url: url.toString(), redirects: hops.length - 1 }
}

function writeBytes(p: P, auth: Auth) {
  if (typeof p.data !== 'string') throw bad('data must be base64 text.', 'data')
  if (p.data.length > Math.ceil(LIMITS.writeBytes / 3) * 4 + 4) throw bad('data must be at most 16 MB.', 'data')
  return request(routes['files.writeBytes']!(p), auth)
}

async function remove(p: P, auth: Auth) {
  const all = [...new Set(paths(p.paths))]
  const picked = new Set(all)
  const inside = (f: string) => {
    for (let d = parent(f); d !== '/'; d = parent(d)) if (picked.has(d)) return true
    return false
  }
  const groups = new Map<string, string[]>()
  for (const f of all.filter((f) => !inside(f))) {
    const list = groups.get(parent(f))
    if (list) list.push(base(f))
    else groups.set(parent(f), [base(f)])
  }
  const trash = p.trash === undefined ? true : p.trash
  const work = [...groups]
  const total = work.reduce((n, [, files]) => n + files.length, 0)
  let done = 0
  for (const [i, [root, files]] of work.entries()) {
    try {
      await request({ method: 'POST', path: `/servers/${server(p)}/files/delete`, body: { root, files, trash } }, auth)
    } catch (e) {
      if (!done || !(e instanceof ApiError)) throw e
      const left = work.slice(i + 1).flatMap(([r, names]) => names.map((n) => join(r, n)))
      const some = files.length > 1 ? ` Some of the ${files.length} files there may be gone too.` : ''
      const rest = left.length ? ` Not tried: ${left.slice(0, 20).join(', ')}${left.length > 20 ? ` and ${left.length - 20} more` : ''}.` : ''
      throw new ApiError(e.status as 502, 'partly_deleted', `${done} of ${total} files were deleted. ${root} stopped it: ${e.message.replace(/\.$/, '')}.${some}${rest}`)
    }
    done += files.length
  }
  return { ok: true }
}

async function variables(row: PluginRow, method: 'servers.variables.get' | 'servers.variables.set', p: P, auth: Auth) {
  const admin = row.granted.includes('servers.startup.admin') && auth.user.admin
  const id = server(p)
  if (method === 'servers.variables.get') {
    const r = await request({ method: 'GET', path: admin ? `/admin/servers/${id}/variables` : `/servers/${id}/startup` }, auth)
    return r?.variables ?? []
  }
  if (!p.values || typeof p.values !== 'object' || Array.isArray(p.values)) throw bad('values must be an object of variable names to values.', 'values')
  const r = await request({ method: 'PUT', path: admin ? `/admin/servers/${id}/variables` : `/servers/${id}/startup/variables`, body: { variables: p.values } }, auth)
  return r?.variables ?? []
}

export async function panelCall(row: PluginRow, method: PanelMethod, params: P, auth: Auth, opts: { skipProvider?: boolean } = {}): Promise<unknown> {
  if (!params || typeof params !== 'object' || Array.isArray(params)) throw bad('params must be an object.', 'params')
  if (method === 'servers.list') {
    const list = await request({ method: 'GET', path: isService(auth) ? '/servers?live=1&all=1' : '/servers?live=1' }, auth)
    const items: { id: string }[] = Array.isArray(list) ? list : []
    if (!scoped(row.manifest)) return items
    const facts = await serverFactsMany(items.map((s) => s.id))
    return items.filter((s) => {
      const f = facts.get(s.id)
      return !!f && inScope(row.manifest, f)
    })
  }
  if (method === 'users.list' || method === 'nodes.list') return request(routes[method]!(params), auth)
  if (method === 'console.socket' && isService(auth)) throw new ApiError(403, 'plugin_permission', 'Background plugin code cannot open a live console. Use console.logs.')
  const facts = await scopedServer(row.manifest, params.server)
  const p = { ...params, server: facts.id }
  switch (method) {
    case 'servers.waitFor':
      return waitFor(row, p, auth)
    case 'servers.variables.get':
    case 'servers.variables.set':
      return variables(row, method, p, auth)
    case 'files.stat':
      return stat(p, auth)
    case 'files.list':
      return list(p, auth)
    case 'files.pull':
      return pull(row, p, auth)
    case 'files.writeBytes':
      return writeBytes(p, auth)
    case 'files.delete':
      return remove(p, auth)
    case 'game.rcon':
      return gameRcon(row, facts, p, auth)
    case 'servers.startup.get': {
      const r = await request(routes[method]!(p), auth)
      const [t] = await sql`select t.install_image, t.install_entry, t.install_script from servers s join templates t on t.id = s.template_id where s.id = ${facts.pk}`
      return { ...r, install: { image: t?.install_image ?? null, entrypoint: t?.install_entry ?? null, script: t?.install_script ?? null, readOnly: true } }
    }
  }
  return request(routes[method]!(p), auth, method.startsWith('players.') ? opts : {})
}
