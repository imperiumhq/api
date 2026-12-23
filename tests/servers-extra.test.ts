import { afterEach, describe, expect, test } from 'bun:test'
import { sql } from '../src/lib/db'
import { fakeCloudflare } from './cloudflare-kit'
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
  delete process.env.CLOUDFLARE_TOKEN
})

describe('create options', () => {
  test('two servers made at once never take more than the node has', async () => {
    const w = await world()
    const ad = await admin()
    await ports(w.node, [25566, 25567, 25568, 25569])
    await sql`update nodes set memory_over = 0, disk_over = 0, disk_mib = 1000000, memory_mib = (select sum(memory_mib) from servers) + 1500 where id = ${w.node}`
    const made = await Promise.all([1, 2, 3, 4].map((i) => api('POST', '/servers', { cookie: ad.cookie, body: { ...base(w), name: `Race ${i}` } })))
    expect(made.map((r) => r.status).sort()).toEqual([201, 422, 422, 422])
  })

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
    process.env.CLOUDFLARE_TOKEN = 'token'
    fakeCloudflare()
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
    reply('GET /api/servers', [{ uuid: w.server.uuid, state: 'running' }])
    await sql`insert into usage_samples (server_id, at, cpu_pct, mem_mib) values (${w.server.id}, now() - interval '3 minutes', 10, 100), (${w.server.id}, now() - interval '1 minute', 42.5, 2048)`
    const list = await api('GET', '/servers?live=1', { cookie: w.cookie })
    expect(list.data[0]).toMatchObject({ power: 'running', cpuPct: 42.5, memMiB: 2048 })
    const plain = await api('GET', '/servers', { cookie: w.cookie })
    expect(plain.data[0]).toMatchObject({ cpuPct: null, memMiB: null })
    expect((await api('GET', '/servers/smp00001?live=1', { cookie: w.cookie })).data).toMatchObject({ cpuPct: 42.5, memMiB: 2048 })
  })

  test('a node is asked once for its whole list when several servers live on it', async () => {
    const w = await world()
    for (let i = 0; i < 4; i++)
      await sql`insert into servers (owner_id, node_id, template_id, name, game, software, memory_mib, disk_mib, startup, image, short_id) values (${w.owner.id}, ${w.node}, ${w.template}, ${`Extra ${i}`}, 'minecraft', 'paper', 1024, 1024, 'x', 'y', ${`extra00${i}`})`
    const rows = await sql`select uuid::text, name from servers order by id`
    reply('GET /api/servers', rows.map((r: { uuid: string; name: string }) => ({ uuid: r.uuid, state: r.name === 'Extra 1' ? 'offline' : 'running' })))
    const list = await api('GET', '/servers?live=1', { cookie: w.cookie })
    expect(calls.map((c) => c.path)).toEqual(['/api/servers'])
    expect(Object.fromEntries(list.data.map((s: { name: string; power: string }) => [s.name, s.power]))).toEqual({ 'Survival SMP': 'running', 'Extra 0': 'running', 'Extra 1': 'offline', 'Extra 2': 'running', 'Extra 3': 'running' })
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
    expect((await api('GET', '/servers/smp00001/sftp', { cookie: w.cookie })).data).toEqual({ host: 'fsn1.example.com', port: 2022, username: 'owner.smp00001', fingerprint: null, ready: true, message: null, passwords: true })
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

describe('admin create form', () => {
  async function staff(perms: string[]) {
    const u = await user()
    const [role] = await sql`insert into admin_roles (name, permissions) values (${`role-${u.id}`}, ${perms}) returning id::text`
    await sql`update users set admin_role_id = ${role.id} where id = ${u.id}`
    return { ...u, cookie: await signIn(u.id) }
  }

  async function free(node: string, list: number[]) {
    const out: string[] = []
    for (const p of list) out.push((await sql`insert into allocations (node_id, ip, port) values (${node}, '10.0.0.1', ${p}) returning id::text`)[0].id)
    return out
  }

  test('admins set the owner, ports, startup and limits in one go', async () => {
    const w = await world()
    const ad = await admin()
    const [main, one, two] = await free(w.node, [25570, 25571, 25572])
    const r = await api('POST', '/servers', {
      cookie: ad.cookie,
      body: { ...base(w), owner: 'owner@example.com', allocation: main, allocations: [one, two], startup: 'java -Xmx{{SERVER_MEMORY}}M -jar custom.jar', threads: '0-3', ioWeight: 700, oomKiller: true, swap: -1, cpu: 150, databases: 2, backups: 3, ports: 4, start: true },
    })
    expect(r.status).toBe(201)
    expect(r.data.address).toBe('10.0.0.1:25570')
    const [s] = await sql`select id::text, short_id, owner_id::text, startup, threads, io_weight, oom_killer, swap_mib, cpu_pct, database_limit, backup_limit, port_limit, start_on_install from servers where name = 'New One'`
    expect(s).toMatchObject({ owner_id: w.owner.id, startup: 'java -Xmx{{SERVER_MEMORY}}M -jar custom.jar', threads: '0-3', io_weight: 700, oom_killer: true, swap_mib: -1, cpu_pct: 150, database_limit: 2, backup_limit: 3, port_limit: 4, start_on_install: true })
    const ports = (await sql`select port from allocations where server_id = ${s.id} order by port`).map((x: { port: number }) => x.port)
    expect(ports).toEqual([25570, 25571, 25572])
    const spec = calls.find((c) => c.path === '/api/servers')!.body as { ports: { port: number }[]; startup: string }
    expect(spec.ports.map((p) => p.port)).toEqual([25570, 25571, 25572])
    expect(spec.startup).toBe('java -Xmx1024M -jar custom.jar')
    const [log] = await sql`select action, target, after from audit_log where action = 'servers.create'`
    expect(log).toMatchObject({ action: 'servers.create', target: s.short_id })
    expect(log.after).toMatchObject({ owner_id: w.owner.id, extra_ports: 2, start: true })
  })

  test('the owner can be picked by id or username, an unknown one is refused', async () => {
    const w = await world()
    const ad = await admin()
    await free(w.node, [25570, 25571])
    expect((await api('POST', '/servers', { cookie: ad.cookie, body: { ...base(w), owner: w.owner.id } })).status).toBe(201)
    expect((await api('POST', '/servers', { cookie: ad.cookie, body: { ...base(w), name: 'Two', owner: 'owner' } })).status).toBe(201)
    expect((await sql`select count(*)::int as n from servers where owner_id = ${w.owner.id}`)[0].n).toBe(3)
    const r = await api('POST', '/servers', { cookie: ad.cookie, body: { ...base(w), name: 'Three', owner: 'nobody@example.com' } })
    expect(r.status).toBe(422)
    expect(r.data.error.field).toBe('owner')
  })

  test('taken, foreign or doubled ports are refused and nothing is kept', async () => {
    const w = await world()
    const ad = await admin()
    const [main, one] = await free(w.node, [25570, 25571])
    const other = await sql`insert into nodes (name, fqdn, memory_mib, disk_mib, api_url) values ('Other', 'o.example.com', 65536, 65536, 'http://fake2') returning id::text`
    const [far] = await free(other[0].id, [30000])
    const taken = await api('POST', '/servers', { cookie: ad.cookie, body: { ...base(w), allocation: w.allocation } })
    expect(taken.status).toBe(422)
    expect(taken.data.error.field).toBe('allocation')
    const foreign = await api('POST', '/servers', { cookie: ad.cookie, body: { ...base(w), allocation: main, allocations: [far] } })
    expect(foreign.status).toBe(422)
    expect(foreign.data.error.field).toBe('allocations')
    const twice = await api('POST', '/servers', { cookie: ad.cookie, body: { ...base(w), allocation: main, allocations: [main] } })
    expect(twice.data.error.field).toBe('allocations')
    const both = await api('POST', '/servers', { cookie: ad.cookie, body: { ...base(w), allocation: main, port: 25571 } })
    expect(both.data.error.field).toBe('allocation')
    const threads = await api('POST', '/servers', { cookie: ad.cookie, body: { ...base(w), threads: 'all of them' } })
    expect(threads.data.error.field).toBe('threads')
    const io = await api('POST', '/servers', { cookie: ad.cookie, body: { ...base(w), ioWeight: 5 } })
    expect(io.data.error.field).toBe('ioWeight')
    expect((await sql`select count(*)::int as n from servers`)[0].n).toBe(1)
    expect((await sql`select count(*)::int as n from allocations where id::text = any(${[main, one]}) and server_id is not null`)[0].n).toBe(0)
  })

  test('the servers admin area can create for others, other staff and users cannot', async () => {
    const w = await world()
    await free(w.node, [25570, 25571])
    const ops = await staff(['admin.servers'])
    const r = await api('POST', '/servers', { cookie: ops.cookie, body: { ...base(w), owner: w.owner.id, startup: 'java -jar x.jar' } })
    expect(r.status).toBe(201)
    expect((await sql`select count(*)::int as n from audit_log where action = 'servers.create' and actor_id = ${ops.id}`)[0].n).toBe(1)
    const support = await staff(['admin.users'])
    expect((await api('POST', '/servers', { cookie: support.cookie, body: { ...base(w), name: 'Nope', owner: w.owner.id } })).status).toBe(403)
    await sql`insert into panel_settings (key, value) values ('creation', '"anyone"'::jsonb)`
    for (const extra of [{ owner: w.owner.id }, { startup: 'x' }, { allocations: [] }, { threads: '0' }, { ioWeight: 100 }, { oomKiller: true }, { pids: 100 }, { externalId: 'x' }]) {
      const res = await api('POST', '/servers', { cookie: support.cookie, body: { ...base(w), name: 'Nope', ...extra } })
      expect(res.status).toBe(403)
    }
    expect((await sql`select count(*)::int as n from servers where name = 'Nope'`)[0].n).toBe(0)
    const plain = await api('POST', '/servers', { cookie: support.cookie, body: { ...base(w), name: 'Mine' } })
    expect(plain.status).toBe(201)
    expect((await sql`select count(*)::int as n from audit_log where action = 'servers.create' and actor_id = ${support.id}`)[0].n).toBe(0)
  })
})
