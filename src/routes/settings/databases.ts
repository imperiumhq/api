import { Hono, type Context } from 'hono'
import { changeDatabase, databaseRows, databaseView, makeDatabase, removeDatabase, rotateDatabase } from '../../lib/databases'
import { sql } from '../../lib/db'
import { bad, body, int, notFound, str } from '../../lib/http'
import { access, log, type Access } from '../../lib/servers'
import { has, idParam, ip } from './common'

export const databases = new Hono()

const reveals = (c: Context, a: Access) => has(c, a, 'databases.view-password')

databases.get('/servers/:id/databases', async (c) => {
  const a = await access(c, 'databases.read')
  const reveal = reveals(c, a)
  const [[s], list, [room]] = await Promise.all([
    sql`select database_limit from servers where id = ${a.server.id}`,
    databaseRows({ server: a.server.id }),
    sql`select exists (select 1 from database_hosts h join nodes n on n.id = ${a.server.node_id} where h.node_id = n.id or (h.node_id is null and (h.location_id is null or h.location_id = n.location_id))) as any`,
  ])
  return c.json({ items: await Promise.all(list.map((r) => databaseView(r, reveal))), limit: Number(s.database_limit), used: list.length, prefix: `s${a.server.id}_`, canViewPassword: reveal, available: !!room.any })
})

databases.post('/servers/:id/databases', async (c) => {
  const a = await access(c, 'databases.write')
  const b = await body(c)
  const name = str(b.name, 'name', { max: 40 })
  const remote = b.remote === undefined || b.remote === '' ? '%' : str(b.remote, 'remote', { max: 60 })
  const made = await makeDatabase({ server: a.server, name, remote })
  await log(a, 'database.create', made.name, {}, ip(c))
  return c.json(await databaseView(made, reveals(c, a)), 201)
})

async function own(a: Access, id: string) {
  const [r] = await databaseRows({ server: a.server.id, id: idParam(id, 'Database') })
  if (!r) throw notFound('Database')
  return r
}

databases.patch('/servers/:id/databases/:db', async (c) => {
  const a = await access(c, 'databases.write')
  const r = await own(a, c.req.param('db'))
  const b = await body(c)
  if (b.maxConnections !== undefined && !a.user.admin) throw bad('Only an admin can change the connection limit.', 'maxConnections')
  if (b.remote === undefined && b.maxConnections === undefined) throw bad('Nothing to change.')
  const changed = await changeDatabase(r, {
    ...(b.remote === undefined ? {} : { remote: str(b.remote, 'remote', { max: 60 }) }),
    ...(b.maxConnections === undefined ? {} : { maxConnections: int(b.maxConnections, 'maxConnections', { min: 0, max: 100_000 }) }),
  })
  await log(a, 'database.update', r.name, { remote: changed.remote }, ip(c))
  return c.json(await databaseView(changed, reveals(c, a)))
})

databases.post('/servers/:id/databases/:db/rotate', async (c) => {
  const a = await access(c, 'databases.write')
  const fresh = await rotateDatabase(await own(a, c.req.param('db')))
  await log(a, 'database.rotate', fresh.name, {}, ip(c))
  return c.json(await databaseView(fresh, reveals(c, a)))
})

databases.delete('/servers/:id/databases/:db', async (c) => {
  const a = await access(c, 'databases.write')
  const r = await own(a, c.req.param('db'))
  await removeDatabase(r)
  await log(a, 'database.delete', r.name, {}, ip(c))
  return c.body(null, 204)
})
