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

export type JobSpec = { id: string; every?: string; cron?: string; timezone?: string }

export type ProviderPlayer = { name: string; id?: string; ping?: number; time?: number; x?: number; y?: number; z?: number; world?: string; identifiers?: Record<string, string> }

export type ProviderTarget = { name: string; gameId: string; identifiers: Record<string, string> }

export type PlayerActionInput = { action: string; player: ProviderTarget; reason?: string; text?: string; duration?: number }

export type PlayersHello = { actions: string[] }

export type ScheduleRun = { server: string; key: string; payload: unknown; createdBy: { id: string; username: string } | null; at: string }

export type ScheduleInput = { cron: string; timezone?: string; payload?: unknown; permission?: string; enabled?: boolean }

export type PluginSchedule = { server: string; key: string; cron: string; timezone: string; payload: unknown; permission: string | null; createdBy: { id: string; username: string } | null; enabled: boolean; nextRun: string; lastRun: string | null; lastStatus: 'ok' | 'skipped' | 'failed' | null; lastError: string | null }

export type Hello = { t: 'hello'; protocol: number; migrations: string[]; jobs: JobSpec[]; events: string[]; routes: boolean; players?: PlayersHello | null; schedules?: boolean }

export type HostCall =
  | { t: 'call'; id: number; kind: 'route'; ctx: string; req: RouteRequest }
  | { t: 'call'; id: number; kind: 'job'; ctx: string; job: string }
  | { t: 'call'; id: number; kind: 'event'; ctx: string; event: string; payload: unknown }
  | { t: 'call'; id: number; kind: 'schedule'; ctx: string; run: ScheduleRun }
  | { t: 'call'; id: number; kind: 'players'; ctx: string; op: 'list'; server: string; user: PluginUser | null }
  | { t: 'call'; id: number; kind: 'players'; ctx: string; op: 'action'; server: string; input: PlayerActionInput; user: PluginUser | null }

export type Reply = { t: 'reply'; id: number; ok: true; value: unknown } | { t: 'reply'; id: number; ok: false; error: RpcError }

export type HostMessage = HostCall | Reply | { t: 'stop' }

export type ChildCall = { t: 'call'; id: number; method: ChildMethod; params: Record<string, unknown>; ctx?: string }

export type ChildMessage = Hello | ChildCall | Reply | { t: 'log'; level: LogLevel; message: string } | { t: 'fatal'; message: string }

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export const CHILD_METHODS = ['db.query', 'kv.get', 'kv.set', 'kv.delete', 'kv.list', 'settings.get', 'panel', 'fetch', 'server.kv.get', 'server.kv.set', 'server.kv.delete', 'server.kv.list', 'server.settings.get', 'server.game', 'capabilities', 'schedules.set', 'schedules.get', 'schedules.list', 'schedules.delete'] as const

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
  'game.query': 'servers.read',
  'game.rcon': 'game.rcon',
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

export const LIMITS = { writeBytes: 16 * 1024 * 1024, waitFor: 300_000, schedulesPerServer: 20 } as const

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

export function looksLikeCron(cron: unknown) {
  if (typeof cron !== 'string' || !cron.trim() || cron.length > 100) return false
  const t = cron.trim()
  return /^@(hourly|daily|midnight|weekly|monthly|yearly|annually)$/i.test(t) || /^[\w*,/-]+(\s+[\w*,/-]+){4}$/.test(t)
}

export function jobProblem(j: { every?: unknown; cron?: unknown; timezone?: unknown }) {
  const hasEvery = j.every !== undefined
  const hasCron = j.cron !== undefined
  if (hasEvery === hasCron) return 'needs either every like 15m, 6h or 1d (at least 1m), or cron like "0 4 * * *", not both'
  if (hasEvery && (typeof j.every !== 'string' || !parseEvery(j.every))) return 'needs every like 15m, 6h or 1d (at least 1m)'
  if (hasCron && !looksLikeCron(j.cron)) return 'needs cron with 5 parts: minute, hour, day of month, month and day of week'
  if (j.timezone !== undefined && (!hasCron || typeof j.timezone !== 'string' || !j.timezone || j.timezone.length > 64)) return 'can only set timezone, an IANA name like Europe/Berlin, together with cron'
  return null
}

export function parseEvery(every: string): number | null {
  const m = /^(\d{1,5})\s*(s|m|h|d)$/.exec(every.trim())
  if (!m) return null
  const ms = Number(m[1]) * { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as 's' | 'm' | 'h' | 'd']
  return ms >= 60_000 && ms <= 30 * 86_400_000 ? ms : null
}
