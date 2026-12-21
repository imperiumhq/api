import type { Context } from 'hono'
import type { Permission } from '../../contract/permissions'
import type { Power, ServerCard, ServerStatus, Stats } from '../../contract/types'
import { daemonFor, type Method } from '../daemon/client'
import { sql } from './db'
import { ApiError, bad, forbidden } from './http'
import type { Access } from './servers'

export function allow(c: Context, a: Access, perm: Permission) {
  const auth = c.get('auth')
  if (auth?.via === 'api' && auth.scopes?.length && !auth.scopes.includes(perm) && !auth.scopes.includes('*')) throw forbidden('This API key cannot do that.')
  if (!a.permissions.includes(perm)) throw forbidden()
}

export const daemonOf = (a: Access) => daemonFor(a.server.node_id)

export const toPower = (state: unknown): Power => (state === 'running' || state === 'starting' || state === 'stopping' ? state : 'offline')

const camelKey = (k: string) => k.replace(/_([a-z0-9])/g, (_, ch: string) => ch.toUpperCase())

export function camel(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(camel)
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [camelKey(k), camel(x)]))
  return v
}

export async function nodeUrl(nodeId: string) {
  const [n] = await sql`select api_url from nodes where id = ${nodeId}`
  if (!n?.api_url) throw new ApiError(503, 'node_unlinked', 'This node has not finished connecting yet.')
  return String(n.api_url).replace(/\/+$/, '')
}

export const wsPermissions = (perms: string[]) => {
  const out = new Set<string>(['websocket.connect'])
  if (perms.includes('console.send')) out.add('control.console')
  if (perms.includes('power.start')) out.add('control.start')
  if (perms.includes('power.restart')) out.add('control.restart')
  if (perms.includes('power.stop') || perms.includes('power.kill')) out.add('control.stop')
  return [...out]
}

type Minted = { token: string; path: string; expires_at: number }

export async function mint(a: Access, kind: 'websocket' | 'download' | 'backup_download' | 'upload', extra: { permissions?: string[]; file?: string; backup?: string; ttl?: number } = {}) {
  const d = await daemonOf(a)
  const res = await d.call<Minted>('POST', `/api/servers/${a.server.uuid}/tokens`, { kind, user: a.user.uuid, ...extra })
  if (!res?.token) throw new ApiError(502, 'daemon_error', 'The node did not hand out a link. Try again.')
  const base = await nodeUrl(a.server.node_id)
  return { token: res.token, path: res.path ?? '', base, expiresAt: res.expires_at ? new Date(res.expires_at * 1000).toISOString() : null }
}

export async function raw(nodeId: string, method: Method, path: string, body?: string | Uint8Array, query?: Record<string, string>): Promise<string> {
  return (await daemonFor(nodeId)).raw(method, path, body, query)
}

type CardRow = {
  pk: string
  short_id: string
  uuid: string
  name: string
  game: string
  software: string
  version: string
  icon: string | null
  status: ServerStatus
  slots: number
  owner_id: string
  node_id: string
  node_name: string
  ip: string | null
  alias: string | null
  port: number | null
  folder: string | null
  tags: string[] | null
  pinned: boolean | null
  owner_name: string
  memory_mib: number
  cpu_pct: number
  disk_mib: number
}

export const address = (r: { ip: string | null; alias: string | null; port: number | null }) => {
  if (r.port === null || r.port === undefined) return ''
  const host = r.alias || r.ip || ''
  return host.includes(':') ? `[${host}]:${r.port}` : `${host}:${r.port}`
}

export async function cardRows(userId: string, opts: { all?: boolean; serverId?: string } = {}): Promise<CardRow[]> {
  const all = opts.all ?? false
  const one = opts.serverId ?? null
  return (await sql`
    select s.id::text as pk, s.short_id, s.uuid::text, s.name, s.game, s.software, s.version, s.icon, s.status, s.slots, s.owner_id::text, u.username::text as owner_name, s.memory_mib, s.cpu_pct, s.disk_mib, s.node_id::text, n.name as node_name,
      host(a.ip) as ip, a.alias, a.port, f.name as folder, p.tags, p.pinned
    from servers s
    join nodes n on n.id = s.node_id
    join users u on u.id = s.owner_id
    left join allocations a on a.id = s.allocation_id
    left join server_places p on p.server_id = s.id and p.user_id = ${userId}
    left join folders f on f.id = p.folder_id
    where (${one}::bigint is null or s.id = ${one}::bigint)
      and (${all} or s.owner_id = ${userId} or exists (select 1 from server_members m where m.server_id = s.id and m.user_id = ${userId}))
    order by coalesce(p.pinned, false) desc, lower(s.name), s.id`) as CardRow[]
}

export const LIVE_TIMEOUT_MS = 4000
const LIST_FROM = 4
const SKIP_SLOW_MS = 15_000
const slow = new Map<string, number>()

