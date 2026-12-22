import { afterEach, describe, expect, test } from 'bun:test'
import { seal } from '../src/lib/crypto'
import { sql } from '../src/lib/db'
import { ApiError } from '../src/lib/http'
import { useMysql } from '../src/lib/mysql'
import { deliverSpecs } from '../src/lib/spec'
import { settledWork } from '../src/lib/work'
import { api, calls, reply, signIn, user, world } from './helpers'

afterEach(() => useMysql())

const boss = async () => signIn((await user({ username: 'boss', admin: true })).id)

async function staff(permissions: string[]) {
  const u = await user()
  const [r] = await sql`insert into admin_roles (name, permissions) values ('Support', ${sql.array(permissions, 'TEXT')}) returning id`
  await sql`update users set admin_role_id = ${r.id} where id = ${u.id}`
  return signIn(u.id)
}

const at = (path = '') => `/admin/servers/smp00001${path}`

describe('suspension', () => {
  test('waits for a node that is away and brings back what was there before', async () => {
    const w = await world()
    const cookie = await boss()
    await sql`update servers set status = 'install_failed'`
    let up = false
    const away = () => {
      if (!up) throw new ApiError(503, 'node_offline', 'away')
      return {}
    }
    reply('PUT /api/servers/.*', away)
    reply('POST /api/servers/.*/power', away)
    const r = await api('POST', at('/suspend'), { cookie, body: { reason: 'Unpaid' } })
    expect(r.data).toMatchObject({ status: 'suspended', synced: false, suspended: { reason: 'Unpaid', from: 'install_failed' }, sync: { waiting: true } })
    up = true
    calls.length = 0
    expect(await deliverSpecs(w.node)).toEqual({ sent: 1, left: 0 })
    expect(calls[0]!.body).toMatchObject({ suspended: true })
    expect((await api('POST', at('/power'), { cookie, body: { signal: 'start' } })).status).toBe(409)
    const back = await api('POST', at('/suspend'), { cookie, body: { suspended: false } })
    expect(back.data).toMatchObject({ status: 'install_failed', suspended: null, synced: true })
  })
})

