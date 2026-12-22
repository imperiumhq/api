import { daemonFor, type Daemon } from '../daemon/client'
import { calm, changeKey } from '../daemon/secure'
import { finishInstall, type InstallTarget } from '../routes/daemon'
import { crashInput, saveCrashes } from './crashes'
import { sql, type Sql } from './db'
import { ApiError } from './http'
import { featuresOf } from './node-features'
import { askGame, nothing, plansFor } from './players-query'
import { clearNodeRemovals } from './removal'
import { deliverSchedules, readRuns } from './schedules'
import { deliverSpecs, queueSpecs } from './spec'
import { tellAdmins } from './tell'
import { saveSamples, traffic, type Sample } from './usage'
import { hook } from './webhooks'

type Stats = { cpu_absolute?: unknown; memory_bytes?: unknown; disk_bytes?: unknown; uptime_ms?: unknown; network?: { rx_bytes?: unknown; tx_bytes?: unknown } }
export type NodeServer = { uuid?: string; state?: string; install_error?: string | null; stats?: Stats; install?: string | null }
type System = { version?: unknown; features?: unknown; container_runtime?: unknown; allowed_mounts?: unknown; host?: unknown; sftp?: unknown; key_from?: unknown }

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null)
const short = (v: unknown, max = 200) => (typeof v === 'string' && v ? v.slice(0, max) : null)

export function hostFacts(v: unknown) {
  if (!isObj(v)) return null
  const amount = (x: unknown) => (isObj(x) && num(x.total_mb) !== null ? { totalMiB: Math.round(num(x.total_mb)!), usedMiB: Math.round(num(x.used_mb) ?? 0) } : null)
  return {
    hostname: short(v.hostname),
    os: short(v.os),
    kernel: short(v.kernel),
    arch: short(v.arch, 32),
    cpu: isObj(v.cpu) ? { model: short(v.cpu.model), threads: num(v.cpu.threads), usedPct: num(v.cpu.used_pct) } : null,
    load: Array.isArray(v.load) ? v.load.slice(0, 3).map(num).filter((x): x is number => x !== null) : [],
    memory: amount(v.memory),
    swap: amount(v.swap),
    disk: amount(v.disk),
    uptimeSecs: num(v.uptime_secs),
    runtime: isObj(v.runtime) ? { name: short(v.runtime.name, 64), version: short(v.runtime.version, 64) } : null,
  }
}

function sftpFacts(v: unknown) {
  if (!isObj(v)) return null
  const port = num(v.port)
  return { enabled: v.enabled !== false, port: port && Number.isInteger(port) && port < 65536 ? port : null, fingerprint: short(v.fingerprint, 128), ...(typeof v.passwords === 'string' && ['safe', 'allowed', 'refused'].includes(v.passwords) ? { passwords: v.passwords } : {}) }
}

const minute = (now: Date) => new Date(Math.floor(now.getTime() / 60_000) * 60_000).toISOString()

async function saveNodeSample(db: Sql, id: string, host: ReturnType<typeof hostFacts>, running: number, now: Date) {
  if (!host) return
  await db`insert into node_samples (node_id, at, cpu_pct, load1, mem_used_mib, mem_total_mib, disk_used_mib, disk_total_mib, running)
    values (${id}, ${minute(now)}, ${host.cpu?.usedPct ?? null}, ${host.load[0] ?? null}, ${host.memory?.usedMiB ?? null}, ${host.memory?.totalMiB ?? null}, ${host.disk?.usedMiB ?? null}, ${host.disk?.totalMiB ?? null}, ${running})
    on conflict do nothing`
}

const LOST_MINS = 10

export function installEnd(s: NodeServer | undefined, tells: boolean, ageMins: number): { ok: boolean; error: string | null } | null {
  if (!s) return ageMins >= LOST_MINS ? { ok: false, error: 'The node does not know this server.' } : null
  if (tells) {
    if (s.install === 'done') return { ok: true, error: null }
    if (s.install === 'failed') return { ok: false, error: s.install_error || null }
    if (s.install === 'interrupted') return { ok: false, error: s.install_error || 'The install was cut off when the node restarted.' }
    return s.install !== 'running' && ageMins >= LOST_MINS ? { ok: false, error: 'The node has no record of this install. Start it again.' } : null
  }
  if (!s.state || s.state === 'installing') return null
  return { ok: !s.install_error, error: s.install_error ?? null }
}

const WIDTH = 8

