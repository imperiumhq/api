import { randomText } from './random'
import { open, seal } from './crypto'
import { sql, type Sql } from './db'
import { ApiError, bad, conflict, notFound } from './http'
import { holdFor } from './limits'
import { mysql, remoteOk, type Account } from './mysql'
import { offWings, onWings } from './on-wings'
import { relinkDatabase } from './state-vars'

export type DatabaseState = 'unknown' | 'creating' | 'ready' | 'missing' | 'conflict'

export type DatabaseRow = {
  id: string
  server_id: string
  name: string
  username: string
  password_enc: Uint8Array
  remote: string
  state: DatabaseState
  error: string | null
  size_bytes: number | string | null
  max_connections: number
  created_at: Date
  host_id: string
  host_name: string
  host: string
  port: number
}

export const databaseRows = (where: { server?: string; id?: string; host?: string }, db: Sql = sql) => db`
  select d.id::text, d.server_id::text, d.name, d.username, d.password_enc, d.remote, d.state, d.error, d.size_bytes, d.max_connections, d.created_at,
    h.id::text as host_id, h.name as host_name, coalesce(h.public_host, h.host) as host, coalesce(h.public_port, h.port) as port
  from server_databases d join database_hosts h on h.id = d.host_id
  where (${where.server ?? null}::bigint is null or d.server_id = ${where.server ?? null}::bigint)
    and (${where.id ?? null}::bigint is null or d.id = ${where.id ?? null}::bigint)
    and (${where.host ?? null}::bigint is null or d.host_id = ${where.host ?? null}::bigint)
  order by d.id` as Promise<DatabaseRow[]>

const notes: Record<DatabaseState, string | null> = {
  ready: null,
  creating: 'This database is being made on the database server.',
  unknown: 'The panel has not checked yet if this database is on the database server. It looks again every few minutes.',
  missing: 'This database is not on the database server. The panel keeps trying to make it with this name and password.',
  conflict: 'Only half of this database is on the database server, so the panel left it alone. An admin has to look at it.',
}

export async function databaseView(r: DatabaseRow, reveal: boolean) {
  return {
    id: r.id,
    name: r.name,
    username: r.username,
    host: r.host,
    port: Number(r.port),
    hostName: r.host_name,
    remote: r.remote,
    password: reveal ? await open(new Uint8Array(r.password_enc)) : null,
    state: r.state,
    ready: r.state === 'ready',
    message: r.state === 'ready' ? null : [notes[r.state], r.error].filter(Boolean).join(' '),
    sizeBytes: r.size_bytes === null ? null : Number(r.size_bytes),
    maxConnections: Number(r.max_connections),
    createdAt: new Date(r.created_at).toISOString(),
  }
}

export function databaseName(serverId: string, short: string) {
  const s = short.toLowerCase()
  if (!/^[a-z0-9_]{1,40}$/.test(s)) throw bad('Use lowercase letters, numbers and underscores.', 'name')
  return `s${serverId}_${s}`
}

export function remoteAddress(v: string) {
  if (!remoteOk(v)) throw bad('Connections from must be % or an address like 203.0.113.4.', 'remote')
  return v
}

export async function pickHost(nodeId: string, db: Sql) {
  const [h] = await db`
    select h.id::text, h.max_connections from database_hosts h join nodes n on n.id = ${nodeId}
    where (h.node_id = n.id or (h.node_id is null and (h.location_id is null or h.location_id = n.location_id)))
      and (h.max_databases is null or (select count(*) from server_databases x where x.host_id = h.id) < h.max_databases)
    order by (h.node_id is not null) desc, (h.location_id is not null) desc, (h.check_error is null) desc, (select count(*) from server_databases x where x.host_id = h.id), h.id limit 1`
  if (!h) throw conflict('No database host has room right now. Ask an admin to add one.')
  return h as { id: string; max_connections: number }
}

export type NewDatabase = { server: { id: string; node_id: string }; name: string; remote: string; hostId?: string | null; anyLimit?: boolean }

