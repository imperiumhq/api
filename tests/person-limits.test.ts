import { describe, expect, test } from 'bun:test'
import { sql } from '../src/lib/db'
import { api, reply, signIn, user, world } from './helpers'

async function setup(limits: Record<string, number> = {}) {
  const w = await world()
  await sql`insert into allocations (node_id, ip, port) select ${w.node}, '10.0.0.1', p from generate_series(25566, 25590) p`
  await sql`insert into panel_settings (key, value) values ('creation', '"anyone"'::jsonb), ('limits', ${{ servers: 2, memoryMiB: 4096, diskMiB: 20480, cpuPct: 300, databases: 1, backups: 1, ports: 1, ...limits }})`
  const a = await user({ username: 'boss', admin: true })
  const u = await user({ username: 'mara' })
  return { ...w, admin: await signIn(a.id), mara: { id: u.id, cookie: await signIn(u.id) }, body: { name: 'Mine', template: w.template, node: w.node, memory: 2048, disk: 10240, cpu: 100 } }
}

const make = (cookie: string, body: object) => api('POST', '/servers', { cookie, body })

describe('people who make their own servers', () => {
  test('stop at the panel default, and two at once do not slip through', async () => {
    const s = await setup()
    const rs = await Promise.all([0, 1, 2].map((i) => make(s.mara.cookie, { ...s.body, name: `Mine ${i}` })))
    expect(rs.map((r) => r.status).sort()).toEqual([201, 201, 409])
    expect(rs.find((r) => r.status === 409)!.data.error).toMatchObject({ code: 'over_limit', field: 'servers' })
    const mine = await api('GET', '/me/limits', { cookie: s.mara.cookie })
    expect(mine.data).toMatchObject({ canCreate: true, staff: false, used: { servers: 2, memoryMiB: 4096, diskMiB: 20480 } })
  })

  test('are told which limit is in the way', async () => {
    const s = await setup()
    for (const [field, value] of [['memory', 5000], ['disk', 30000], ['cpu', 400]] as const) {
      const r = await make(s.mara.cookie, { ...s.body, [field]: value })
      expect([r.status, r.data.error.field]).toEqual([409, field])
    }
  })

  test('own values win, and servers from an admin do not count', async () => {
    const s = await setup({ servers: 1 })
    expect((await make(s.admin, { ...s.body, name: 'Given', owner: s.mara.id, memory: 8192 })).status).toBe(201)
    expect((await make(s.mara.cookie, s.body)).status).toBe(201)
    expect((await make(s.mara.cookie, s.body)).status).toBe(409)
    const put = await api('PUT', `/admin/users/${s.mara.id}/limits`, { cookie: s.admin, body: { servers: 2 } })
    expect(put.data).toMatchObject({ defaults: { servers: 1 }, own: { servers: 2, memoryMiB: null }, used: { servers: 1 } })
    expect((await make(s.mara.cookie, s.body)).status).toBe(201)
    await api('PUT', `/admin/users/${s.mara.id}/limits`, { cookie: s.admin, body: { servers: null } })
    expect((await sql`select 1 from user_limits`)).toHaveLength(0)
  })

  test('ports count across all of them', async () => {
    const s = await setup()
    const a = (await make(s.mara.cookie, { ...s.body, memory: 1024, disk: 2048 })).data.id
    const b = (await make(s.mara.cookie, { ...s.body, memory: 1024, disk: 2048 })).data.id
    reply('GET /api/system', {})
    expect((await api('POST', `/servers/${a}/network/ports`, { cookie: s.mara.cookie, body: {} })).status).toBe(201)
    expect((await api('POST', `/servers/${b}/network/ports`, { cookie: s.mara.cookie, body: {} })).data.error.code).toBe('over_limit')
  })

  test('an admin raising a server past them has to say so', async () => {
    const s = await setup()
    const { data } = await make(s.mara.cookie, s.body)
    const body = { limits: { memoryMiB: 8192 } }
    expect((await api('PATCH', `/admin/servers/${data.id}`, { cookie: s.admin, body })).data.error).toMatchObject({ code: 'over_limit', field: 'limits.memoryMiB' })
    expect((await api('PATCH', `/admin/servers/${data.id}`, { cookie: s.admin, body: { limits: { memoryMiB: 1024 } } })).status).toBe(200)
    expect((await api('PATCH', `/admin/servers/${data.id}`, { cookie: s.admin, body: { ...body, force: true } })).status).toBe(200)
  })
})

test('staff can not raise their own limits', async () => {
  const s = await setup()
  const [r] = await sql`insert into admin_roles (name, description, permissions) values ('People', '', '{admin.users}') returning id::text`
  await sql`update users set admin_role_id = ${r.id} where id = ${s.mara.id}`
  expect((await api('PUT', `/admin/users/${s.mara.id}/limits`, { cookie: s.mara.cookie, body: { servers: -1 } })).status).toBe(403)
})

test('people hear whether they may make servers', async () => {
  const w = await world()
  expect((await api('GET', '/me', { cookie: w.cookie })).data.canCreate).toBe(false)
  await sql`insert into panel_settings (key, value) values ('creation', '"anyone"'::jsonb)`
  expect((await api('GET', '/me', { cookie: w.cookie })).data.canCreate).toBe(true)
})