async function sampleServers(db: Sql, d: Daemon, nodeId: string, states: Map<string, NodeServer>, now: Date) {
  const rows = (await db`select id::text, uuid::text from servers where node_id = ${nodeId} and status is null order by servers.id`) as { id: string; uuid: string }[]
  const plans = await plansFor({ node: nodeId }, db)
  const samples: Sample[] = []
  const slots = new Map<string, number>()
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(WIDTH, rows.length) }, async () => {
      while (next < rows.length) {
        const r = rows[next++]!
        const s = states.get(r.uuid)
        if (!s || s.state !== 'running' || !s.stats) continue
        const mib = (v: unknown) => (num(v) === null ? null : Math.round(num(v)! / 1048576))
        const net = traffic(r.id, { at: now.getTime(), rx: num(s.stats.network?.rx_bytes) ?? 0, tx: num(s.stats.network?.tx_bytes) ?? 0, up: num(s.stats.uptime_ms) ?? 0 })
        const game = plans.has(r.id) ? await askGame(d, r.uuid, plans.get(r.id)) : nothing
        samples.push({ server_id: r.id, at: minute(now), cpu_pct: num(s.stats.cpu_absolute), cpu_peak: null, mem_mib: mib(s.stats.memory_bytes), disk_mib: mib(s.stats.disk_bytes), rx_bytes: net.rx, tx_bytes: net.tx, players: game.players })
        if (game.slots) slots.set(r.id, game.slots)
      }
    }),
  )
  await saveSamples(samples, slots, db)
}

const crashedBefore = new Map<string, Set<string>>()

async function readCrashes(db: Sql, d: Daemon, nodeId: string, states: Map<string, NodeServer>, now: Date) {
  const crashed = new Set([...states].filter(([, s]) => s.state === 'crashed').map(([uuid]) => uuid))
  const before = crashedBefore.get(nodeId)
  crashedBefore.set(nodeId, crashed)
  if (!before) return
  const fresh = [...crashed].filter((u) => !before.has(u))
  if (!fresh.length) return
  const rows = (await db`select id::text, uuid::text, owner_id::text, name, short_id, game from servers where node_id = ${nodeId} and uuid = any(${fresh}::uuid[])`) as { id: string; uuid: string; owner_id: string; name: string; short_id: string; game: string }[]
  for (const r of rows) {
    const list = await d.call<Record<string, unknown>[]>('GET', `/api/servers/${r.uuid}/crashes`, undefined, undefined, 10_000).catch(() => null)
    const recent = Array.isArray(list) ? list.map(crashInput).filter((x) => now.getTime() - x.at.getTime() < 10 * 60_000) : []
    await saveCrashes(recent.map((report) => ({ uuid: r.uuid, server: r, report })))
  }
}

async function stopSuspended(db: Sql, d: Daemon, nodeId: string, states: Map<string, NodeServer>) {
  const rows = (await db`select uuid::text from servers where node_id = ${nodeId} and status = 'suspended'`) as { uuid: string }[]
  for (const r of rows) if (['running', 'starting'].includes(states.get(r.uuid)?.state ?? '')) await d.call('POST', `/api/servers/${r.uuid}/power`, { action: 'kill' }).catch(() => {})
}

export const OFFLINE_ALERT_MINS = 5

async function wentAway(db: Sql, id: string) {
  await db.begin(async (tx) => {
    const [n] = await tx`update nodes set offline_since = coalesce(offline_since, now()) where id = ${id} returning name, maintenance, last_seen_at is not null as seen, offline_told_at, offline_since < now() - make_interval(mins => ${OFFLINE_ALERT_MINS}) as due, (select count(*)::int from servers where node_id = nodes.id) as servers`
    if (!n || !n.due || n.offline_told_at || n.maintenance || !n.seen) return
    await tx`update nodes set offline_told_at = now() where id = ${id}`
    hook('node.offline', { node: id, name: n.name, servers: n.servers, at: new Date().toISOString() })
    await tellAdmins(`${n.name} is offline`, `The panel has not reached it for ${OFFLINE_ALERT_MINS} minutes.${n.servers ? ` ${n.servers} server${n.servers === 1 ? ' is' : 's are'} on it.` : ''}`, tx as unknown as Sql)
  })
}

async function cameBack(db: Sql, id: string) {
  await db.begin(async (tx) => {
    const [n] = await tx`select name, offline_told_at from nodes where id = ${id} and offline_since is not null for update`
    if (!n) return
    await tx`update nodes set offline_since = null, offline_told_at = null where id = ${id}`
    if (n.offline_told_at) hook('node.online', { node: id, name: n.name, at: new Date().toISOString() })
    if (n.offline_told_at) await tellAdmins(`${n.name} is back`, 'The panel reaches it again. Changes that were waiting are being sent now.', tx as unknown as Sql)
  })
}

