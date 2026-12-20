import { afterEach, describe, expect, test } from 'bun:test'
import { sql } from '../src/lib/db'
import { api, calls, reply, signIn, user, world } from './helpers'

async function admin() {
  const u = await user({ username: 'root', admin: true })
  return { ...u, cookie: await signIn(u.id) }
}

async function member(serverId: string, permissions: string[]) {
  const u = await user()
  await sql`insert into server_members (server_id, user_id, permissions) values (${serverId}, ${u.id}, ${permissions})`
  return { ...u, cookie: await signIn(u.id) }
}

async function ports(node: string, list: number[]) {
  for (const p of list) await sql`insert into allocations (node_id, ip, port) values (${node}, '10.0.0.1', ${p})`
}

const base = (w: { node: string; template: string }) => ({ name: 'New One', template: w.template, node: w.node, memory: 1024, disk: 2048 })

afterEach(() => {
  delete process.env.DOMAIN_ZONES
})

describe('create options', () => {
  test('a free primary port is used, a taken one is refused', async () => {
    const w = await world()
    const ad = await admin()
    await ports(w.node, [25566, 25570])
    const taken = await api('POST', '/servers', { cookie: ad.cookie, body: { ...base(w), port: 25565 } })
    expect(taken.status).toBe(422)
    expect(taken.data.error.field).toBe('port')
    const r = await api('POST', '/servers', { cookie: ad.cookie, body: { ...base(w), port: 25570 } })
    expect(r.status).toBe(201)
    expect(r.data.address).toBe('10.0.0.1:25570')
    expect((await api('POST', '/servers', { cookie: ad.cookie, body: { ...base(w), port: 'x' } })).status).toBe(422)
  })

  test('a subdomain can be claimed while creating', async () => {
    process.env.DOMAIN_ZONES = 'imperium.gg'
    const w = await world()
    const ad = await admin()
    await ports(w.node, [25566, 25567])
    const r = await api('POST', '/servers', { cookie: ad.cookie, body: { ...base(w), subdomain: 'castle' } })
    expect(r.status).toBe(201)
    const [sub] = await sql`select s.name, s.zone, v.name as server from subdomains s join servers v on v.id = s.server_id`
    expect(sub).toMatchObject({ name: 'castle', zone: 'imperium.gg', server: 'New One' })
    const again = await api('POST', '/servers', { cookie: ad.cookie, body: { ...base(w), name: 'Two', subdomain: { name: 'castle', zone: 'imperium.gg' } } })
    expect(again.status).toBe(409)
    expect((await sql`select count(*)::int as n from servers where name = 'Two'`)[0].n).toBe(0)
    const badName = await api('POST', '/servers', { cookie: ad.cookie, body: { ...base(w), name: 'Three', subdomain: 'a' } })
    expect(badName.status).toBe(422)
    expect(badName.data.error.field).toBe('subdomain')
  })
})

