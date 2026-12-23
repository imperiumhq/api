import type { Hono } from 'hono'
import { plainPath } from '../lib/address'
import { INTERNAL, type Auth } from '../lib/auth'
import { ApiError, bad, str } from '../lib/http'
import { sql } from '../lib/db'
import { cleanPath, HOLD } from '../routes/files'
import { isService } from './identity'
import type { PluginRow } from './registry'
import { inScope, scoped, scopedServer, serverFactsMany } from './scope'
import { LIMITS, PANEL_METHODS, WAIT_STATES, type PanelMethod, type WaitState } from './sdk/server/protocol'
import { gameRcon, providerCommand, type ProviderGrant } from './game'
import { setSoftware } from './software'
import { exportContent } from './content-export'
import { parseHop, resolveDownload } from './redirects'

let app: Hono | undefined

export const usePanelApp = (a: Hono) => {
  app = a
}

export const waitStep = { ms: Number(process.env.PLUGIN_WAIT_MS ?? 2000) }

const enc = encodeURIComponent

type Call = { method: 'GET' | 'POST' | 'PUT' | 'PATCH'; path: string; body?: Record<string, unknown> }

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
  'files.readBytes': (p) => {
    const length = p.length === undefined || p.length === null ? LIMITS.readBytes : Number(p.length)
    if (!Number.isInteger(length) || length < 1 || length > LIMITS.readBytes) throw bad(`length must be a whole number from 1 to ${LIMITS.readBytes}.`, 'length')
    return { method: 'GET', path: `/servers/${server(p)}/files/bytes${qs({ file: path(p.path), offset: opt(p.offset), length: String(length) })}` }
  },
  'servers.backups.create': (p) => ({ method: 'POST', path: `/servers/${server(p)}/backups`, body: { name: p.name, ignored: p.ignored, locked: p.locked } }),
  'servers.backups.list': (p) => ({ method: 'GET', path: `/servers/${server(p)}/backups` }),
  'servers.backups.get': (p) => ({ method: 'GET', path: `/servers/${server(p)}/backups/${enc(str(p.backup, 'backup', { max: 20 }))}` }),
  'databases.list': (p) => ({ method: 'GET', path: `/servers/${server(p)}/databases` }),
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

export type CallOpts = { skipProvider?: boolean; provider?: ProviderGrant; holdMs?: number }