async function nodePower(nodeId: string, uuids: string[], out: Map<string, Power>) {
  if ((slow.get(nodeId) ?? 0) > Date.now()) return
  const started = Date.now()
  try {
    const d = await daemonFor(nodeId)
    if (uuids.length >= LIST_FROM) {
      const all = await d.call<{ uuid?: string; state?: string }[]>('GET', '/api/servers', undefined, undefined, LIVE_TIMEOUT_MS)
      if (Array.isArray(all)) {
        const states = new Map(all.map((s) => [String(s.uuid).toLowerCase(), s.state]))
        for (const u of uuids) out.set(u, toPower(states.get(u)))
        return
      }
    }
    await Promise.all(
      uuids.map(async (u) => {
        const s = await d.call<{ state?: string }>('GET', `/api/servers/${u}`, undefined, undefined, LIVE_TIMEOUT_MS).catch(() => null)
        out.set(u, toPower(s?.state))
      }),
    )
  } catch {
  } finally {
    if (Date.now() - started >= LIVE_TIMEOUT_MS) slow.set(nodeId, Date.now() + SKIP_SLOW_MS)
    else slow.delete(nodeId)
  }
}

export async function livePower(rows: { uuid: string; node_id: string }[]): Promise<Map<string, Power>> {
  const out = new Map<string, Power>(rows.map((r) => [r.uuid, 'offline']))
  const byNode = new Map<string, string[]>()
  for (const r of rows) {
    const list = byNode.get(r.node_id)
    if (list) list.push(r.uuid)
    else byNode.set(r.node_id, [r.uuid])
  }
  await Promise.all([...byNode].map(([node, uuids]) => nodePower(node, uuids, out)))
  return out
}

export async function liveUsage(ids: string[]): Promise<Map<string, { cpuPct: number | null; memMiB: number | null; players: number | null }>> {
  const out = new Map<string, { cpuPct: number | null; memMiB: number | null; players: number | null }>()
  if (!ids.length) return out
  const rows = await sql`
    select distinct on (server_id) server_id::text, cpu_pct, mem_mib, players from usage_samples
    where server_id = any(${ids}::bigint[]) and at > now() - interval '15 minutes' order by server_id, at desc`
  const n = (v: unknown) => (v === null || v === undefined ? null : Math.round(Number(v) * 10) / 10)
  for (const r of rows) out.set(r.server_id, { cpuPct: n(r.cpu_pct), memMiB: n(r.mem_mib), players: r.players === null || r.players === undefined ? null : Number(r.players) })
  return out
}

export const toCard = (r: CardRow, userId: string, power: Power = 'offline', usage?: { cpuPct: number | null; memMiB: number | null; players?: number | null }): ServerCard => ({
  id: r.short_id,
  name: r.name,
  game: r.game,
  software: r.software,
  version: r.version,
  icon: r.icon,
  address: address(r),
  node: r.node_name,
  status: r.status,
  power,
  players: power === 'running' ? (usage?.players ?? 0) : 0,
  slots: r.slots,
  folder: r.folder,
  tags: r.tags ?? [],
  pinned: r.pinned ?? false,
  owner: r.owner_id === userId,
  ownerName: r.owner_name,
  limits: { memoryMiB: Number(r.memory_mib), cpuPct: Number(r.cpu_pct), diskMiB: Number(r.disk_mib) },
  cpuPct: usage?.cpuPct ?? null,
  memMiB: usage?.memMiB ?? null,
})

export const toStats = (s: { state?: string; stats?: Record<string, any> } | null, players: number | null = null): Stats => {
  const st = s?.stats ?? {}
  const mib = (b: unknown) => Math.round((Number(b) || 0) / 1048576)
  return {
    power: toPower(s?.state),
    cpuPct: Number(st.cpu_absolute) || 0,
    memMiB: mib(st.memory_bytes),
    diskMiB: mib(st.disk_bytes),
    rxBytes: Number(st.network?.rx_bytes) || 0,
    txBytes: Number(st.network?.tx_bytes) || 0,
    uptimeSecs: Math.floor((Number(st.uptime_ms) || 0) / 1000),
    players,
  }
}

export type Diagnosis = { code: string; title: string; advice: string }
export type DaemonCrash = { at: number; exit_code: number | null; oom_killed: boolean; reason: string; console: string[]; restarting: boolean }

export function neededJava(text: string) {
  const req = /with java (\d+)/i.exec(text)
  if (req) return Number(req[1])
  const cls = /class file version (\d+)/i.exec(text)
  if (cls) return Math.max(8, Number(cls[1]) - 44)
  return null
}

export function exceptionOf(lines: string[]) {
  return lines.find((l) => /(exception|error)\b/i.test(l) && /[a-z]+\.[a-z]+/i.test(l))?.trim().slice(0, 500) ?? lines.find((l) => /exception|error/i.test(l))?.trim().slice(0, 500) ?? ''
}

