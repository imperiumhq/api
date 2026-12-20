import type { JobSpec, PanelMethod, PluginUser } from './protocol'

export type { PluginUser } from './protocol'

export type Db = { query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T[]> }

export type Kv = {
  get<T = unknown>(key: string): Promise<T | null>
  set(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<void>
  list(prefix?: string): Promise<{ key: string; value: unknown }[]>
}

export type Settings = { all(): Promise<Record<string, unknown>>; get<T = unknown>(key: string): Promise<T | undefined> }

export type PowerSignal = 'start' | 'stop' | 'restart' | 'kill'

export type Panel = {
  call<T = unknown>(method: PanelMethod, params?: Record<string, unknown>): Promise<T>
  servers: { list(): Promise<unknown[]>; get(server: string): Promise<unknown>; power(server: string, signal: PowerSignal): Promise<unknown> }
  console: { send(server: string, command: string): Promise<unknown>; logs(server: string, lines?: number): Promise<{ lines: string[] }> }
  files: { list(server: string, path?: string): Promise<unknown>; read(server: string, path: string): Promise<unknown>; write(server: string, path: string, content: string): Promise<unknown> }
  players: { list(server: string): Promise<unknown>; get(server: string, player: string): Promise<unknown>; action(server: string, player: string, action: Record<string, unknown>): Promise<unknown> }
  users: { list(query?: { q?: string; limit?: number }): Promise<unknown> }
  nodes: { list(): Promise<unknown> }
}

export type Log = { debug(...a: unknown[]): void; info(...a: unknown[]): void; warn(...a: unknown[]): void; error(...a: unknown[]): void }

export type Context = {
  plugin: { id: string; version: string }
  user: PluginUser | null
  db: Db
  kv: Kv
  settings: Settings
  panel: Panel
  fetch(url: string, init?: { method?: string; headers?: Record<string, string>; body?: string | Uint8Array }): Promise<Response>
  log: Log
}

export type Request = {
  method: string
  path: string
  url: string
  headers: Record<string, string>
  header(name: string): string | undefined
  query(name: string): string | undefined
  param(name: string): string | undefined
  text(): Promise<string>
  json<T = unknown>(): Promise<T>
  bytes(): Promise<Uint8Array>
}

export type RouteContext = Context & {
  req: Request
  param(name: string): string | undefined
  query(name: string): string | undefined
  json(value: unknown, status?: number, headers?: Record<string, string>): Response
  text(value: string, status?: number, headers?: Record<string, string>): Response
  body(value: string | Uint8Array | null, status?: number, headers?: Record<string, string>): Response
}

export type Handler = (c: RouteContext) => Response | Promise<Response>

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

export type Routes = {
  get(path: string, h: Handler): Routes
  post(path: string, h: Handler): Routes
  put(path: string, h: Handler): Routes
  patch(path: string, h: Handler): Routes
  delete(path: string, h: Handler): Routes
  all(path: string, h: Handler): Routes
}

export type Job = JobSpec & { run(ctx: Context): unknown | Promise<unknown> }

export type EventHandler = (payload: any, ctx: Context) => unknown | Promise<unknown>

export type PluginDefinition = {
  routes?: (r: Routes) => void
  migrations?: string[]
  jobs?: Job[]
  events?: Record<string, EventHandler>
  start?: (ctx: Context) => unknown | Promise<unknown>
}

export function definePlugin<T extends PluginDefinition>(def: T): T {
  return def
}

type Entry = { method: Method | 'ALL'; parts: string[]; handler: Handler }

export class Router implements Routes {
  readonly entries: Entry[] = []

  private add(method: Entry['method'], path: string, handler: Handler) {
    if (typeof path !== 'string' || !path.startsWith('/')) throw new Error(`Route paths start with a slash: ${String(path)}`)
    if (typeof handler !== 'function') throw new Error(`The route ${method} ${path} has no handler.`)
    this.entries.push({ method, parts: path.split('/').filter(Boolean), handler })
    return this
  }

  get(path: string, h: Handler) {
    return this.add('GET', path, h)
  }
  post(path: string, h: Handler) {
    return this.add('POST', path, h)
  }
  put(path: string, h: Handler) {
    return this.add('PUT', path, h)
  }
  patch(path: string, h: Handler) {
    return this.add('PATCH', path, h)
  }
  delete(path: string, h: Handler) {
    return this.add('DELETE', path, h)
  }
  all(path: string, h: Handler) {
    return this.add('ALL', path, h)
  }

  match(method: string, path: string): { handler: Handler; params: Record<string, string> } | null {
    const segs = path.split('/').filter(Boolean)
    for (const e of this.entries) {
      if (e.method !== 'ALL' && e.method !== method) continue
      const params: Record<string, string> = {}
      let ok = true
      for (let i = 0; i < e.parts.length; i++) {
        const p = e.parts[i]!
        if (p === '*' && i === e.parts.length - 1) {
          params['*'] = segs.slice(i).join('/')
          i = segs.length
          break
        }
        const s = segs[i]
        if (s === undefined) {
          ok = false
          break
        }
        if (p.startsWith(':')) params[p.slice(1)] = decodeURIComponent(s)
        else if (p !== s) {
          ok = false
          break
        }
      }
      if (ok && (e.parts.at(-1) === '*' || e.parts.length === segs.length)) return { handler: e.handler, params }
    }
    return null
  }
}
