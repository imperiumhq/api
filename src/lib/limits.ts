import type { LimitKey, PersonLimits, PersonUsage } from '../../contract/types'
import { sql, type Sql } from './db'
import { ApiError, bad, int, notFound } from './http'
import { adminGrant } from './roles'
import { setting } from './settings'

export const limitKeys = ['servers', 'memoryMiB', 'diskMiB', 'cpuPct', 'databases', 'backups', 'ports'] as const satisfies readonly LimitKey[]
export const NO_LIMIT = -1
const OPEN_SLOTS = 100

const most: Record<LimitKey, number> = { servers: 10_000, memoryMiB: 1_000_000_000, diskMiB: 2_000_000_000, cpuPct: 10_000_000, databases: 10_000, backups: 10_000, ports: 10_000 }
const field: Record<LimitKey, string> = { servers: 'servers', memoryMiB: 'memory', diskMiB: 'disk', cpuPct: 'cpu', databases: 'databases', backups: 'backups', ports: 'ports' }

const size = (mib: number) => (mib >= 1024 ? `${Math.round((mib / 1024) * 10) / 10} GB` : `${mib} MB`)
const amount = (k: LimitKey, n: number) => (k === 'memoryMiB' ? `${size(n)} of memory` : k === 'diskMiB' ? `${size(n)} of disk` : k === 'cpuPct' ? `${n}% CPU` : k === 'ports' ? `${n} extra port${n === 1 ? '' : 's'}` : `${n} ${n === 1 ? k.slice(0, -1) : k}`)

export function firstOver(limits: PersonLimits, used: PersonUsage, add: Partial<PersonUsage>): { key: LimitKey; message: string } | null {
  for (const key of limitKeys) {
    const more = add[key] ?? 0
    const cap = limits[key]
    if (more <= 0 || cap < 0 || used[key] + more <= cap) continue
    const left = Math.max(0, cap - used[key])
    if (cap === 0) return { key, message: `You can not make any ${key === 'ports' ? 'extra ports' : key === 'memoryMiB' || key === 'diskMiB' || key === 'cpuPct' ? 'servers' : key} yourself. Ask an admin.` }
    const what = key === 'servers' ? `You can make ${amount(key, cap)} yourself` : `You can have ${amount(key, cap)} across the servers you made`
    return { key, message: `${what}, and ${left ? `${amount(key, left)} ${key === 'memoryMiB' || key === 'diskMiB' || key === 'cpuPct' || left === 1 ? 'is' : 'are'} left` : 'all of it is in use'}.` }
  }
  return null
}

const columns: Record<LimitKey, string> = { servers: 'servers', memoryMiB: 'memory_mib', diskMiB: 'disk_mib', cpuPct: 'cpu_pct', databases: 'databases', backups: 'backups', ports: 'ports' }

export type OwnLimits = Record<LimitKey, number | null>

export async function ownLimits(userId: string, db: Sql = sql): Promise<OwnLimits> {
  const [r] = await db`select servers, memory_mib, disk_mib, cpu_pct, databases, backups, ports from user_limits where user_id = ${userId}`
  return Object.fromEntries(limitKeys.map((k) => [k, r?.[columns[k]] ?? null])) as OwnLimits
}

export const merged = (base: PersonLimits, own: OwnLimits) => Object.fromEntries(limitKeys.map((k) => [k, own[k] ?? base[k]])) as PersonLimits

export const defaultLimits = (db: Sql = sql) => setting<PersonLimits>('limits', db)

export const limitsFor = async (userId: string, db: Sql = sql) => merged(await defaultLimits(db), await ownLimits(userId, db))

export async function usedBy(userId: string, db: Sql = sql): Promise<PersonUsage> {
  const [r] = await db`
    with mine as (select id, allocation_id, memory_mib, disk_mib, cpu_pct from servers where owner_id = ${userId} and self_made)
    select (select count(*)::int from mine) as servers, (select coalesce(sum(memory_mib), 0)::bigint from mine) as memory, (select coalesce(sum(disk_mib), 0)::bigint from mine) as disk, (select coalesce(sum(cpu_pct), 0)::bigint from mine) as cpu,
      (select count(*)::int from server_databases d join mine m on m.id = d.server_id) as databases,
      (select count(*)::int from backups b join mine m on m.id = b.server_id where b.ok is distinct from false and (b.source = 'manual' or b.locked)) as backups,
      (select count(*)::int from allocations a join mine m on m.id = a.server_id where a.id is distinct from m.allocation_id) as ports`
  return { servers: Number(r.servers), memoryMiB: Number(r.memory), diskMiB: Number(r.disk), cpuPct: Number(r.cpu), databases: Number(r.databases), backups: Number(r.backups), ports: Number(r.ports) }
}

