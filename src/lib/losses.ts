import type { Losses } from '../../contract/types'
import { sql, type Sql } from './db'
import { conflict } from './http'

type BackupRow = { server_id: string; locked: boolean; bytes: string | number | null; stored: boolean; own: boolean; here: boolean; storage: string | null; node: string | null }

const add = (list: { name: string; count: number; bytes: number }[], name: string, bytes: number) => {
  const at = list.find((x) => x.name === name)
  if (at) Object.assign(at, { count: at.count + 1, bytes: at.bytes + bytes })
  else list.push({ name, count: 1, bytes })
}

export async function lossesOf(serverId: string, db: Sql = sql): Promise<Losses> {
  const family = (await db`
    with recursive tree as (select id, short_id, name, 0 as depth from servers where id = ${serverId} union all select s.id, s.short_id, s.name, t.depth + 1 from servers s join tree t on s.parent_id = t.id)
    select id::text, short_id, name, depth from tree order by depth, id`) as { id: string; short_id: string; name: string; depth: number }[]
  const ids = family.map((s) => s.id)
  const rows = (await db`
    select b.server_id::text, b.locked, b.bytes, b.upload_state is not distinct from 'stored' as stored, b.upload_state is not distinct from 'stored' and b.via = 'node' as own, b.on_node as here, d.name as storage, n.name as node
    from backups b join servers s on s.id = b.server_id left join backup_destinations d on d.id = b.destination_id left join nodes n on n.id = coalesce(b.node_id, s.node_id)
    where b.server_id = any(${ids}::bigint[]) and b.ok is distinct from false order by b.id`) as BackupRow[]
  const [n] = await db`select
    (select count(*)::int from server_databases where server_id = any(${ids}::bigint[])) as databases,
    (select coalesce(array_agg(x.name order by x.name), '{}') from (select name || '.' || zone as name from subdomains where server_id = any(${ids}::bigint[]) union all select domain::text from custom_domains where server_id = any(${ids}::bigint[])) x) as addresses`
  const nodes: Losses['backups']['nodes'] = []
  const storages: Losses['backups']['storages'] = []
  for (const r of rows) {
    const bytes = Number(r.bytes) || 0
    if (r.here && !r.own) add(nodes, r.node ?? 'a removed node', bytes)
    if (r.stored) add(storages, r.storage ?? 'the storage of the node', bytes)
  }
  return {
    server: { id: family[0]!.short_id, name: family[0]!.name },
    splits: family.slice(1).map((s) => ({ id: s.short_id, name: s.name })),
    databases: n.databases,
    addresses: [...n.addresses],
    backups: { count: rows.length, locked: rows.filter((r) => r.locked).length, nodes, storages },
  }
}

export async function lockedCheck(ids: string[], agreed: boolean, db: Sql = sql) {
  if (agreed) return
  const [{ n }] = await db`select count(*)::int as n from backups where server_id = any(${ids}::bigint[]) and locked and ok is distinct from false`
  if (n) throw conflict(n === 1 ? 'This server has a locked backup. Say that it may be deleted too, or unlock and download it first.' : `This server has ${n} locked backups. Say that they may be deleted too, or unlock and download them first.`, 'locked_backups')
}