export async function makeDatabase(want: NewDatabase): Promise<DatabaseRow> {
  const name = databaseName(want.server.id, want.name)
  const remote = remoteAddress(want.remote)
  const username = `u${want.server.id}_${randomText(10).toLowerCase()}`
  const password = randomText(24)
  const sealed = await seal(password)
  const row = await sql.begin(async (tx) => {
    const db = tx as unknown as Sql
    const [s] = await tx`select database_limit from servers where id = ${want.server.id} for update`
    if (!s) throw notFound('Server')
    if (!want.anyLimit) {
      const limit = Number(s.database_limit)
      const [{ n }] = await tx`select count(*)::int as n from server_databases where server_id = ${want.server.id}`
      if (limit === 0) throw conflict('This server has no databases on its plan.')
      if (n >= limit) throw conflict(`You have used all ${limit} databases on your plan. Delete one first.`)
      await holdFor(db, want.server.id, { databases: 1 })
    }
    const [dupe] = await tx`select 1 from server_databases where server_id = ${want.server.id} and name = ${name}`
    if (dupe) throw conflict('You already have a database with this name.')
    let host: { id: string; max_connections: number }
    if (want.hostId) {
      const [h] = await tx`select id::text, max_connections from database_hosts where id = ${want.hostId}`
      if (!h) throw bad('That database host was not found.', 'hostId')
      host = h as typeof host
    } else host = await pickHost(want.server.node_id, db)
    const [leaving] = await tx`select 1 from database_removals where host_id = ${host.id} and name = ${name}`
    if (leaving) throw conflict('An old database with this name is still being removed. Pick another name or try again later.')
    const [r] = await tx`insert into server_databases (server_id, host_id, name, username, password_enc, remote, state, max_connections, checked_at)
      values (${want.server.id}, ${host.id}, ${name}, ${username}, ${sealed}, ${remote}, 'creating', ${host.max_connections}, now()) returning id::text, host_id::text, max_connections`
    return r as { id: string; host_id: string; max_connections: number }
  })
  try {
    await mysql().create(row.host_id, name, username, password, remote, Number(row.max_connections))
  } catch (e) {
    const unsure = e instanceof ApiError && e.status === 503
    await sql.begin(async (tx) => {
      if (unsure) await queueRemoval(tx as unknown as Sql, [{ host_id: row.host_id, name, username, remote }])
      await tx`delete from server_databases where id = ${row.id}`
    })
    throw e
  }
  const [kept] = await sql`update server_databases set state = 'ready', error = null, checked_at = now(), size_bytes = 0 where id = ${row.id} returning id`
  if (!kept) {
    await queueRemoval(sql, [{ host_id: row.host_id, name, username, remote }])
    throw conflict('The server was deleted in the meantime.')
  }
  const [made] = await databaseRows({ id: row.id })
  return made!
}

const mustBeReady = (r: DatabaseRow) => {
  if (r.state !== 'ready') throw new ApiError(409, 'database_not_ready', [notes[r.state], r.error].filter(Boolean).join(' '))
}

export async function rotateDatabase(r: DatabaseRow): Promise<DatabaseRow> {
  await offWings(r.server_id, 'A new password')
  mustBeReady(r)
  const password = randomText(24)
  await sql.begin(async (tx) => {
    await tx`update server_databases set password_enc = ${await seal(password)} where id = ${r.id}`
    await mysql().password(r.host_id, r.username, password, r.remote)
  })
  await relinkDatabase(r.server_id, r.name, sql)
  return (await databaseRows({ id: r.id }))[0]!
}

export async function changeDatabase(r: DatabaseRow, to: { remote?: string; maxConnections?: number }): Promise<DatabaseRow> {
  mustBeReady(r)
  const remote = to.remote === undefined ? r.remote : remoteAddress(to.remote)
  const max = to.maxConnections ?? Number(r.max_connections)
  if (remote === r.remote && max === Number(r.max_connections)) return r
  await offWings(r.server_id, 'Another address or limit')
  await sql.begin(async (tx) => {
    await tx`update server_databases set remote = ${remote}, max_connections = ${max} where id = ${r.id}`
    await mysql().change(r.host_id, r.username, r.remote, remote, max)
  })
  return (await databaseRows({ id: r.id }))[0]!
}

type Leaving = { host_id: string; name: string; username: string; remote: string }

export async function queueRemoval(db: Sql, list: Leaving[]) {
  for (const d of list) await db`insert into database_removals (host_id, name, username, remote) values (${d.host_id}, ${d.name}, ${d.username}, ${d.remote}) on conflict (host_id, name) do nothing`
}

export async function queueServerDatabases(db: Sql, serverIds: string[]) {
  const stays = new Set((await onWings(serverIds, db)).map((s) => s.id))
  const ours = serverIds.filter((id) => !stays.has(id))
  if (!ours.length) return 0
  const rows = (await db`select host_id::text, name, username, remote from server_databases where server_id = any(${ours}::bigint[]) and state in ('ready', 'creating', 'unknown', 'missing')`) as Leaving[]
  await queueRemoval(db, rows)
  return rows.length
}

export async function removeDatabase(r: DatabaseRow, force = false): Promise<{ queued: boolean }> {
  await offWings(r.server_id, 'Deleting the database')
  if (r.state === 'conflict') {
    if (!force) throw new ApiError(409, 'database_conflict', `${notes.conflict} It was not deleted.`)
    await sql`delete from server_databases where id = ${r.id}`
    return { queued: false }
  }
  if (r.state !== 'ready') {
    await sql.begin(async (tx) => {
      await queueRemoval(tx as unknown as Sql, [r])
      await tx`delete from server_databases where id = ${r.id}`
    })
    return { queued: true }
  }
  try {
    await sql.begin(async (tx) => {
      await tx`delete from server_databases where id = ${r.id}`
      await mysql().drop(r.host_id, r.name, r.username, r.remote)
    })
    return { queued: false }
  } catch (e) {
    if (!force || !(e instanceof ApiError)) throw e
    await sql.begin(async (tx) => {
      await queueRemoval(tx as unknown as Sql, [r])
      await tx`delete from server_databases where id = ${r.id}`
    })
    return { queued: true }
  }
}

