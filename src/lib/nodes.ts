import { isIP } from 'node:net'
import { hash, seal, token } from './crypto'
import { sql, type Sql } from './db'
import { bad } from './http'
import { TOKEN_PREFIX } from './node-sign'

export const ONLINE = '2 minutes'

export const unreserved = sql`not exists (select 1 from server_transfers held where held.allocation_id = allocations.id and held.finished_at is null)`

export const dropTokens = (nodeId: string, db: Sql = sql) => db`update node_enrol_tokens set used_at = now(), token_enc = null where node_id = ${nodeId} and used_at is null`

export async function newEnrolToken(nodeId: string | null, actorId: string, db: Sql = sql) {
  if (nodeId) await dropTokens(nodeId, db)
  const t = TOKEN_PREFIX + token()
  const [row] = await db`insert into node_enrol_tokens (token_hash, token_enc, node_id, created_by, expires_at) values (${hash(t)}, ${await seal(t)}, ${nodeId}, ${actorId}, now() + interval '1 hour') returning expires_at`
  return { token: t, expiresAt: row.expires_at as Date }
}

export type Usage = { node_id: string; memory_used: number; disk_used: number; servers: number }

export async function usage(db: Sql = sql, nodeId: string | null = null) {
  const rows = await db`select node_id::text, coalesce(sum(memory_mib), 0)::bigint as memory_used, coalesce(sum(disk_mib), 0)::bigint as disk_used, count(*)::int as servers from servers where (${nodeId}::bigint is null or node_id = ${nodeId}::bigint) group by node_id`
  return new Map<string, { memory: number; disk: number; servers: number }>(rows.map((r: any) => [r.node_id, { memory: Number(r.memory_used), disk: Number(r.disk_used), servers: r.servers }]))
}

export const allowance = (total: number, over: number) => (over === -1 ? Infinity : Math.floor(total * (1 + over / 100)))

export async function fits(nodeId: string, memory: number, disk: number, db: Sql = sql) {
  const [n] = await db`
    select n.memory_mib, n.memory_over, n.disk_mib, n.disk_over,
      (select coalesce(sum(memory_mib), 0) from servers where node_id = n.id)::bigint as mem_used,
      (select coalesce(sum(disk_mib), 0) from servers where node_id = n.id)::bigint as disk_used
    from nodes n where n.id = ${nodeId}`
  if (!n) return { memory: false, disk: false }
  return {
    memory: Number(n.mem_used) + memory <= allowance(Number(n.memory_mib), n.memory_over),
    disk: Number(n.disk_used) + disk <= allowance(Number(n.disk_mib), n.disk_over),
  }
}

export function parsePorts(input: unknown, field = 'ports') {
  const raw = Array.isArray(input) ? input.join(',') : typeof input === 'number' ? String(input) : input
  if (typeof raw !== 'string' || !raw.trim()) throw bad('Add ports, like 25565-25600,27015.', field)
  const out = new Set<number>()
  for (const part of raw.split(',').map((p) => p.trim()).filter(Boolean)) {
    const m = /^(\d{1,5})(?:\s*-\s*(\d{1,5}))?$/.exec(part)
    if (!m) throw bad(`${part} is not a port or a range like 25565-25600.`, field)
    const from = Number(m[1])
    const to = m[2] ? Number(m[2]) : from
    if (from < 1024 || to > 65535 || from > to) throw bad(`${part} must be between 1024 and 65535, low to high.`, field)
    for (let p = from; p <= to; p++) {
      out.add(p)
      if (out.size > 2000) throw bad('Add at most 2000 ports at a time.', field)
    }
  }
  return [...out].sort((a, b) => a - b)
}

export function ip(v: unknown, field = 'ip') {
  if (typeof v !== 'string' || !isIP(v.trim())) throw bad(`${field} must be an IPv4 or IPv6 address.`, field)
  return v.trim()
}

export type ExtraPort = { variable: string | null; port: number; note: string }

export const extraPorts = async (db: Sql, serverId: string) =>
  (await db`select e.variable, a.port, a.note from allocations a join servers s on s.id = a.server_id left join extra_ports e on e.allocation_id = a.id and e.server_id = s.id
    where a.server_id = ${serverId} and a.id is distinct from s.allocation_id order by e.variable is null, a.port, a.id`) as ExtraPort[]

export async function portsAfter(serverId: string, nodeId: string, main: string | null, db: Sql = sql) {
  const extras = await extraPorts(db, serverId)
  const free = (await db`select port from allocations where node_id = ${nodeId} and server_id is null and id is distinct from ${main}::bigint and port = any(${sql.array(extras.map((e) => e.port), 'INT4')})`) as { port: number }[]
  const left = free.map((f) => Number(f.port))
  const kept: { port: number; variable: string | null }[] = []
  const lost: typeof kept = []
  for (const e of extras) {
    const at = left.indexOf(Number(e.port))
    if (at >= 0) left.splice(at, 1)
    ;(at >= 0 ? kept : lost).push({ port: Number(e.port), variable: e.variable })
  }
  return { kept, lost }
}
