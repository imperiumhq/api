import { beforeEach, describe, expect, test } from 'bun:test'
import { sql } from '../src/lib/db'
import { forgetLive } from '../src/lib/live'
import { api, calls, reply, signIn, user, world } from './helpers'

beforeEach(() => forgetLive())

async function setup(state = 'running') {
  const w = await world()
  await sql`update nodes set last_seen_at = now(), token_enc = '\\x00' where id = ${w.node}`
  const a = await user({ username: 'boss', admin: true })
  reply('GET /api/servers', [{ uuid: w.server.uuid, state, stats: { cpu_absolute: 50, memory_bytes: 2147483648, disk_bytes: 1048576 } }])
  return { ...w, admin: await signIn(a.id) }
}

describe('live state for admins', () => {
  test('the overview counts what is really running and who plays', async () => {
    const w = await setup()
    await sql`insert into usage_samples (server_id, at, players) values (${w.server.id}, now(), 7)`
    const r = await api('GET', '/admin/overview', { cookie: w.admin })
    expect(r.data.servers).toMatchObject({ total: 1, players: 7, live: { running: 1, offline: 0, unknown: 0 } })
    expect(r.data.nodes.list[0].linked).toBe(true)
  })

  test('the short list has the numbers of servers that are up', async () => {
    const w = await setup()
    const r = await api('GET', '/admin/live', { cookie: w.admin })
    expect(r.data).toMatchObject({ total: 1, newest: w.server.short_id, silent: [], servers: [{ id: w.server.short_id, status: null, power: 'running', cpuPct: 50, memMiB: 2048, diskMiB: 1 }] })
  })

  test('servers that are off are left out, servers with a status stay in', async () => {
    const w = await setup('offline')
    expect((await api('GET', '/admin/live', { cookie: w.admin })).data.servers).toEqual([])
    await sql`update servers set status = 'suspended' where id = ${w.server.id}`
    expect((await api('GET', '/admin/live', { cookie: w.admin })).data.servers).toMatchObject([{ status: 'suspended' }])
    await sql`update servers set status = null, spec_dirty_at = now() where id = ${w.server.id}`
    expect((await api('GET', '/admin/live', { cookie: w.admin })).data.servers).toMatchObject([{ status: null, waiting: true }])
  })

  test('a node that does not answer is named instead of calling its servers off', async () => {
    const w = await setup()
    reply('GET /api/servers', () => {
      throw new Error('down')
    })
    const r = await api('GET', '/admin/live', { cookie: w.admin })
    expect(r.data).toMatchObject({ silent: [w.node], servers: [] })
    forgetLive()
    expect((await api('GET', '/admin/servers?live=1', { cookie: w.admin })).data.items[0].live.power).toBe('unknown')
  })

  test('the servers list asks the node once and only when told to', async () => {
    const w = await setup()
    expect((await api('GET', '/admin/servers', { cookie: w.admin })).data.items[0].live).toBeUndefined()
    expect(calls).toHaveLength(0)
    expect((await api('GET', '/admin/servers?live=1', { cookie: w.admin })).data.items[0].live).toMatchObject({ power: 'running', memMiB: 2048 })
    await api('GET', '/admin/servers?live=1', { cookie: w.admin })
    expect(calls.filter((c) => c.path === '/api/servers')).toHaveLength(1)
  })

  test('staff only read the problems of their own areas', async () => {
    const w = await setup('crashed')
    const u = await user({ username: 'helper' })
    const [role] = await sql`insert into admin_roles (name, permissions) values ('Overview', ${sql.array(['admin.overview'], 'TEXT')}) returning id::text`
    await sql`update users set admin_role_id = ${role.id} where id = ${u.id}`
    expect((await api('GET', '/admin/overview', { cookie: await signIn(u.id) })).data.problems).toEqual([])
    const mine = (await api('GET', '/admin/overview', { cookie: w.admin })).data.problems
    expect(mine.map((p: { id: string }) => p.id)).toContain(`crash:${w.server.short_id}`)
  })
})