const reason = (e: unknown) => (e instanceof ApiError ? e.message : 'The panel could not check the database server.')

export const waitMins = (tries: number) => Math.min(360, 2 ** Math.min(tries, 9))

export async function clearRemovals(db: Sql = sql) {
  const rows = (await db`select id::text, host_id::text, name, username, remote, tries from database_removals where next_at <= now() order by next_at limit 50`) as (Leaving & { id: string; tries: number })[]
  let gone = 0
  const down = new Set<string>()
  for (const r of rows) {
    if (down.has(r.host_id)) continue
    try {
      const found = (await mysql().find(r.host_id, [r])).get(r.name)
      if (found?.database && !found.user) throw conflict('The database is there, but its user is not, so the panel can not tell if it is the right one. Delete it on the database server.')
      if (found?.user) await mysql().drop(r.host_id, r.name, r.username, r.remote)
      await db`delete from database_removals where id = ${r.id}`
      gone++
    } catch (e) {
      if (e instanceof ApiError && e.status === 503) down.add(r.host_id)
      await db`update database_removals set tries = tries + 1, error = ${reason(e)}, next_at = now() + make_interval(mins => ${waitMins(r.tries)}) where id = ${r.id}`
    }
  }
  return gone
}

type Unsure = Account & { id: string; host_id: string; password_enc: Uint8Array; state: DatabaseState; max_connections: number }

export async function settleDatabases(db: Sql = sql, opts: { host?: string; now?: boolean } = {}) {
  const rows = (await db`
    select id::text, host_id::text, name, username, remote, password_enc, state, max_connections from server_databases
    where state in ('unknown', 'missing', 'creating') and (${opts.host ?? null}::bigint is null or host_id = ${opts.host ?? null}::bigint)
      and (${opts.now ?? false} or checked_at is null or checked_at < now() - interval '5 minutes')
    order by checked_at nulls first, server_databases.id limit 200`) as Unsure[]
  const hosts = new Map<string, Unsure[]>()
  for (const r of rows) hosts.set(r.host_id, [...(hosts.get(r.host_id) ?? []), r])
  const out = { ready: 0, made: 0, conflicts: 0, waiting: 0 }
  for (const [host, list] of hosts) {
    let found: Awaited<ReturnType<ReturnType<typeof mysql>['find']>>
    try {
      found = await mysql().find(host, list)
    } catch (e) {
      await db`update server_databases set checked_at = now(), error = ${reason(e)} where id = any(${list.map((r) => r.id)}::bigint[]) and state <> 'ready'`
      out.waiting += list.length
      continue
    }
    for (const r of list) {
      const f = found.get(r.name) ?? { database: false, user: false }
      const mark = (state: DatabaseState, error: string | null) => db`update server_databases set state = ${state}, error = ${error}, checked_at = now() where id = ${r.id} and state <> 'ready'`
      if (f.database && f.user) {
        await mark('ready', null)
        out.ready++
      } else if (f.database || f.user) {
        await mark('conflict', f.database ? 'The database is there, its user is not.' : 'The user is there, the database is not.')
        out.conflicts++
      } else {
        try {
          await mysql().create(host, r.name, r.username, await open(new Uint8Array(r.password_enc)), r.remote, Number(r.max_connections))
          await mark('ready', null)
          out.made++
        } catch (e) {
          await mark('missing', reason(e))
          out.waiting++
        }
      }
    }
  }
  return out
}

export async function measureDatabases(db: Sql = sql) {
  const hosts = (await db`
    select h.id::text, array_agg(d.name order by d.id) as names from database_hosts h join server_databases d on d.host_id = h.id and d.state = 'ready'
    where h.sized_at is null or h.sized_at < now() - interval '1 hour' group by h.id order by h.id limit 20`) as { id: string; names: string[] }[]
  let measured = 0
  for (const h of hosts) {
    await db`update database_hosts set sized_at = now() where id = ${h.id}`
    try {
      const sizes = [...(await mysql().sizes(h.id, [...h.names]))].map(([name, bytes]) => ({ name, bytes }))
      await db`update server_databases d set size_bytes = x.bytes from jsonb_to_recordset(${JSON.stringify(sizes)}::text::jsonb) as x (name text, bytes bigint) where d.host_id = ${h.id} and d.name = x.name`
      measured += sizes.length
    } catch (e) {
      if (!(e instanceof ApiError)) throw e
    }
  }
  return measured
}

export async function databaseJobs(db: Sql = sql) {
  return { removed: await clearRemovals(db), ...(await settleDatabases(db)), measured: await measureDatabases(db) }
}
