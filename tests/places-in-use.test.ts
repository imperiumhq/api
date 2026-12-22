import { expect, test } from 'bun:test'
import { seal } from '../src/lib/crypto'
import { sql } from '../src/lib/db'
import { api, signIn, user, world } from './helpers'

const host = async (name: string, at: { node?: string; location?: string }) => sql`insert into database_hosts (name, host, port, username, password_enc, node_id, location_id) values (${name}, ${`${name}.example.com`}, 3306, 'root', ${await seal('x')}, ${at.node ?? null}, ${at.location ?? null})`

test('a node stays while a database host only serves it', async () => {
  await world()
  const cookie = await signIn((await user({ admin: true })).id)
  const [n] = await sql`insert into nodes (name, fqdn, memory_mib, disk_mib) values ('Spare', 'spare.example.com', 1, 1) returning id::text`
  await host('db1', { node: n.id })
  const no = await api('DELETE', `/admin/nodes/${n.id}`, { cookie })
  expect([no.status, no.data.error.code]).toEqual([409, 'database_hosts'])
  expect(no.data.error.message).toContain('db1')
  expect(no.data.error.message).toContain('Spare')
  await sql`update database_hosts set node_id = null`
  expect((await api('DELETE', `/admin/nodes/${n.id}`, { cookie })).status).toBe(204)
})

test('a location too, one by one and in the list', async () => {
  await world()
  const cookie = await signIn((await user({ admin: true })).id)
  const [l] = await sql`insert into locations (short, name) values ('hel', 'Helsinki') returning id::text`
  await host('db1', { location: l.id })
  await host('db2', { location: l.id })
  expect((await api('DELETE', `/admin/locations/${l.id}`, { cookie })).data.error.code).toBe('database_hosts')
  const rest = (await api('GET', '/admin/locations', { cookie })).data.filter((x: { id: string }) => x.id !== l.id)
  const put = await api('PUT', '/admin/locations', { cookie, body: { locations: rest } })
  expect(put.data.error.message).toContain('db1, db2')
  expect(await sql`select 1 from database_hosts where location_id = ${l.id}`).toHaveLength(2)
  await sql`delete from database_hosts`
  expect((await api('DELETE', `/admin/locations/${l.id}`, { cookie })).status).toBe(204)
})
