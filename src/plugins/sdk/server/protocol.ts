export const PROTOCOL = 1

export const FRAME = '\u001eIMP '

export const MAX_LINE = 8 * 1024 * 1024

export type PluginUser = { id: string; username: string; admin: boolean }

export type RouteRequest = {
  method: string
  path: string
  query: Record<string, string>
  headers: Record<string, string>
  body: string | null
  user: PluginUser | null
}

export type RouteResponse = { status: number; headers: Record<string, string>; body: string }

export type RpcError = { code: string; message: string; status?: number }

export type JobSpec = { id: string; every: string }

export type Hello = { t: 'hello'; protocol: number; migrations: string[]; jobs: JobSpec[]; events: string[]; routes: boolean }

export type HostCall =
  | { t: 'call'; id: number; kind: 'route'; ctx: string; req: RouteRequest }
  | { t: 'call'; id: number; kind: 'job'; ctx: string; job: string }
  | { t: 'call'; id: number; kind: 'event'; ctx: string; event: string; payload: unknown }

export type Reply = { t: 'reply'; id: number; ok: true; value: unknown } | { t: 'reply'; id: number; ok: false; error: RpcError }

export type HostMessage = HostCall | Reply | { t: 'stop' }

export type ChildCall = { t: 'call'; id: number; method: ChildMethod; params: Record<string, unknown>; ctx?: string }

export type ChildMessage = Hello | ChildCall | Reply | { t: 'log'; level: LogLevel; message: string } | { t: 'fatal'; message: string }

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export const CHILD_METHODS = ['db.query', 'kv.get', 'kv.set', 'kv.delete', 'kv.list', 'settings.get', 'panel', 'fetch', 'server.kv.get', 'server.kv.set', 'server.kv.delete', 'server.kv.list', 'server.settings.get', 'server.game', 'capabilities'] as const

export type ChildMethod = (typeof CHILD_METHODS)[number]

export const PANEL_METHODS = {
  'servers.list': 'servers.read',
  'servers.get': 'servers.read',
  'servers.power': 'servers.power',
  'servers.waitFor': 'servers.read',
  'servers.startup.get': 'servers.startup',
  'servers.variables.get': 'servers.startup',
  'servers.variables.set': 'servers.startup',
  'servers.reinstall': 'servers.reinstall',
  'console.logs': 'console.read',
  'console.socket': 'console.read',
  'console.send': 'console.write',
  'files.list': 'files.read',
  'files.read': 'files.read',
  'files.write': 'files.write',
  'files.writeBytes': 'files.write',
  'files.stat': 'files.read',
  'files.search': 'files.read',
  'files.mkdir': 'files.write',
  'files.rename': 'files.write',
  'files.copy': 'files.write',
  'files.delete': 'files.write',
  'files.compress': 'files.write',
  'files.decompress': 'files.write',
  'files.pull': 'files.write',
  'players.list': 'players.read',
  'players.get': 'players.read',
  'players.lists': 'players.read',
  'players.action': 'players.manage',
  'users.list': 'users.read',
  'nodes.list': 'nodes.read',
} as const

export type PanelMethod = keyof typeof PANEL_METHODS

export type Capabilities = {
  protocol: number
  permissions: string[]
  trusted: boolean
  games: string[] | null
  match: Record<string, string> | null
  methods: PanelMethod[]
  background: boolean
}

export const WAIT_STATES = ['running', 'offline', 'starting', 'stopping', 'installed'] as const

export type WaitState = (typeof WAIT_STATES)[number]

export const LIMITS = { writeBytes: 16 * 1024 * 1024, waitFor: 300_000 } as const

export function encode(msg: HostMessage | ChildMessage) {
  return `${FRAME}${JSON.stringify(msg)}\n`
}

export function decode<T>(line: string): T | null {
  if (!line.startsWith(FRAME)) return null
  try {
    const v = JSON.parse(line.slice(FRAME.length))
    return v && typeof v === 'object' && typeof v.t === 'string' ? (v as T) : null
  } catch {
    return null
  }
}

export function lines(onLine: (line: string) => void, onOverflow: () => void) {
  let buf = ''
  const dec = new TextDecoder()
  return (chunk: Uint8Array | string) => {
    buf += typeof chunk === 'string' ? chunk : dec.decode(chunk, { stream: true })
    let i: number
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      onLine(line)
    }
    if (buf.length > MAX_LINE) {
      buf = ''
      onOverflow()
    }
  }
}

export function parseEvery(every: string): number | null {
  const m = /^(\d{1,5})\s*(s|m|h|d)$/.exec(every.trim())
  if (!m) return null
  const ms = Number(m[1]) * { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as 's' | 'm' | 'h' | 'd']
  return ms >= 60_000 && ms <= 30 * 86_400_000 ? ms : null
}
