import type { LivePower } from '../../contract/types'
import { daemonFor } from '../daemon/client'
import { sql } from './db'

export type LiveServer = { power: LivePower; cpuPct: number; memMiB: number; diskMiB: number }
export type Snapshot = { at: number; ok: boolean; servers: Map<string, LiveServer> }

type Raw = { uuid?: unknown; state?: unknown; stats?: Record<string, unknown> | null }

const FRESH_MS = 5_000
const DOWN_MS = 15_000
const KEEP_MS = 60_000
const TIMEOUT_MS = 4_000
const WIDTH = 16

const known: readonly string[] = ['running', 'starting', 'stopping', 'offline', 'crashed']

export const powerOf = (state: unknown): LivePower => (typeof state === 'string' && known.includes(state) ? (state as LivePower) : state === 'installing' ? 'offline' : 'unknown')

export function readServers(list: unknown): Map<string, LiveServer> {
  const out = new Map<string, LiveServer>()
  if (!Array.isArray(list)) return out
  for (const s of list as Raw[]) {
    if (typeof s?.uuid !== 'string') continue
    const power = powerOf(s.state)
    const mib = (v: unknown) => Math.max(0, Math.round((Number(v) || 0) / 1048576))
    out.set(s.uuid.toLowerCase(), { power, cpuPct: Math.max(0, Math.round((Number(s.stats?.cpu_absolute) || 0) * 10) / 10), memMiB: mib(s.stats?.memory_bytes), diskMiB: mib(s.stats?.disk_bytes) })
  }
  return out
}

const cache = new Map<string, Snapshot>()
const going = new Map<string, Promise<Snapshot>>()
const queue: (() => void)[] = []
let busy = 0

export function forgetLive(node?: string) {
  if (node === undefined) cache.clear()
  else cache.delete(node)
}

export function noteStates(node: string, list: { uuid: string; state: string }[]) {
  const snap = cache.get(node)
  if (!snap?.ok) return
  for (const s of list) {
    const power = powerOf(s.state)
    const had = snap.servers.get(s.uuid.toLowerCase())
    if (power === 'unknown') continue
    snap.servers.set(s.uuid.toLowerCase(), had && (power === 'running' || power === 'starting' || power === 'stopping') ? { ...had, power } : { power, cpuPct: 0, memMiB: 0, diskMiB: had?.diskMiB ?? 0 })
  }
}

async function slot<T>(work: () => Promise<T>): Promise<T> {
  if (busy >= WIDTH) await new Promise<void>((go) => queue.push(go))
  else busy++
  try {
    return await work()
  } finally {
    const next = queue.shift()
    if (next) next()
    else busy--
  }
}

function ask(node: string): Promise<Snapshot> {
  const now = going.get(node)
  if (now) return now
  const work = slot(async () => {
    let snap: Snapshot
    try {
      const list = await (await daemonFor(node)).call<unknown>('GET', '/api/servers', undefined, undefined, TIMEOUT_MS)
      snap = { at: Date.now(), ok: Array.isArray(list), servers: readServers(list) }
    } catch {
      snap = { at: Date.now(), ok: false, servers: new Map() }
    }
    cache.set(node, snap)
    return snap
  }).finally(() => going.delete(node))
  going.set(node, work)
  return work
}

export async function snapshots(nodes: readonly string[], waitMs = 2_000): Promise<Map<string, Snapshot>> {
  const out = new Map<string, Snapshot>()
  const late: Promise<unknown>[] = []
  for (const node of new Set(nodes)) {
    const had = cache.get(node)
    const age = had ? Date.now() - had.at : Infinity
    if (had && age < KEEP_MS) out.set(node, had)
    if (age < (had?.ok ? FRESH_MS : DOWN_MS)) continue
    const fresh = ask(node)
    if (!had || age >= KEEP_MS) late.push(fresh.then((s) => out.set(node, s)))
  }
  if (late.length) {
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([Promise.all(late), new Promise((done) => (timer = setTimeout(done, waitMs)))])
    clearTimeout(timer)
  }
  return new Map(out)
}

export function liveOf(snaps: Map<string, Snapshot>, node: string, uuid: string): LiveServer {
  const s = snaps.get(node)
  return (s?.ok && s.servers.get(uuid.toLowerCase())) || { power: 'unknown', cpuPct: 0, memMiB: 0, diskMiB: 0 }
}

export async function lastPlayers(ids: readonly string[] | null = null) {
  const rows = await sql`
    select s.id::text, u.players from servers s
    cross join lateral (select players from usage_samples where server_id = s.id and at > now() - interval '5 minutes' order by at desc limit 1) u
    where u.players is not null and (${ids === null} or s.id = any(${sql.array([...(ids ?? [])], 'INT8')}))`
  return new Map<string, number>(rows.map((r: { id: string; players: number }) => [r.id, Number(r.players)]))
}