export const foldersOf = (v: unknown) => (Array.isArray(v) ? v.filter((p): p is string => typeof p === 'string' && p.startsWith('/') && p.length <= 4096).slice(0, 100) : null)

export async function syncNode(db: Sql, id: string, now = new Date()): Promise<number | null> {
  let list: NodeServer[]
  let sys: System
  let d: Daemon
  try {
    d = await daemonFor(id)
    sys = (await d.call<System>('GET', '/api/system')) ?? {}
    list = await d.call<NodeServer[]>('GET', '/api/servers')
  } catch {
    await wentAway(db, id)
    return null
  }
  const features = Array.isArray(sys.features) ? sys.features.filter((f): f is string => typeof f === 'string').slice(0, 100) : []
  const version = short(sys.version, 64)
  const host = hostFacts(sys.host)
  const sftp = sftpFacts(sys.sftp)
  const allowedMounts = foldersOf(sys.allowed_mounts)
  const facts = { selfUpdate: features.includes('self-update'), features, ...(typeof sys.container_runtime === 'boolean' ? { containerRuntime: sys.container_runtime } : {}), ...(host ? { host } : {}), ...(sftp ? { sftp } : {}), ...(allowedMounts ? { allowedMounts } : {}) }
  const [was] = await db`select facts from nodes where id = ${id}`
  await db`update nodes set last_seen_at = now(), daemon_version = coalesce(${version}, daemon_version), facts = facts || ${facts} where id = ${id}`
  await calm(id)
  await db`update nodes set key_fixed = ${sys.key_from === 'environment'}, key_changed_at = case when ${sys.key_from === 'environment'} then null else key_changed_at end where id = ${id} and ${sys.key_from !== undefined} and tls_cert is not null and key_fixed is distinct from ${sys.key_from === 'environment'}`
  await cameBack(db, id)
  const learned = features.filter((f) => ['limits', 'mounts', 'suspend'].includes(f) && !(featuresOf(was?.facts) ?? []).includes(f))
  if (learned.length) await queueSpecs({ node: id }, db)
  if (!Array.isArray(list)) return 0

  const states = new Map(list.filter((s) => s?.uuid).map((s) => [String(s.uuid).toLowerCase(), s]))
  await saveNodeSample(db, id, host, list.filter((s) => s?.state === 'running').length, now)
  const waiting = (await db`select id::text, uuid::text, name, owner_id::text, status, installed_at, (extract(epoch from now() - updated_at) / 60)::int as age from servers
    where node_id = ${id} and (status = 'installing' or (status = 'suspended' and suspended_from = 'installing'))
    and not exists (select 1 from server_work w where w.server_id = servers.id and w.finished_at is null and w.changed_at > now() - interval '1 minute')`) as (InstallTarget & { age: number })[]
  let installed = 0
  for (const s of waiting) {
    const end = installEnd(states.get(s.uuid), features.includes('server-status'), s.age)
    if (!end) continue
    await finishInstall(id, s, end.ok, end.error)
    installed++
  }
  if (!features.includes('suspend')) await stopSuspended(db, d, id, states)
  const steps: (() => Promise<unknown>)[] = [() => clearNodeRemovals(id, db), () => deliverSpecs(id, db), () => deliverSchedules(id, db)]
  if (!features.includes('reports')) {
    steps.push(() => readCrashes(db, d, id, states, now), () => sampleServers(db, d, id, states, now))
    if (Math.floor(now.getTime() / 60_000) % 5 === 0) steps.push(() => readRuns(id, db))
  }
  if (features.includes('tls')) steps.push(() => changeKey(id))
  for (const step of steps) {
    try {
      await step()
    } catch (e) {
      if (!(e instanceof ApiError)) console.error(`node ${id}: ${e instanceof Error ? e.message : e}`)
    }
  }
  return installed
}

export async function pruneNodeData(db: Sql = sql) {
  const samples = await db`delete from node_samples where at < now() - interval '14 days' returning 1`
  const batches = await db`delete from node_batches where at < now() - interval '3 days' returning 1`
  const runs = await db`delete from schedule_runs where started_at < now() - interval '30 days' returning 1`
  return { samples: samples.length, batches: batches.length, runs: runs.length }
}