describe('server view', () => {
  test('children are listed with the parent', async () => {
    const w = await world()
    await sql`insert into allocations (node_id, ip, port) values (${w.node}, '10.0.0.1', 25599)`
    await sql`insert into servers (owner_id, node_id, template_id, parent_id, name, game, software, memory_mib, disk_mib, startup, image, short_id) values (${w.owner.id}, ${w.node}, ${w.template}, ${w.server.id}, 'Lobby', 'minecraft', 'paper', 1024, 1024, 'x', 'y', 'kid00001')`
    const r = await api('GET', '/servers/smp00001', { cookie: w.cookie })
    expect(r.data.children).toEqual([{ id: 'kid00001', name: 'Lobby' }])
    expect(r.data.parent).toBeNull()
    expect((await api('GET', '/servers/kid00001', { cookie: w.cookie })).data).toMatchObject({ parent: 'smp00001', children: [] })
  })

  test('live cards carry the last cpu and memory sample', async () => {
    const w = await world()
    reply(`GET /api/servers/${w.server.uuid}`, { state: 'running' })
    await sql`insert into usage_samples (server_id, at, cpu_pct, mem_mib) values (${w.server.id}, now() - interval '3 minutes', 10, 100), (${w.server.id}, now() - interval '1 minute', 42.5, 2048)`
    const list = await api('GET', '/servers?live=1', { cookie: w.cookie })
    expect(list.data[0]).toMatchObject({ power: 'running', cpuPct: 42.5, memMiB: 2048 })
    const plain = await api('GET', '/servers', { cookie: w.cookie })
    expect(plain.data[0]).toMatchObject({ cpuPct: null, memMiB: null })
    expect((await api('GET', '/servers/smp00001?live=1', { cookie: w.cookie })).data).toMatchObject({ cpuPct: 42.5, memMiB: 2048 })
  })

  test('stats fill players from the game query and survive a failed query', async () => {
    const w = await world()
    reply(`GET /api/servers/${w.server.uuid}`, { state: 'running', stats: {} })
    reply('POST /api/servers/.*/query', { online: true, players: 7 })
    expect((await api('GET', '/servers/smp00001/stats', { cookie: w.cookie })).data.players).toBe(7)
    reply('POST /api/servers/.*/query', () => {
      throw new Error('boom')
    })
    const r = await api('GET', '/servers/smp00001/stats', { cookie: w.cookie })
    expect(r.status).toBe(200)
    expect(r.data.players).toBeNull()
    reply(`GET /api/servers/${w.server.uuid}`, { state: 'offline' })
    const before = calls.length
    expect((await api('GET', '/servers/smp00001/stats', { cookie: w.cookie })).data.players).toBeNull()
    expect(calls.slice(before).some((c) => c.path.endsWith('/query'))).toBe(false)
  })
})

describe('settings', () => {
  test('auto update and crash restart are saved, crash restart pushes the spec', async () => {
    const w = await world()
    const r = await api('PATCH', '/servers/smp00001/settings', { cookie: w.cookie, body: { autoUpdate: true } })
    expect(r.data).toMatchObject({ autoUpdate: true, crashRestart: true })
    expect(calls.some((c) => c.method === 'PUT')).toBe(false)
    const r2 = await api('PATCH', '/servers/smp00001/settings', { cookie: w.cookie, body: { crashRestart: false } })
    expect(r2.data).toMatchObject({ autoUpdate: true, crashRestart: false, synced: true })
    const put = calls.find((c) => c.method === 'PUT' && c.path === `/api/servers/${w.server.uuid}`)!
    expect((put.body as any).crash.restart).toBe(false)
    expect((await api('GET', '/servers/smp00001', { cookie: w.cookie })).data).toMatchObject({ autoUpdate: true, crashRestart: false })
    expect((await api('PATCH', '/servers/smp00001/settings', { cookie: w.cookie, body: { autoUpdate: 'yes' } })).status).toBe(422)
  })

  test('sftp details use the node address and the sftp port fact', async () => {
    const w = await world()
    expect((await api('GET', '/servers/smp00001/sftp', { cookie: w.cookie })).data).toEqual({ host: 'fsn1.example.com', port: 2022, username: 'owner.smp00001' })
    await sql`update nodes set facts = ${{ sftp_port: 2222 }} where id = ${w.node}`
    expect((await api('GET', '/servers/smp00001/sftp', { cookie: w.cookie })).data.port).toBe(2222)
    const m = await member(w.server.id, ['files.read'])
    expect((await api('GET', '/servers/smp00001/sftp', { cookie: m.cookie })).status).toBe(403)
    const m2 = await member(w.server.id, ['files.sftp'])
    expect((await api('GET', '/servers/smp00001/sftp', { cookie: m2.cookie })).data.username).toBe(`${m2.username}.smp00001`)
    const stranger = await user()
    expect((await api('GET', '/servers/smp00001/sftp', { cookie: await signIn(stranger.id) })).status).toBe(404)
  })
})
