import { sql, type Sql } from './db'
import { conflict } from './http'

export type OnWings = { id: string; name: string; moving: boolean }

export async function onWings(serverIds: string[], db: Sql = sql, opts: { lock?: boolean } = {}): Promise<OnWings[]> {
  if (!serverIds.length) return []
  if (opts.lock) {
    await db`select 1 from ptero_moves where server_id = any(${serverIds}::bigint[]) for share`
    await db`select 1 from ptero_takeovers where node_id in (select node_id from servers where id = any(${serverIds}::bigint[])) for share`
  }
  const rows = await db`
    select s.id::text, s.name, (m.state is not distinct from 'sending' or t.servers -> s.uuid::text ->> 'state' is not distinct from 'moving') as moving
    from servers s join nodes n on n.id = s.node_id
      left join ptero_takeovers t on t.node_id = n.id
      left join ptero_moves m on m.server_id = s.id
    where s.id = any(${serverIds}::bigint[])
      and exists (select 1 from ptero_links l where l.kind = 'server' and l.target = s.id)
      and not (m.state is not distinct from 'done' and m.to_node = s.node_id)
      and (n.token_enc is null or (t.state <> 'done' and coalesce(t.servers -> s.uuid::text ->> 'state', 'wings') <> 'imperium'))
    order by s.id`
  return rows as OnWings[]
}

export async function offWings(serverId: string, what: string, db: Sql = sql) {
  const [s] = await onWings([serverId], db)
  if (s) throw conflict(`${s.name} still runs on Wings, with the old panel. ${what} would change it there too. Do it in the old panel, or move the server to Imperium first.`, 'still_on_wings')
}
