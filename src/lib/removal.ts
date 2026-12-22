import { daemonFor } from '../daemon/client'
import { clearRemovals, queueServerDatabases } from './databases'
import { sql, type Sql } from './db'
import { queueDnsRemovals } from './subdomains'
import { ApiError, conflict } from './http'
import { onWings } from './on-wings'
import { lockedCheck } from './losses'
import { retryMins } from './spec'
import { hook } from './webhooks'

type Gone = { id: string; uuid: string; node_id: string; name: string }

export async function familyOf(serverId: string, db: Sql = sql): Promise<Gone[]> {
  return (await db`
    with recursive tree as (select id, uuid, node_id, name, 0 as depth from servers where id = ${serverId} union all select s.id, s.uuid, s.node_id, s.name, t.depth + 1 from servers s join tree t on s.parent_id = t.id)
    select id::text, uuid::text, node_id::text, name from tree order by depth desc, id desc`) as Gone[]
}

const DELETE_MS = 90_000
const QUICK_MS = 5_000

export async function removeFromNode(nodeId: string, uuid: string) {
  try {
    await (await daemonFor(nodeId)).call('DELETE', `/api/servers/${uuid}`, undefined, undefined, DELETE_MS)
  } catch (e) {
    if (!(e instanceof ApiError) || e.status !== 404) throw e
  }
}

async function unfinished(s: Gone, gone: string[], began: number, e: ApiError) {
  const silent = e.status === 503
  if (!gone.length && !silent) return e
  if (!gone.length && Date.now() - began < QUICK_MS && !(await answers(s.node_id))) return e
  const first = gone.length ? `${gone.join(', ')} ${gone.length === 1 ? 'is' : 'are'} deleted from the node already. ` : ''
  return new ApiError(503, 'delete_unfinished', silent ? `${first}The node stopped answering while it deleted ${s.name}, so some or all of its files may be gone. Try again in a minute.` : `${first}${s.name} could not be deleted: ${e.message}`)
}

const answers = async (nodeId: string) => {
  try {
    await (await daemonFor(nodeId)).call('GET', '/api/system', undefined, undefined, QUICK_MS)
    return true
  } catch {
    return false
  }
}

export async function deleteServers(serverId: string, opts: { force?: boolean; locked?: boolean; write?: (tx: Sql) => Promise<unknown> } = {}) {
  const family = await familyOf(serverId)
  if (!family.length) return { deleted: 0, waiting: 0, onWings: [] }
  const ids = family.map((s) => s.id)
  const wings = await onWings(ids)
  const going = wings.find((s) => s.moving)
  if (going) throw conflict(`${going.name} is on its way from Wings to Imperium. Wait until that is done.`)
  if (wings.length && !opts.force) throw conflict(`${wings[0]!.name} still runs on Wings. Deleting it here with force only removes it from this panel. The server, its databases and its backups stay as they are.`, 'still_on_wings')
  const stays = new Set(wings.map((s) => s.id))
  await lockedCheck(ids.filter((id) => !stays.has(id)), !!opts.locked)
  const left: (Gone & { error: string })[] = []
  const moving = (await sql`select t.to_node::text as node_id, s.id::text, s.uuid::text, s.name from server_transfers t join servers s on s.id = t.server_id where t.finished_at is null and s.id = any(${ids}::bigint[])`) as Gone[]
  if (moving.length && !opts.force) throw conflict('This server is moving to another node. Wait for it to finish.')
  for (const m of moving) left.push({ ...m, error: 'It was moving here when it was deleted.' })
  const gone: string[] = []
  for (const s of family) {
    if (stays.has(s.id)) continue
    const began = Date.now()
    try {
      await removeFromNode(s.node_id, s.uuid)
      gone.push(s.name)
    } catch (e) {
      if (!(e instanceof ApiError)) throw e
      if (!opts.force) throw await unfinished(s, gone, began, e)
      left.push({ ...s, error: e.message })
    }
  }
  const before = (await sql`select distinct b.node_id::text, s.id::text, s.uuid::text, s.name from backups b join servers s on s.id = b.server_id where b.on_node and b.node_id is not null and b.node_id <> s.node_id and s.id = any(${ids}::bigint[])`) as Gone[]
  for (const s of before) {
    if (stays.has(s.id)) continue
    if (left.some((x) => x.node_id === s.node_id && x.uuid === s.uuid)) continue
    try {
      await removeFromNode(s.node_id, s.uuid)
    } catch (e) {
      if (!(e instanceof ApiError)) throw e
      left.push({ ...s, error: e.message })
    }
  }
  await sql.begin(async (tx) => {
    const db = tx as unknown as Sql
    const still = await onWings(ids, db, { lock: true })
    if (still.length !== stays.size || still.some((s) => !stays.has(s.id) || s.moving)) throw conflict('This server moved between Wings and Imperium in the meantime. Look at it and try again.')
    if (stays.size) await tx`update backups set object = null, upload_id = null where server_id = any(${[...stays]}::bigint[])`
    for (const s of left) await tx`insert into node_removals (node_id, uuid, name, error) values (${s.node_id}, ${s.uuid}::uuid, ${s.name}, ${s.error}) on conflict (node_id, uuid) do nothing`
    await queueServerDatabases(db, ids)
    await queueDnsRemovals(db, ids)
    await tx`update allocations set server_id = null, note = '' where server_id = any(${ids}::bigint[])`
    await tx`delete from servers where id = ${serverId}`
    await opts.write?.(db)
  })
  for (const s of family) hook('server.deleted', { uuid: s.uuid, name: s.name, at: new Date().toISOString() })
  void clearRemovals().catch(() => {})
  return { deleted: family.length, waiting: left.length, onWings: wings.map((s) => s.name) }
}

export async function clearNodeRemovals(nodeId: string, db: Sql = sql) {
  const rows = (await db`select id::text, uuid::text, tries from node_removals where node_id = ${nodeId} and next_at <= now() order by node_removals.id limit 100`) as { id: string; uuid: string; tries: number }[]
  let gone = 0
  for (const r of rows) {
    const [back] = await db`select 1 from servers where uuid = ${r.uuid}::uuid and node_id = ${nodeId}`
    try {
      if (!back) await removeFromNode(nodeId, r.uuid)
      await db`delete from node_removals where id = ${r.id}`
      gone++
    } catch (e) {
      if (!(e instanceof ApiError)) throw e
      if (e.status === 503) break
      await db`update node_removals set tries = tries + 1, error = ${e.message}, next_at = now() + make_interval(mins => ${retryMins(Number(r.tries))}) where id = ${r.id}`
    }
  }
  return gone
}