describe('one server', () => {
  test('has everything on one page, and unknown stays unknown', async () => {
    await world()
    const cookie = await boss()
    reply('GET /api/servers', () => {
      throw new ApiError(503, 'node_offline', 'away')
    })
    const r = await api('GET', at(), { cookie })
    expect(r.data).toMatchObject({ id: 'smp00001', live: { power: 'unknown', players: null }, sync: { waiting: false }, transfers: [], task: null, pids: null, externalId: null })
  })

  test('shows how far a move is and which servers go with it', async () => {
    const w = await world()
    const cookie = await boss()
    await sql`insert into servers (owner_id, node_id, template_id, name, game, software, memory_mib, disk_mib, startup, image, short_id, parent_id) select owner_id, node_id, template_id, 'Lobby', game, software, 1, 1, 'x', 'y', 'lob00001', id from servers where short_id = 'smp00001'`
    expect((await api('GET', at(), { cookie })).data).toMatchObject({ move: null, tasks: [], splits: [{ id: 'lob00001', name: 'Lobby' }] })
    await sql`update servers set status = 'transferring' where short_id = 'smp00001'`
    reply('GET /api/servers/.*/transfer', () => ({ stage: 'sending', bytes: 2048 }))
    expect((await api('GET', at(), { cookie })).data.move).toEqual({ stage: 'sending', bytes: 2048 })
    reply('GET /api/servers/.*/transfer', () => ({ stage: 'sending', bytes: 0, progress: { bytes_done: 30, bytes_total: 40 } }))
    expect((await api('GET', at(), { cookie })).data.move).toEqual({ stage: 'sending', bytes: 0, pct: 75 })
    expect(w.node).toBeTruthy()
  })

  test('activity is there for staff who do not own the server', async () => {
    await world()
    const cookie = await staff(['admin.servers'])
    await sql`insert into activity (server_id, actor_kind, event) select id, 'daemon', 'server.installed' from servers where short_id = 'smp00001'`
    expect((await api('GET', at('/activity'), { cookie })).data).toMatchObject({ items: [{ event: 'server.installed', actor: { kind: 'daemon' } }], next: null })
  })

  test('the lookups give what making a server needs, without showing emails', async () => {
    const w = await world()
    const cookie = await staff(['admin.servers'])
    await sql`insert into allocations (node_id, ip, port, dedicated) values (${w.node}, '10.0.0.1', 25590, false), (${w.node}, '10.0.0.1', 25591, true)`
    const options = (q: string) => api('GET', `/admin/servers/options?${q}`, { cookie })
    expect((await options(`template=${w.template}`)).data.template).toMatchObject({ id: w.template, variables: expect.any(Array), images: expect.any(Array) })
    expect((await options(`node=${w.node}`)).data.ports.map((p: { port: number }) => p.port)).toEqual([25590, 25591])
    expect(Object.keys((await options('people=')).data.people[0]).sort()).toEqual(['id', 'name', 'username'])
    expect((await options('template=999999')).status).toBe(404)
  })

  test('description, external id and process limit can be changed', async () => {
    const w = await world()
    const cookie = await boss()
    const r = await api('PATCH', at(), { cookie, body: { description: 'Main', externalId: 'whmcs-12', pids: 512 } })
    expect(r.data).toMatchObject({ description: 'Main', externalId: 'whmcs-12', pids: 512, synced: true })
    expect((calls.at(-1)!.body as { limits: { pids: number } }).limits.pids).toBe(512)
    expect((await api('GET', '/admin/servers?q=whmcs-12', { cookie })).data.items).toHaveLength(1)
    await sql`insert into servers (owner_id, node_id, template_id, name, game, software, memory_mib, disk_mib, startup, image, short_id) values (${w.owner.id}, ${w.node}, ${w.template}, 'Other', 'rust', 'oxide', 1, 1, 'x', 'y', 'oth00001')`
    expect((await api('PATCH', '/admin/servers/oth00001', { cookie, body: { externalId: 'whmcs-12' } })).data.error.field).toBe('externalId')
  })

  test('reinstall stops a running server when asked', async () => {
    await world()
    const cookie = await boss()
    let state = 'running'
    reply('GET /api/servers/[0-9a-f-]+', () => ({ state }))
    reply('POST /api/servers/.*/reinstall', () => {
      if (state === 'running') throw new ApiError(409, 'daemon_error', 'stop the server before reinstalling it')
    })
    reply('POST /api/servers/.*/power', () => {
      state = 'offline'
      return { state }
    })
    expect((await api('POST', at('/reinstall'), { cookie })).data.error.code).toBe('server_running')
    expect((await api('POST', at('/reinstall'), { cookie, body: { stop: true } })).status).toBe(202)
    await settledWork()
    expect(calls.some((c) => c.path.endsWith('/reinstall'))).toBe(true)
    expect((await sql`select status from servers`)[0].status).toBe('installing')
  })

  test('staff with the servers right can do it, others and customers can not', async () => {
    const w = await world()
    const can = await staff(['admin.servers'])
    expect((await api('GET', '/admin/servers/options', { cookie: can })).data.nodes[0]).toMatchObject({ name: 'Falkenstein 1', freePorts: 0 })
    expect((await api('POST', at('/reinstall'), { cookie: can })).status).toBe(202)
    expect((await api('POST', at('/installed'), { cookie: can })).status).toBe(200)
    expect((await sql`select state from server_work`)[0].state).toBe('done')
    for (const [method, path] of [['DELETE', ''], ['POST', '/power'], ['POST', '/ports'], ['PUT', '/mounts'], ['POST', '/databases']] as const) expect((await api(method, at(path), { cookie: w.cookie, body: {} })).status).toBe(403)
    expect((await api('DELETE', at(), { cookie: can })).data).toEqual({ deleted: 1, waiting: 0 })
  })
})

