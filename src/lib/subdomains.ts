import { isIP } from 'node:net'
import type { DnsRecord } from '../../contract/types'
import { deleteRecord, dnsToken, findZone, writeRecords } from './cloudflare'
import { sql, type Sql } from './db'
import { srvGames } from './dns'
import { ApiError } from './http'
import { privateIp } from './remote'

export type Target = { name: string; zone: string; game: string; ip: string; port: number; fqdn: string }

export function recordsFor(t: Target): DnsRecord[] {
  const host = `${t.name}.${t.zone}`
  const srv = srvGames[t.game]
  const ip = !privateIp(t.ip) ? t.ip : isIP(t.fqdn) ? t.fqdn : null
  const out: DnsRecord[] = [ip ? { type: ip.includes(':') ? 'AAAA' : 'A', name: host, value: ip } : { type: 'CNAME', name: host, value: t.fqdn }]
  if (srv) out.push({ type: 'SRV', name: `${srv}.${host}`, value: `0 5 ${t.port} ${ip ? host : t.fqdn}` })
  return out
}

export type SubdomainRow = { id: string; server_id: string; server_uuid: string; name: string; zone: string; records: DnsRecord[]; state: 'waiting' | 'live' | 'failed'; error: string | null; tries: number; cf_zone: string | null; record_ids: string[]; game: string; ip: string | null; port: number | null; fqdn: string }

export const subdomainRows = (where: { server?: string; due?: boolean }, db: Sql = sql) => db`
  select d.id::text, d.server_id::text, s.uuid::text as server_uuid, d.name, d.zone, d.records, d.state, d.error, d.tries, d.cf_zone, d.record_ids, s.game, host(a.ip) as ip, a.port, n.fqdn
  from subdomains d join servers s on s.id = d.server_id join nodes n on n.id = s.node_id left join allocations a on a.id = s.allocation_id
  where (${where.server ?? null}::bigint is null or d.server_id = ${where.server ?? null}::bigint)
    and (not ${where.due ?? false} or (d.state <> 'live' and d.next_at <= now()))
  order by d.next_at, d.id limit 20000` as Promise<SubdomainRow[]>

export const subdomainView = (r: SubdomainRow) => ({ name: r.name, zone: r.zone, address: `${r.name}.${r.zone}`, records: r.records, state: r.state, error: r.error })

const same = (a: DnsRecord[], b: DnsRecord[]) => JSON.stringify(a.map((r) => [r.type, r.name, r.value])) === JSON.stringify(b.map((r) => [r.type, r.name, r.value]))

export async function refreshSubdomains(db: Sql = sql, server?: string) {
  let changed = 0
  for (const r of await subdomainRows({ server }, db)) {
    if (!r.ip || r.port === null) continue
    const want = recordsFor({ name: r.name, zone: r.zone, game: r.game, ip: r.ip, port: Number(r.port), fqdn: r.fqdn })
    if (same(want, r.records)) continue
    await db`update subdomains set records = ${want}, state = 'waiting', error = null, tries = 0, next_at = now(), changed_at = now() where id = ${r.id}`
    changed++
  }
  return changed
}

const waitMins = (tries: number) => Math.min(360, 2 ** Math.min(tries, 9))

export async function publish(r: SubdomainRow, token: string, db: Sql = sql): Promise<boolean> {
  try {
    const zone = r.cf_zone ?? (await findZone(token, r.zone)).id
    const ids = await writeRecords(token, zone, r.records, { ids: [...r.record_ids], comment: `imperium:${r.server_uuid}` })
    const [kept] = await db`update subdomains set state = case when name = ${r.name} and zone = ${r.zone} then 'live' else state end, error = null, tries = 0, cf_zone = ${zone}, record_ids = ${sql.array(ids, 'TEXT')} where id = ${r.id} returning id`
    if (!kept) for (const id of ids) await db`insert into dns_removals (cf_zone, record_id, name) values (${zone}, ${id}, ${`${r.name}.${r.zone}`}) on conflict do nothing`
    return !!kept
  } catch (e) {
    if (!(e instanceof ApiError)) throw e
    await db`update subdomains set state = 'failed', error = ${e.message}, tries = tries + 1, next_at = now() + make_interval(mins => ${e.status === 409 ? 360 : waitMins(r.tries)}) where id = ${r.id}`
    return false
  }
}

export async function publishFor(serverId: string) {
  const token = await dnsToken()
  const [r] = await subdomainRows({ server: serverId })
  if (r && token) await publish(r, token)
  return (await subdomainRows({ server: serverId }))[0] ?? null
}

export async function queueDnsRemovals(db: Sql, serverIds: string[]) {
  const rows = await db`
    insert into dns_removals (cf_zone, record_id, name)
    select d.cf_zone, r.id, d.name || '.' || d.zone from subdomains d cross join lateral unnest(d.record_ids) as r (id)
    where d.server_id = any(${serverIds}::bigint[]) and d.cf_zone is not null on conflict do nothing returning 1`
  return rows.length
}

export async function clearDns(token: string, db: Sql = sql) {
  const rows = (await db`select id::text, cf_zone, record_id, tries from dns_removals where next_at <= now() order by next_at limit 100`) as { id: string; cf_zone: string; record_id: string; tries: number }[]
  let gone = 0
  for (const r of rows) {
    try {
      await deleteRecord(token, r.cf_zone, r.record_id)
      await db`delete from dns_removals where id = ${r.id}`
      gone++
    } catch (e) {
      if (!(e instanceof ApiError)) throw e
      await db`update dns_removals set tries = tries + 1, error = ${e.message}, next_at = now() + make_interval(mins => ${waitMins(Number(r.tries))}) where id = ${r.id}`
      if (e.status === 503) break
    }
  }
  return gone
}

export async function dnsJobs(db: Sql = sql) {
  const changed = await refreshSubdomains(db)
  const token = await dnsToken()
  if (!token) return { changed, live: 0, removed: 0 }
  const removed = await clearDns(token, db)
  let live = 0
  for (const r of (await subdomainRows({ due: true }, db)).slice(0, 50)) if (await publish(r, token, db)) live++
  return { changed, live, removed }
}
