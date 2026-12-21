import type { ActionField, Capabilities, JobSpec, PanelMethod, PlayerActionInput, PluginSchedule, PluginUser, ProviderPlayer, ScheduleInput, ScheduleRun, WaitState } from './protocol'

export type { ActionField, ActionInputType, ActionValue, PlayerActionInput, PluginSchedule, PluginUser, ProviderPlayer, ProviderTarget, ProviderWhere, ScheduleInput, ScheduleRun } from './protocol'

export type Db = { query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T[]> }

export type Kv = {
  get<T = unknown>(key: string): Promise<T | null>
  set(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<void>
  list(prefix?: string): Promise<{ key: string; value: unknown }[]>
}

export type Settings = { all(): Promise<Record<string, unknown>>; get<T = unknown>(key: string): Promise<T | undefined> }

export type PowerSignal = 'start' | 'stop' | 'restart' | 'kill'

export type { WaitState } from './protocol'

export type Variable = { env: string; name: string; description: string; value: string; default: string; rules: string; required: boolean; editable: boolean; viewable?: boolean }

export type InstallScript = { image: string | null; entrypoint: string | null; script: string | null; readOnly: true }

export type Startup = { startup: string; templateStartup: string; image: string; images: { label: string; image: string }[]; memoryMiB: number; variables: Variable[]; install: InstallScript }

export type FileEntry = { name: string; path: string; directory: boolean; size: number; modified: string | null; mode: string | null }
export type FileStat = FileEntry

export type ArchiveFormat = 'zip' | 'tar' | 'tar.gz' | 'tar.zst' | 'tar.xz' | 'tar.bz2'

export type PullOptions = { url: string; dir?: string; name?: string; sha256?: string; sha512?: string }

export type PullResult = { path: string | null; bytes: number | null; verified: boolean; url: string; redirects: number }

export type BytesRead = { data: Uint8Array; offset: number; length: number; size: number; end: boolean }

export type FileWork =
  | ({ kind: 'pull' } & PullOptions)
  | { kind: 'compress'; paths: string | string[]; dir?: string; format?: ArchiveFormat; name?: string }
  | { kind: 'decompress'; path: string; dir?: string }

export type FileTask = { id: string; kind: 'pull' | 'compress' | 'decompress'; state: 'running' | 'done' | 'failed'; result: { path?: string | null; bytes?: number | null; verified?: boolean; entries?: number | null } | null; error: string | null }

export type Backup = { id: string; name: string; bytes: number | null; ok: boolean | null; locked: boolean; error: string | null; createdAt: string; completedAt: string | null }

export type StartupImages = { image: string; images: { label: string; image: string }[]; listed: boolean }

export type ServerDatabase = { id: string; name: string; username: string; host: string; port: number; password: string | null }

export type ContentItem = { id: string; kind: string; source: string; projectId: string; versionId: string | null; versionName: string | null; name: string; path: string; world: string | null; enabled: boolean; sort: number; sha512: string | null; files: string[]; dependsOn: string[]; installedAt: string }

export type ContentExport = { server: string; items: ContentItem[]; exportedAt: string; closesAt: string }

export type FetchInit = { method?: string; headers?: Record<string, string>; body?: string | Uint8Array; redirect?: 'follow' | 'manual' }

export type Files = {
  list(server: string, path?: string): Promise<{ directory: string; items: FileEntry[] }>
  read(server: string, path: string): Promise<unknown>
  readBytes(server: string, path: string, opts?: { offset?: number; length?: number }): Promise<BytesRead>
  write(server: string, path: string, content: string): Promise<unknown>
  writeBytes(server: string, path: string, data: Uint8Array | string): Promise<{ file: string; bytes: number }>
  stat(server: string, path: string): Promise<FileStat | null>
  search(server: string, query: string, opts?: { dir?: string; content?: boolean; limit?: number }): Promise<unknown[]>
  mkdir(server: string, path: string): Promise<{ path: string }>
  rename(server: string, from: string, to: string): Promise<{ renamed: number }>
  copy(server: string, path: string): Promise<{ path: string | null }>
  delete(server: string, paths: string | string[], opts?: { trash?: boolean }): Promise<{ ok: true }>
  compress(server: string, paths: string | string[], opts?: { dir?: string; format?: ArchiveFormat; name?: string }): Promise<{ path: string | null }>
  decompress(server: string, path: string, opts?: { dir?: string }): Promise<{ entries: number | null }>
  pull(server: string, opts: PullOptions): Promise<PullResult>
  tasks: {
    start(server: string, work: FileWork): Promise<FileTask>
    get(server: string, task: string): Promise<FileTask>
    wait(server: string, task: string, timeoutMs?: number): Promise<FileTask>
  }
}

export type QueryProtocol = 'minecraft' | 'bedrock' | 'source' | 'cfx' | 'tcp'

export type GameQuery = { protocol: QueryProtocol; port: number; online: boolean; name?: string | null; map?: string | null; version?: string | null; players?: number | null; max?: number | null; list?: { name: string; id?: string; ping?: number; time?: number }[]; ping?: number } & Record<string, unknown>

export type RconResult = { output: string; truncated: boolean; protocol: 'source' | 'webrcon' | 'telnet' | 'battleye' }

export type Panel = {
  call<T = unknown>(method: PanelMethod, params?: Record<string, unknown>): Promise<T>
  capabilities(): Promise<Capabilities>
  servers: {
    list(): Promise<unknown[]>
    get(server: string): Promise<unknown>
    power(server: string, signal: PowerSignal): Promise<unknown>
    waitFor(server: string, state: WaitState, timeoutMs?: number): Promise<{ state: string; reached: boolean }>
    startup: { get(server: string): Promise<Startup>; images(server: string): Promise<StartupImages>; setImage(server: string, image: string): Promise<{ image: string; label: string | null }> }
    variables: { get(server: string): Promise<Variable[]>; set(server: string, values: Record<string, string | number | boolean | null>): Promise<Variable[]> }
    reinstall(server: string): Promise<{ status: 'installing' }>
    setSoftware(server: string, installed: { software: string; version: string }): Promise<{ software: string; version: string }>
    backups: {
      create(server: string, opts?: { name?: string; ignored?: string[]; locked?: boolean }): Promise<Backup>
      list(server: string): Promise<Backup[]>
      get(server: string, backup: string): Promise<Backup>
      wait(server: string, backup: string, timeoutMs?: number): Promise<{ backup: Backup; finished: boolean }>
    }
    content: { export(server: string): Promise<ContentExport> }
  }
  console: { send(server: string, command: string): Promise<unknown>; logs(server: string, lines?: number): Promise<{ lines: string[] }> }
  game: { query(server: string, opts?: { protocol?: QueryProtocol; port?: number }): Promise<GameQuery>; rcon(server: string, opts: { command: string }): Promise<RconResult> }
  files: Files
  players: { list(server: string): Promise<unknown>; get(server: string, player: string): Promise<unknown>; action(server: string, player: string, action: Record<string, unknown>): Promise<unknown> }
  databases: { list(server: string): Promise<{ items: ServerDatabase[] }> }
  users: { list(query?: { q?: string; limit?: number }): Promise<unknown> }
  nodes: { list(): Promise<unknown> }
}

export type ServerData = {
  game(server: string): Promise<{ server: string; game: string; inScope: boolean }>
  settings: { all(server: string): Promise<Record<string, unknown>>; get<T = unknown>(server: string, key: string): Promise<T | undefined> }
  kv: {
    get<T = unknown>(server: string, key: string): Promise<T | null>
    set(server: string, key: string, value: unknown): Promise<void>
    delete(server: string, key: string): Promise<void>
    list(server: string, prefix?: string): Promise<{ key: string; value: unknown }[]>
  }
}

export type Schedules = {
  set(server: string, key: string, input: ScheduleInput): Promise<PluginSchedule>
  get(server: string, key: string): Promise<PluginSchedule | null>
  list(server?: string): Promise<PluginSchedule[]>
  delete(server: string, key: string): Promise<void>
}

export type Log = { debug(...a: unknown[]): void; info(...a: unknown[]): void; warn(...a: unknown[]): void; error(...a: unknown[]): void }

export type Context = {
  plugin: { id: string; version: string }
  user: PluginUser | null
  db: Db
  kv: Kv
  settings: Settings
  server: ServerData
  schedules: Schedules
  panel: Panel
  fetch(url: string, init?: FetchInit): Promise<Response>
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

export type PlayersProvider = {
  list(server: string, ctx: Context): ProviderPlayer[] | Promise<ProviderPlayer[]>
  actions?: (string | { id: string; inputs: ActionField[] })[]
  action?(server: string, input: PlayerActionInput, ctx: Context): void | { command?: string } | Promise<void | { command?: string }>
}

export type PluginDefinition = {
  routes?: (r: Routes) => void
  migrations?: string[]
  jobs?: Job[]
  events?: Record<string, EventHandler>
  players?: PlayersProvider
  schedule?: (run: ScheduleRun, ctx: Context) => unknown | Promise<unknown>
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