describe('ports', () => {
  test('are added, renamed, made main and taken away', async () => {
    const w = await world()
    const cookie = await boss()
    const [a] = await sql`insert into allocations (node_id, ip, port, dedicated) values (${w.node}, '10.0.0.1', 25575, true) returning id::text`
    await sql`insert into allocations (node_id, ip, port) values (${w.node}, '10.0.0.1', 25580)`
    const first = await api('POST', at('/ports'), { cookie, body: { variable: 'QUERY_PORT' } })
    expect(first.data.items.map((p: { port: number }) => p.port)).toEqual([25565, 25580])
    const own = await api('POST', at('/ports'), { cookie, body: { allocation: a.id } })
    expect(own.data.items).toHaveLength(3)
    expect((await api('POST', at('/ports'), { cookie, body: { allocation: a.id } })).status).toBe(409)
    const main = await api('PATCH', at(`/ports/${a.id}`), { cookie, body: { primary: true } })
    expect(main.data.items[0]).toMatchObject({ port: 25575, primary: true })
    expect((await api('DELETE', at(`/ports/${a.id}`), { cookie })).status).toBe(409)
    expect((await api('DELETE', at(`/ports/${w.allocation}`), { cookie })).data.items.map((p: { port: number }) => p.port)).toEqual([25575, 25580])
  })

  test('a port held for a move is not handed out', async () => {
    const w = await world()
    const cookie = await boss()
    const [held] = await sql`insert into allocations (node_id, ip, port) values (${w.node}, '10.0.0.1', 25580) returning id::text`
    const [other] = await sql`insert into nodes (name, fqdn, memory_mib, disk_mib) values ('B', 'b.example.com', 1, 1) returning id`
    const [moving] = await sql`insert into servers (owner_id, node_id, template_id, name, game, software, memory_mib, disk_mib, startup, image, short_id) values (${w.owner.id}, ${other.id}, ${w.template}, 'Moving', 'rust', 'oxide', 1, 1, 'x', 'y', 'mov00001') returning id`
    await sql`insert into server_transfers (server_id, from_node, to_node, allocation_id) values (${moving.id}, ${other.id}, ${w.node}, ${held.id})`
    expect((await api('POST', at('/ports'), { cookie, body: { allocation: held.id } })).status).toBe(409)
    await sql`update servers set port_limit = 5`
    expect((await api('POST', '/servers/smp00001/network/ports', { cookie: w.cookie, body: {} })).status).toBe(409)
  })
})

describe('mounts and databases', () => {
  test('mounts are picked per server and only those of the node', async () => {
    const w = await world()
    const cookie = await boss()
    const [m] = await sql`insert into mounts (name, source, target, user_mountable) values ('maps', '/srv/maps', '/mnt/maps', true) returning id::text`
    expect((await api('PUT', at('/mounts'), { cookie, body: { mounts: [m.id] } })).status).toBe(422)
    await sql`insert into mount_nodes (mount_id, node_id) values (${m.id}, ${w.node})`
    const r = await api('PUT', at('/mounts'), { cookie, body: { mounts: [m.id] } })
    expect(r.data.items).toMatchObject([{ name: 'maps', picked: true, always: false }])
    expect((calls.at(-1)!.body as { mounts: unknown[] }).mounts).toEqual([{ source: '/srv/maps', target: '/mnt/maps', read_only: true }])
  })

  test('databases go past the plan, never show the password, and can be dropped later', async () => {
    const w = await world()
    const cookie = await boss()
    await sql`insert into database_hosts (name, host, username, password_enc, node_id) values ('a', 'db.example.com', 'root', ${await seal('x')}, ${w.node})`
    useMysql({
      async create() {},
      async drop() {
        throw new ApiError(503, 'database_host_offline', 'away')
      },
    })
    const made = await api('POST', at('/databases'), { cookie, body: { name: 'shop' } })
    expect(made.data).toMatchObject({ name: `s${w.server.id}_shop`, password: null, state: 'ready' })
    expect((await api('DELETE', at(`/databases/${made.data.id}`), { cookie })).status).toBe(503)
    expect((await api('DELETE', at(`/databases/${made.data.id}?force=1`), { cookie })).data).toEqual({ queued: true })
    expect((await sql`select 1 from database_removals`).length).toBe(1)
    const logs = await sql`select after from audit_log where action like 'servers.database%'`
    expect(JSON.stringify(logs)).not.toMatch(/password/)
  })
})