async function request(call: Call, auth: Auth, opts: { skipProvider?: boolean; hold?: number } = {}): Promise<any> {
  if (!app) throw new ApiError(503, 'unavailable', 'The panel is still starting.')
  if (!plainPath(call.path.split('?')[0]!)) throw new ApiError(422, 'invalid', 'That id is not allowed.')
  const res = await app.request(`/api${call.path}`, { method: call.method, headers: call.body ? { 'content-type': 'application/json' } : {}, body: call.body ? JSON.stringify(call.body) : undefined }, { [INTERNAL]: auth, ...(opts.skipProvider ? { [SKIP_PROVIDER]: true } : {}), ...(opts.hold === undefined ? {} : { [HOLD]: opts.hold }) })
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

async function waiting<T>(row: PluginRow, fn: () => Promise<T>): Promise<T> {
  const busy = waits.get(row.id) ?? 0
  if (busy >= 16) throw new ApiError(429, 'plugin_busy', 'This plugin is already waiting on 16 servers.')
  waits.set(row.id, busy + 1)
  try {
    return await fn()
  } finally {
    const n = (waits.get(row.id) ?? 1) - 1
    if (n > 0) waits.set(row.id, n)
    else waits.delete(row.id)
  }
}

const timeoutOf = (v: unknown, most: number, fallback: number) => Math.min(most, Math.max(1000, Number(v) || fallback))

const TASK_WAIT_SECS = 15

const readTask = (p: P, task: string, wait: number, auth: Auth) => request({ method: 'GET', path: `/servers/${server(p)}/files/tasks/${enc(task)}?wait=${wait}` }, auth)

async function waitTask(row: PluginRow, p: P, task: string, timeout: number, auth: Auth) {
  return waiting(row, async () => {
    const end = Date.now() + timeout
    let lost = 0
    for (;;) {
      const left = end - Date.now()
      try {
        const t = await readTask(p, task, Math.max(0, Math.min(TASK_WAIT_SECS, Math.floor(left / 1000))), auth)
        lost = 0
        if (t?.state !== 'running') return t
      } catch (e) {
        if (!(e instanceof ApiError) || e.status !== 503 || ++lost > 20) throw e
      }
      if (Date.now() + waitStep.ms > end) return readTask(p, task, 0, auth)
      await Bun.sleep(waitStep.ms)
    }
  })
}

async function finish(row: PluginRow, p: P, r: any, extra: P, auth: Auth, opts: CallOpts) {
  if (typeof r?.task !== 'string' || r.state !== 'running') return { ...r, ...extra }
  if (opts.holdMs !== undefined) return { $task: { id: r.task, extra } }
  const t = await waitTask(row, p, r.task, LIMITS.work, auth)
  if (t?.state === 'done') return { ...t.result, ...extra }
  if (t?.state === 'failed') throw new ApiError(502, 'daemon_error', String(t.error ?? 'The node could not finish that.'))
  throw new ApiError(502, 'too_slow', 'The node is still working on that after an hour.')
}

async function startTask(row: PluginRow, p: P, auth: Auth) {
  const { kind, ...rest } = p
  if (kind !== 'pull' && kind !== 'compress' && kind !== 'decompress') throw bad('kind must be pull, compress or decompress.', 'kind')
  const call = kind === 'pull' ? (await pullCall(row, rest)).call : routes[`files.${kind}`]!(rest)
  const r = await request(call, auth, { hold: 0 })
  if (typeof r?.task === 'string' && r.state === 'running') return { id: r.task, kind, state: 'running', result: null, error: null }
  return { id: '', kind, state: 'done', result: r, error: null }
}

async function waitBackup(row: PluginRow, p: P, auth: Auth) {
  const timeout = timeoutOf(p.timeout, LIMITS.work, 600_000)
  return waiting(row, async () => {
    const end = Date.now() + timeout
    for (;;) {
      const backup = await request(routes['servers.backups.get']!(p), auth)
      if (backup?.completedAt || Date.now() + waitStep.ms > end) return { backup, finished: !!backup?.completedAt }
      await Bun.sleep(waitStep.ms)
    }
  })
}

async function startupImages(p: P, auth: Auth) {
  const r = await request(routes['servers.startup.get']!(p), auth)
  const images: { label: string; image: string }[] = Array.isArray(r?.images) ? r.images : []
  return { image: String(r?.image ?? ''), images, listed: images.some((x) => x.image === r?.image) }
}

async function setImage(row: PluginRow, p: P, auth: Auth) {
  const wanted = str(p.image, 'image', { max: 255 })
  const { images } = await startupImages(p, auth)
  const hit = images.find((x) => x.image === wanted || x.label === wanted)
  if (hit) {
    const set = await request({ method: 'PUT', path: `/servers/${server(p)}/startup/image`, body: { image: hit.image } }, auth)
    if (set?.synced === false) throw new ApiError(502, 'not_synced', 'The image was saved, but the node did not take it yet.')
    return { image: set.image, label: set.label }
  }
  if (!row.granted.includes('servers.startup.admin')) throw new ApiError(403, 'plugin_permission', "That image is not on this template's list, and this plugin does not have the servers.startup.admin permission.")
  if (!auth.user.admin) throw new ApiError(403, 'forbidden', "Only an admin can use an image that is not on this template's list.")
  if (!/^[a-z0-9][A-Za-z0-9._:/@-]*$/.test(wanted)) throw bad('image must be a container image like ghcr.io/imperiumhq/java:21.', 'image')
  const r = await request({ method: 'PATCH', path: `/admin/servers/${server(p)}`, body: { image: wanted } }, auth)
  if (r?.synced === false) throw new ApiError(502, 'not_synced', 'The image was saved, but the node did not take it yet.')
  return { image: wanted, label: null }
}

async function databaseList(row: PluginRow, p: P, auth: Auth) {
  const r = await request(routes['databases.list']!(p), auth)
  const reveal = row.granted.includes('databases.passwords')
  const items: P[] = Array.isArray(r?.items) ? r.items : []
  return { items: items.map((d) => ({ id: d.id, name: d.name, username: d.username, host: d.host, port: d.port, password: reveal && typeof d.password === 'string' ? d.password : null })) }
}

async function waitFor(row: PluginRow, p: P, auth: Auth) {
  const state = p.state as WaitState
  if (!WAIT_STATES.includes(state)) throw bad(`state must be one of ${WAIT_STATES.join(', ')}.`, 'state')
  const timeout = timeoutOf(p.timeout, LIMITS.waitFor, 60_000)
  return waiting(row, async () => {
    const end = Date.now() + timeout
    for (;;) {
      const s = await request({ method: 'GET', path: `/servers/${server(p)}?live=1` }, auth)
      const now = state === 'installed' ? (s?.status === 'installing' || s?.task ? 'installing' : s?.status === 'install_failed' ? 'install_failed' : 'installed') : String(s?.power ?? 'offline')
      if (now === state) return { state: now, reached: true }
      if (now === 'install_failed' || Date.now() + waitStep.ms > end) return { state: now, reached: false }
      await Bun.sleep(waitStep.ms)
    }
  })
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

async function pullCall(row: PluginRow, p: P): Promise<{ call: Call; url: string; redirects: number }> {
  const raw = typeof p.url === 'string' ? p.url : ''
  parseHop(raw)
  for (const k of ['sha256', 'sha512'] as const) if (p[k] !== undefined && (typeof p[k] !== 'string' || !HEX[k].test(p[k] as string))) throw bad(`${k} must be a hex digest.`, k)
  const name = p.name === undefined || p.name === null || p.name === '' ? undefined : str(p.name, 'name', { max: 255 })
  const root = dir(p.dir)
  const { url, hops } = await resolveDownload(row, raw)
  return { call: { method: 'POST', path: `/servers/${server(p)}/files/pull`, body: { root, url: url.toString(), fileName: name, sha256: p.sha256, sha512: p.sha512 } }, url: url.toString(), redirects: hops.length - 1 }
}

async function pull(row: PluginRow, p: P, auth: Auth, opts: CallOpts) {
  const { call, url, redirects } = await pullCall(row, p)
  const r = await finish(row, p, await request(call, auth, { hold: opts.holdMs }), { url, redirects }, auth, opts)
  return '$task' in r ? r : { path: r.path ?? null, bytes: r.bytes ?? null, verified: r.verified === true, url, redirects }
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

export async function panelCall(row: PluginRow, method: PanelMethod, params: P, auth: Auth, opts: CallOpts = {}): Promise<unknown> {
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
  const p: P = { ...params, server: facts.id }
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
      return pull(row, p, auth, opts)
    case 'files.copy':
    case 'files.compress':
    case 'files.decompress':
      return finish(row, p, await request(routes[method]!(p), auth, { hold: opts.holdMs }), {}, auth, opts)
    case 'files.task.start':
      return startTask(row, p, auth)
    case 'files.task.get':
      return readTask(p, str(p.task, 'task', { max: 64 }), Math.min(TASK_WAIT_SECS, Math.max(0, Math.floor(Number(p.wait) || 0))), auth)
    case 'files.task.wait':
      return waitTask(row, p, str(p.task, 'task', { max: 64 }), timeoutOf(p.timeout, LIMITS.work, 600_000), auth)
    case 'files.readBytes': {
      const { file: _f, ...r } = await request(routes[method]!(p), auth)
      return r
    }
    case 'servers.reinstall':
      return { status: (await request(routes[method]!(p), auth)).status }
    case 'servers.backups.create':
      return request(routes[method]!(p), auth, { hold: opts.holdMs ?? 5000 })
    case 'servers.backups.wait':
      return waitBackup(row, p, auth)
    case 'servers.startup.images':
      return startupImages(p, auth)
    case 'servers.startup.setImage':
      return setImage(row, p, auth)
    case 'servers.setSoftware':
      return setSoftware(row, facts, p, auth)
    case 'servers.content.export':
      return exportContent(row, facts, auth)
    case 'databases.list':
      return databaseList(row, p, auth)
    case 'console.send':
      if (opts.provider) return providerCommand(row, facts, p, auth, opts.provider)
      break
    case 'files.writeBytes':
      return writeBytes(p, auth)
    case 'files.delete':
      return remove(p, auth)
    case 'game.rcon':
      return gameRcon(row, facts, p, auth, opts.provider)
    case 'servers.startup.get': {
      const r = await request(routes[method]!(p), auth)
      const [t] = await sql`select t.install_image, t.install_entry, t.install_script from servers s join templates t on t.id = s.template_id where s.id = ${facts.pk}`
      return { ...r, install: { image: t?.install_image ?? null, entrypoint: t?.install_entry ?? null, script: t?.install_script ?? null, readOnly: true } }
    }
  }
  return request(routes[method]!(p), auth, method.startsWith('players.') ? { skipProvider: opts.skipProvider } : {})
}
