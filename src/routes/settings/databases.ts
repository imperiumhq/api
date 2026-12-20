import { Hono } from 'hono'
import { open, seal } from '../../lib/crypto'
import { sql } from '../../lib/db'
import { bad, body, conflict, notFound, str } from '../../lib/http'
import { access, log, type Access } from '../../lib/servers'
import { has, idParam, ip, randomText } from './common'
import { mysql } from './mysql'

export const databases = new Hono()

type Row = { id: string; name: string; username: string; password_enc: Uint8Array; remote: string; host: string; port: number; host_id: string; host_name: string }

const rows = (serverId: string, id?: string) => sql`
  select d.id::text, d.name, d.username, d.password_enc, d.remote, h.host, h.port, h.id::text as host_id, h.name as host_name
  from server_databases d join database_hosts h on h.id = d.host_id
  where d.server_id = ${serverId} and (${id ?? null}::bigint is null or d.id = ${id ?? null}::bigint) order by d.id` as Promise<Row[]>

async function view(r: Row, reveal: boolean) {
  return { id: r.id, name: r.name, username: r.username, host: r.host, port: Number(r.port), hostName: r.host_name, remote: r.remote, password: reveal ? await open(r.password_enc) : null }
}

const remoteOk = (v: string) => /^[0-9A-Za-z.%:_\-/]{1,64}$/.test(v)

databases.get('/servers/:id/databases', async (c) => {
  const a = await access(c, 'databases.read')
  const reveal = has(c, a, 'databases.view-password')
  const [s] = await sql`select database_limit from servers where id = ${a.server.id}`
  const list = await rows(a.server.id)
  return c.json({ items: await Promise.all(list.map((r) => view(r, reveal))), limit: Number(s.database_limit), used: list.length, prefix: `s${a.server.id}_`, canViewPassword: reveal })
})

databases.post('/servers/:id/databases', async (c) => {
  const a = await access(c, 'databases.write')
  const b = await body(c)
  const short = str(b.name, 'name', { max: 40 }).toLowerCase()
  if (!/^[a-z0-9_]{1,40}$/.test(short)) throw bad('Use lowercase letters, numbers and underscores.', 'name')
  const remote = b.remote === undefined || b.remote === '' ? '%' : str(b.remote, 'remote', { max: 64 })
  if (!remoteOk(remote)) throw bad('Connections from must be % or an address like 203.0.113.4.', 'remote')
  const name = `s${a.server.id}_${short}`
  const username = `u${a.server.id}_${randomText(6).toLowerCase()}`
  const password = randomText(24)
  const id = await sql.begin(async (tx) => {
    const [s] = await tx`select database_limit from servers where id = ${a.server.id} for update`
    const limit = Number(s.database_limit)
    const [{ n }] = await tx`select count(*)::int as n from server_databases where server_id = ${a.server.id}`
    if (limit === 0) throw conflict('This server has no databases on its plan.')
    if (n >= limit) throw conflict(`You have used all ${limit} databases on your plan. Delete one first.`)
    const [dupe] = await tx`select 1 from server_databases where server_id = ${a.server.id} and name = ${name}`
    if (dupe) throw conflict('You already have a database with this name.')
    const [host] = await tx`
      select h.id::text from database_hosts h
      where (h.node_id = ${a.server.node_id} or h.node_id is null)
        and (h.max_databases is null or (select count(*) from server_databases x where x.host_id = h.id) < h.max_databases)
      order by (h.node_id = ${a.server.node_id}) desc nulls last, (select count(*) from server_databases x where x.host_id = h.id), h.id limit 1`
    if (!host) throw conflict('No database host has room right now. Ask an admin to add one.')
    const [row] = await tx`insert into server_databases (server_id, host_id, name, username, password_enc, remote) values (${a.server.id}, ${host.id}, ${name}, ${username}, ${await seal(password)}, ${remote}) returning id::text`
    await mysql().create(host.id, name, username, password, remote)
    return row.id as string
  })
  await log(a, 'database.create', name, {}, ip(c))
  const [r] = await rows(a.server.id, id)
  return c.json(await view(r!, has(c, a, 'databases.view-password')), 201)
})

async function own(a: Access, id: string) {
  const [r] = await rows(a.server.id, idParam(id, 'Database'))
  if (!r) throw notFound('Database')
  return r
}

databases.post('/servers/:id/databases/:db/rotate', async (c) => {
  const a = await access(c, 'databases.write')
  const r = await own(a, c.req.param('db'))
  const password = randomText(24)
  await sql.begin(async (tx) => {
    await tx`update server_databases set password_enc = ${await seal(password)} where id = ${r.id}`
    await mysql().password(r.host_id, r.username, password, r.remote)
  })
  await log(a, 'database.rotate', r.name, {}, ip(c))
  const [fresh] = await rows(a.server.id, r.id)
  return c.json(await view(fresh!, has(c, a, 'databases.view-password')))
})

databases.delete('/servers/:id/databases/:db', async (c) => {
  const a = await access(c, 'databases.write')
  const r = await own(a, c.req.param('db'))
  await sql.begin(async (tx) => {
    await tx`delete from server_databases where id = ${r.id}`
    await mysql().drop(r.host_id, r.name, r.username)
  })
  await log(a, 'database.delete', r.name, {}, ip(c))
  return c.body(null, 204)
})
