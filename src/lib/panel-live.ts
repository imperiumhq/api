import type { LiveCounts, LiveRow, ServerStatus } from '../../contract/types'
import type { AdminPermission } from '../../contract/permissions'
import { problemsIn, type Facts } from './attention'
import { sql } from './db'
import { lastPlayers, liveOf, snapshots, type Snapshot } from './live'
import { ONLINE } from './nodes'
import { mailReady } from './settings'
import { withdrawnNow } from './updates'

export type Known = { pk: string; id: string; uuid: string; name: string; node: string; status: ServerStatus; waiting: boolean }

const allServers = async () => (await sql`select id::text as pk, short_id as id, uuid::text, name, node_id::text as node, status, spec_dirty_at is not null as waiting from servers order by id desc`) as Known[]

export async function everyServer() {
  const [rows, players] = await Promise.all([allServers(), lastPlayers()])
  const snaps = await snapshots(rows.map((r) => r.node))
  return { rows, players, snaps }
}

export type Every = Awaited<ReturnType<typeof everyServer>>

export function liveRow(r: Known, snaps: Map<string, Snapshot>, players: Map<string, number>): LiveRow {
  const l = liveOf(snaps, r.node, r.uuid)
  return { id: r.id, status: r.status, power: l.power, players: l.power === 'running' ? (players.get(r.pk) ?? null) : l.power === 'unknown' ? null : 0, cpuPct: l.cpuPct, memMiB: l.memMiB, diskMiB: l.diskMiB, waiting: r.waiting }
}

export const silentNodes = (e: Every) => [...new Set(e.rows.map((r) => r.node))].filter((n) => !e.snaps.get(n)?.ok)

export const worthSaying = (r: LiveRow, silent: boolean) => r.status !== null || r.waiting || !(r.power === 'offline' || (silent && r.power === 'unknown'))

export function tally(rows: LiveRow[]) {
  const counts: LiveCounts = { running: 0, starting: 0, stopping: 0, offline: 0, crashed: 0, unknown: 0 }
  let players = 0
  for (const r of rows) {
    if (r.status === null) counts[r.power]++
    players += r.players ?? 0
  }
  return { counts, players }
}

export async function problems(e: Every, may: (perm: AdminPermission | 'admin') => boolean) {
  const [nodes, crashes, storages, mail, withdrawn] = await Promise.all([
    sql`
      select n.id::text, n.name, n.last_seen_at, n.maintenance, n.token_enc is not null as linked, coalesce(n.last_seen_at > now() - ${ONLINE}::interval, false) as online,
        (select count(*) from allocations a where a.node_id = n.id)::int as ports,
        (select count(*) from allocations a where a.node_id = n.id and a.server_id is null)::int as free,
        (select count(*) from servers s where s.node_id = n.id)::int as servers
      from nodes n order by n.name`,
    sql`select server_id::text, count(*)::int as n, max(created_at) as at from crash_reports where created_at > now() - interval '1 day' group by server_id`,
    sql`select id::text, name, failing_since, failing_error from backup_destinations where failing_since is not null order by name`,
    mailReady(),
    withdrawnNow(),
  ])
  const crashed = new Map<string, { n: number; at: Date }>(crashes.map((c: { server_id: string; n: number; at: Date }) => [c.server_id, c]))
  const facts: Facts = {
    nodes: nodes.map((n: any) => ({ id: n.id, name: n.name, state: n.maintenance ? 'maintenance' : !n.linked ? 'unlinked' : n.online ? 'online' : 'offline', servers: n.servers, seenAt: n.last_seen_at ? new Date(n.last_seen_at).toISOString() : null, ports: n.ports, freePorts: n.free })),
    servers: e.rows.map((r) => {
      const c = crashed.get(r.pk)
      return { id: r.id, name: r.name, status: r.status, crashedNow: liveOf(e.snaps, r.node, r.uuid).power === 'crashed', crashes: c?.n ?? 0, crashedAt: c ? new Date(c.at).toISOString() : null }
    }),
    storages: storages.map((d: any) => ({ id: d.id, name: d.name, since: new Date(d.failing_since).toISOString(), error: d.failing_error ?? '' })),
    mailReady: mail,
    withdrawn,
  }
  return problemsIn(facts, may)
}