export function diagnose(game: string, crash: Pick<DaemonCrash, 'console' | 'oom_killed' | 'reason'>): Diagnosis[] {
  const text = [crash.reason, ...(crash.console ?? [])].join('\n')
  const out: Diagnosis[] = []
  const add = (d: Diagnosis) => {
    if (!out.some((x) => x.code === d.code)) out.push(d)
  }
  if (/unable to create (new )?native thread/i.test(text)) add({ code: 'thread_limit', title: 'The server hit its thread limit', advice: 'Too many threads were started. Remove heavy plugins or ask your host to raise the process limit.' })
  if (crash.oom_killed || /java\.lang\.OutOfMemoryError(?!: unable to create)/i.test(text) || /OutOfMemoryError: (Java heap space|GC overhead)/i.test(text))
    add({ code: 'out_of_memory', title: 'The server ran out of memory', advice: 'Give the server more memory, lower the view distance, or remove plugins and mods that use a lot of memory.' })
  if (game === 'minecraft') {
    if (/UnsupportedClassVersionError|compiled by a more recent version of the Java Runtime|requires running the server with java \d+/i.test(text)) {
      const v = neededJava(text)
      add({ code: 'java_version', title: v ? `This version needs Java ${v}` : 'This version needs a newer Java', advice: v ? `Switch the server image to Java ${v} or newer in Startup.` : 'Switch the server image to a newer Java version in Startup.' })
    }
    const tick = /(Ticking (?:block )?entity|Exception ticking world|Ticking player)/i.exec(text)
    if (tick) {
      const what = /Entity Type: ([\w:.]+)/i.exec(text)?.[1]
      const where = /Entity's Exact location: ([-\d.]+), ([-\d.]+), ([-\d.]+)/i.exec(text) ?? /Block location: World: \(([-\d]+),([-\d]+),([-\d]+)\)/i.exec(text)
      const at = where ? ` at ${Math.round(Number(where[1]))}, ${Math.round(Number(where[2]))}, ${Math.round(Number(where[3]))}` : ''
      add({ code: 'ticking_entity', title: what ? `A ${what} crashed the world${at}` : `Something in the world crashed the server${at}`, advice: 'Remove the entity or block with a tool like NBTExplorer, or set remove-erroring-entities in the mod config, then start again.' })
    }
    if (/you need to agree to the eula/i.test(text)) add({ code: 'eula', title: 'The EULA has not been accepted', advice: 'Set eula=true in eula.txt, then start the server.' })
    if (/FAILED TO BIND TO PORT|Address already in use/i.test(text)) add({ code: 'port_in_use', title: 'The port is already in use', advice: 'Another program is using this port. Stop it or pick a different port.' })
  }
  return out
}

export const share = {
  fetch: (url: string, init: RequestInit): Promise<Response> => fetch(url, init),
}

function ruleList(rules: string) {
  const out: string[] = []
  const re = /regex:(\/.*\/[a-z]*)(?=\||$)/
  let rest = rules
  const m = re.exec(rest)
  if (m) {
    out.push(`regex:${m[1]}`)
    rest = rest.slice(0, m.index) + rest.slice(m.index + m[0].length)
  }
  for (const r of rest.split('|')) if (r.trim()) out.push(r.trim())
  return out
}

function toRegex(src: string) {
  const m = /^\/(.*)\/([a-z]*)$/.exec(src)
  if (!m) return null
  try {
    return new RegExp(m[1], m[2].replace(/[^imsu]/g, ''))
  } catch {
    return null
  }
}

export function checkRules(input: unknown, rules: string, label: string, field: string): string {
  const list = ruleList(rules)
  const has = (n: string) => list.includes(n)
  if (input !== undefined && input !== null && typeof input !== 'string' && typeof input !== 'number' && typeof input !== 'boolean') throw bad(`${label} must be text.`, field)
  const value = input === undefined || input === null ? '' : String(input)
  if (value === '') {
    if (has('required')) throw bad(`${label} is required.`, field)
    return value
  }
  const numeric = has('integer') || has('numeric')
  if (has('integer') && !/^-?\d+$/.test(value)) throw bad(`${label} must be a whole number.`, field)
  if (has('numeric') && !Number.isFinite(Number(value))) throw bad(`${label} must be a number.`, field)
  if (has('boolean') && !['true', 'false', '0', '1'].includes(value)) throw bad(`${label} must be true or false.`, field)
  for (const r of list) {
    const [name, ...restParts] = r.split(':')
    const arg = restParts.join(':')
    if (name === 'in' && !arg.split(',').includes(value)) throw bad(`${label} must be one of ${arg.split(',').join(', ')}.`, field)
    if (name === 'min' || name === 'max') {
      const n = Number(arg)
      if (!Number.isFinite(n)) continue
      const size = numeric ? Number(value) : value.length
      if (name === 'min' && size < n) throw bad(numeric ? `${label} must be at least ${n}.` : `${label} must be at least ${n} characters.`, field)
      if (name === 'max' && size > n) throw bad(numeric ? `${label} must be at most ${n}.` : `${label} must be at most ${n} characters.`, field)
    }
    if (name === 'regex') {
      const re = toRegex(arg)
      if (re && !re.test(value)) throw bad(`${label} is not in the right format.`, field)
    }
  }
  return value
}