export async function isStaff(userId: string, db: Sql = sql) {
  const [u] = await db`select admin, admin_role_id::text as role from users where id = ${userId}`
  if (!u) throw notFound('User')
  return u.admin || (!!u.role && (await adminGrant(u.role, 'admin.servers.create')))
}

export async function mayCreate(userId: string, db: Sql = sql) {
  return (await isStaff(userId, db)) || (await setting<string>('creation', db)) === 'anyone'
}

export async function holdPerson(db: Sql, userId: string, add: Partial<PersonUsage>) {
  await db`select pg_advisory_xact_lock(7201, hashtext(${userId}))`
  if (await isStaff(userId, db)) return
  const over = firstOver(await limitsFor(userId, db), await usedBy(userId, db), add)
  if (over) throw new ApiError(409, 'over_limit', over.message, field[over.key])
}

export async function holdFor(db: Sql, serverId: string, add: Partial<PersonUsage>) {
  const [s] = await db`select owner_id::text from servers where id = ${serverId} and self_made`
  if (s) await holdPerson(db, s.owner_id, add)
}

export async function fitsPerson(serverId: string, grow: Partial<PersonUsage>) {
  const [s] = await sql`select s.owner_id::text, u.username::text from servers s join users u on u.id = s.owner_id where s.id = ${serverId} and s.self_made`
  if (!s || (await isStaff(s.owner_id))) return
  const limits = await limitsFor(s.owner_id)
  const used = await usedBy(s.owner_id)
  const over = firstOver(limits, used, grow)
  if (over) throw new ApiError(409, 'over_limit', `${s.username} made this server and may use ${amount(over.key, limits[over.key])} in total. Raise the limit on their page first.`, `limits.${over.key}`)
}

export async function ownSlots(userId: string) {
  const l = await limitsFor(userId)
  const slots = (n: number) => (n < 0 ? OPEN_SLOTS : Math.min(n, 1000))
  return { databases: slots(l.databases), backups: slots(l.backups), ports: slots(l.ports) }
}

export async function keepSelfMade(db: Sql, parentId: string, childId: string) {
  const [c] = await db`update servers set self_made = true where id = ${childId} and exists (select 1 from servers p where p.id = ${parentId} and p.self_made) returning owner_id::text`
  if (!c) return
  await db`select pg_advisory_xact_lock(7201, hashtext(${c.owner_id}))`
  if (await isStaff(c.owner_id, db)) return
  const cap = (await limitsFor(c.owner_id, db)).servers
  const { servers } = await usedBy(c.owner_id, db)
  if (cap >= 0 && servers > cap) throw new ApiError(409, 'over_limit', firstOver({ servers: cap } as PersonLimits, { servers: servers - 1 } as PersonUsage, { servers: 1 })!.message, 'servers')
}

export function limitInput(b: Record<string, unknown>): Partial<OwnLimits> {
  const out: Partial<OwnLimits> = {}
  for (const k of Object.keys(b)) {
    if (!(limitKeys as readonly string[]).includes(k)) throw bad(`${k} is not a limit.`, k)
    out[k as LimitKey] = b[k] === null ? null : int(b[k], k, { min: NO_LIMIT, max: most[k as LimitKey] })
  }
  if (!Object.keys(out).length) throw bad('Send at least one limit to change.')
  return out
}

export async function saveOwnLimits(userId: string, change: Partial<OwnLimits>, by: string, db: Sql) {
  const n = { ...(await ownLimits(userId, db)), ...change }
  if (limitKeys.every((k) => n[k] === null)) await db`delete from user_limits where user_id = ${userId}`
  else
    await db`insert into user_limits (user_id, servers, memory_mib, disk_mib, cpu_pct, databases, backups, ports, updated_by)
      values (${userId}, ${n.servers}, ${n.memoryMiB}, ${n.diskMiB}, ${n.cpuPct}, ${n.databases}, ${n.backups}, ${n.ports}, ${by})
      on conflict (user_id) do update set servers = excluded.servers, memory_mib = excluded.memory_mib, disk_mib = excluded.disk_mib, cpu_pct = excluded.cpu_pct, databases = excluded.databases, backups = excluded.backups, ports = excluded.ports, updated_at = now(), updated_by = excluded.updated_by`
  return n
}
