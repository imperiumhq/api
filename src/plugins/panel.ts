import type { Hono } from 'hono'
import { INTERNAL, type Auth } from '../lib/auth'
import { ApiError, bad, str } from '../lib/http'
import { PANEL_METHODS, type PanelMethod } from './sdk/server/protocol'

let app: Hono | undefined

export const usePanelApp = (a: Hono) => {
  app = a
}

const enc = encodeURIComponent

type Call = { method: 'GET' | 'POST' | 'PUT'; path: string; body?: Record<string, unknown> }

const server = (p: Record<string, unknown>) => enc(str(p.server, 'server', { max: 64 }))
const player = (p: Record<string, unknown>) => enc(str(p.player, 'player', { max: 128 }))
const qs = (o: Record<string, string | undefined>) => {
  const s = new URLSearchParams(Object.entries(o).filter((e): e is [string, string] => e[1] !== undefined && e[1] !== '')).toString()
  return s ? `?${s}` : ''
}
const opt = (v: unknown) => (v === undefined || v === null ? undefined : String(v))

const routes: Record<PanelMethod, (p: Record<string, unknown>) => Call> = {
  'servers.list': () => ({ method: 'GET', path: '/servers?live=1' }),
  'servers.get': (p) => ({ method: 'GET', path: `/servers/${server(p)}?live=1` }),
  'servers.power': (p) => ({ method: 'POST', path: `/servers/${server(p)}/power`, body: { signal: p.signal } }),
  'console.logs': (p) => ({ method: 'GET', path: `/servers/${server(p)}/logs${qs({ lines: opt(p.lines) })}` }),
  'console.socket': (p) => ({ method: 'GET', path: `/servers/${server(p)}/ws-token` }),
  'console.send': (p) => ({ method: 'POST', path: `/servers/${server(p)}/command`, body: { command: p.command } }),
  'files.list': (p) => ({ method: 'GET', path: `/servers/${server(p)}/files${qs({ directory: opt(p.path) })}` }),
  'files.read': (p) => ({ method: 'GET', path: `/servers/${server(p)}/files/contents${qs({ file: opt(p.path) })}` }),
  'files.write': (p) => ({ method: 'PUT', path: `/servers/${server(p)}/files/contents`, body: { file: p.path, content: p.content } }),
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

export async function panelCall(method: PanelMethod, params: Record<string, unknown>, auth: Auth): Promise<unknown> {
  if (!app) throw new ApiError(503, 'unavailable', 'The panel is still starting.')
  if (!params || typeof params !== 'object' || Array.isArray(params)) throw bad('params must be an object.', 'params')
  const call = routes[method](params)
  const res = await app.request(`/api${call.path}`, { method: call.method, headers: call.body ? { 'content-type': 'application/json' } : {}, body: call.body ? JSON.stringify(call.body) : undefined }, { [INTERNAL]: auth })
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
