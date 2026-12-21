import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { seal } from '../src/lib/crypto'
import { sql } from '../src/lib/db'
import { useMysql, type HostLogin } from '../src/lib/mysql'
import { resetLimits } from '../src/lib/ratelimit'
import { api, calls, reply, signIn, user, world } from './helpers'

const boss = async () => signIn((await user({ username: 'boss', admin: true })).id)
const tried: HostLogin[] = []

beforeEach(() => {
  resetLimits()
  tried.length = 0
  useMysql({
    async test(login) {
      tried.push(login)
      return login.password === 'right' ? { ok: true, engine: 'mariadb', version: '11.4.8-MariaDB', error: null } : { ok: false, engine: null, version: null, error: 'The database server refused the login this panel has for it.' }
    },
    async find() {
      return new Map()
    },
  })
})
afterEach(() => useMysql())

const host = { name: 'DB', host: 'db.internal', username: 'imperium', password: 'right' }

describe('database hosts', () => {
  test('are checked when added, tested again and shown without secrets', async () => {
    const w = await world()
    const cookie = await boss()
    const made = await api('POST', '/admin/database-hosts', { cookie, body: { ...host, locationId: '1', publicHost: 'db.example.com', tls: 'require', maxConnections: 20 } })
    expect(made.status).toBe(201)
    expect(made.data).toMatchObject({ name: 'DB', location: 'Falkenstein', nodeId: null, publicHost: 'db.example.com', tls: 'require', maxConnections: 20, engine: 'mariadb', version: '11.4.8-MariaDB', check: { ok: true, error: null }, password: { set: true } })
    const bad = await api('PATCH', `/admin/database-hosts/${made.data.id}`, { cookie, body: { password: 'wrong' } })
    expect(bad.data).toMatchObject({ location: 'Falkenstein', check: { ok: false }, maxConnections: 20 })
    expect(bad.data.check.error).toContain('refused the login')
    expect((await api('POST', `/admin/database-hosts/${made.data.id}/test`, { cookie })).data.ok).toBe(false)
    const node = await api('PATCH', `/admin/database-hosts/${made.data.id}`, { cookie, body: { nodeId: w.node } })
    expect(node.data).toMatchObject({ nodeId: w.node, locationId: null })
    const logs = JSON.stringify(await sql`select before, after from audit_log`)
    expect(logs).not.toMatch(/right|wrong/)
  })

  test('a new address needs the password again', async () => {
    await world()
    const cookie = await boss()
    const made = await api('POST', '/admin/database-hosts', { cookie, body: host })
    expect((await api('PATCH', `/admin/database-hosts/${made.data.id}`, { cookie, body: { host: 'evil.example' } })).data.error.field).toBe('password')
    expect((await api('PUT', '/admin/database-hosts', { cookie, body: { hosts: [{ id: made.data.id, name: 'DB', host: 'evil.example', username: 'imperium' }] } })).status).toBe(422)
    expect(tried.every((t) => t.host === 'db.internal')).toBe(true)
    expect((await api('PATCH', `/admin/database-hosts/${made.data.id}`, { cookie, body: { name: 'Main' } })).data).toMatchObject({ name: 'Main', check: { ok: true } })
  })

  test('details can be tried before saving', async () => {
    const cookie = await boss()
    expect((await api('POST', '/admin/database-hosts/test', { cookie, body: { ...host, tls: 'verify', ca: '-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----' } })).data).toMatchObject({ ok: true })
    expect(tried[0]).toMatchObject({ tls: 'verify', port: 3306 })
    expect((await api('POST', '/admin/database-hosts/test', { cookie, body: { ...host, ca: 'x' } })).data.error.field).toBe('ca')
    expect((await sql`select 1 from database_hosts`).length).toBe(0)
    const stranger = await signIn((await user()).id)
    expect((await api('POST', '/admin/database-hosts/test', { cookie: stranger, body: host })).status).toBe(403)
  })

  test('one with databases stays, one that is dead can be let go', async () => {
    const w = await world()
    const cookie = await boss()
    const { id } = (await api('POST', '/admin/database-hosts', { cookie, body: host })).data
    await sql`insert into server_databases (server_id, host_id, name, username, password_enc, state) values (${w.server.id}, ${id}, 's1_a', 'u1_a', ${await seal('x')}, 'ready')`
    expect((await api('DELETE', `/admin/database-hosts/${id}?force=1`, { cookie })).status).toBe(409)
    await sql`delete from server_databases`
    await sql`insert into database_removals (host_id, name, username, remote) values (${id}, 's1_a', 'u1_a', '%')`
    expect((await api('DELETE', `/admin/database-hosts/${id}`, { cookie })).status).toBe(409)
    expect((await api('DELETE', `/admin/database-hosts/${id}?force=1`, { cookie })).status).toBe(204)
  })
})

describe('mounts and locations, one at a time', () => {
  test('a mount reaches the servers it is for, and leaves them again', async () => {
    const w = await world()
    const cookie = await boss()
    const dirty = async () => (await sql`select spec_dirty_at is not null as d from servers`)[0].d as boolean
    const made = await api('POST', '/admin/mounts', { cookie, body: { name: 'Maps', source: '/srv/maps', target: '/mnt/maps', nodes: [w.node], templates: [w.template] } })
    expect(made.status).toBe(201)
    expect(await dirty()).toBe(true)
    await sql`update servers set spec_dirty_at = null`
    expect((await api('PATCH', `/admin/mounts/${made.data.id}`, { cookie, body: { nodes: [] } })).data).toMatchObject({ name: 'Maps', nodes: [], templates: [w.template] })
    expect(await dirty()).toBe(true)
    expect((await api('POST', '/admin/mounts', { cookie, body: { name: 'maps', source: '/srv/x', target: '/mnt/x' } })).data.error.field).toBe('name')
    expect((await api('POST', '/admin/mounts', { cookie, body: { name: 'bad', source: '/etc/imperium', target: '/mnt/x' } })).status).toBe(422)
    expect((await api('DELETE', `/admin/mounts/${made.data.id}`, { cookie })).status).toBe(204)
  })

  test('people pick the mounts that are offered to them', async () => {
    const w = await world()
    const cookie = await boss()
    const { id } = (await api('POST', '/admin/mounts', { cookie, body: { name: 'Maps', source: '/srv/maps', target: '/mnt/maps', userMountable: true, nodes: [w.node], templates: [w.template] } })).data
    const hidden = (await api('POST', '/admin/mounts', { cookie, body: { name: 'Hidden', source: '/srv/h', target: '/mnt/h', nodes: [w.node], templates: [w.template] } })).data.id
    expect((await api('GET', '/servers/smp00001/mounts', { cookie: w.cookie })).data.items).toMatchObject([{ id, name: 'Maps', on: false }])
    calls.length = 0
    expect((await api('PUT', `/servers/smp00001/mounts/${id}`, { cookie: w.cookie, body: { on: true } })).data).toMatchObject({ items: [{ on: true }], synced: true })
    expect((calls[0]!.body as { mounts: { target: string }[] }).mounts.map((m) => m.target)).toEqual(['/mnt/maps', '/mnt/h'])
    expect((await api('PUT', `/servers/smp00001/mounts/${hidden}`, { cookie: w.cookie, body: { on: true } })).status).toBe(404)
    expect(JSON.stringify((await api('GET', '/servers/smp00001/mounts', { cookie: w.cookie })).data)).not.toContain('/srv/maps')
  })

  test('locations', async () => {
    await world()
    const cookie = await boss()
    const made = await api('POST', '/admin/locations', { cookie, body: { short: 'HEL', name: 'Helsinki' } })
    expect(made.data).toMatchObject({ short: 'hel', name: 'Helsinki', country: '', nodes: 0 })
    expect((await api('POST', '/admin/locations', { cookie, body: { short: 'hel', name: 'X' } })).data.error.field).toBe('short')
    expect((await api('PATCH', `/admin/locations/${made.data.id}`, { cookie, body: { country: 'Finland' } })).data).toMatchObject({ short: 'hel', country: 'Finland' })
    expect((await api('DELETE', '/admin/locations/1', { cookie })).status).toBe(409)
    expect((await api('DELETE', `/admin/locations/${made.data.id}`, { cookie })).status).toBe(204)
  })
})

describe('nodes', () => {
  test('show what the machine says about itself', async () => {
    const w = await world()
    const cookie = await boss()
    await sql`update nodes set api_url = 'http://node.example.com:8080', facts = ${{ features: ['logs'], containerRuntime: false, host: { os: 'Ubuntu 24.04' }, sftp: { enabled: true, port: 2222 }, reported: { memoryMiB: 1000 } }}`
    const [n] = (await api('GET', '/admin/nodes', { cookie })).data
    expect(n).toMatchObject({ host: { os: 'Ubuntu 24.04' }, sftp: { port: 2222 }, containerRuntime: false, insecure: true, waiting: 0, reported: { memoryMiB: 1000 } })
    expect((await api('PATCH', `/admin/nodes/${w.node}`, { cookie, body: { sftpPort: 2023 } })).data).toMatchObject({ sftpPort: 2023, sftp: { port: 2023 } })
    reply('GET /api/system/logs', { lines: [{ at: 1766330000, level: 'warn', message: 'disk is slow' }] })
    expect((await api('GET', `/admin/nodes/${w.node}/logs?level=warn`, { cookie })).data.lines).toEqual([{ at: '2025-12-21T15:13:20.000Z', level: 'warn', message: 'disk is slow' }])
    await sql`update nodes set facts = '{}'`
    expect((await api('GET', `/admin/nodes/${w.node}/logs`, { cookie })).data.error.code).toBe('not_supported')
  })

  test('history is grouped, and a private address over http is fine', async () => {
    const w = await world()
    const cookie = await boss()
    await sql`insert into node_samples (node_id, at, cpu_pct, mem_used_mib, running) values (${w.node}, now() - interval '1 minute', 10, 100, 2), (${w.node}, now() - interval '30 hours', 90, 900, 5)`
    const h = (await api('GET', `/admin/nodes/${w.node}/history?range=24h`, { cookie })).data
    expect(h.points).toHaveLength(1)
    expect(h.points[0]).toMatchObject({ cpuPct: 10, memMiB: 100, running: 2, diskMiB: null })
    await sql`update nodes set api_url = 'http://10.0.0.5:8080'`
    expect((await api('GET', '/admin/nodes', { cookie })).data[0].insecure).toBe(false)
  })

  test('many ports get one alias, and only on their own node', async () => {
    const w = await world()
    const cookie = await boss()
    const [other] = await sql`insert into nodes (name, fqdn, memory_mib, disk_mib) values ('Other', 'other.example.com', 1, 1) returning id::text`
    await sql`insert into allocations (node_id, ip, port) values (${other.id}, '10.0.0.9', 25570)`
    await api('POST', `/admin/nodes/${w.node}/allocations`, { cookie, body: { ip: '10.0.0.1', ports: '25570-25572' } })
    const ids = (await sql`select id::text from allocations where port >= 25570`).map((r: { id: string }) => r.id)
    expect((await api('PATCH', `/admin/nodes/${w.node}/allocations`, { cookie, body: { ids, alias: 'play.example.com', note: 'EU' } })).data).toEqual({ changed: 3 })
    expect((await sql`select alias from allocations where node_id = ${other.id}`)[0].alias).toBe(null)
    expect((await api('PATCH', `/admin/nodes/${w.node}/allocations`, { cookie, body: { ids, alias: 'not a host' } })).status).toBe(422)
    expect((await api('PATCH', `/admin/nodes/${w.node}/allocations`, { cookie, body: { ids } })).status).toBe(422)
    expect((await api('GET', '/admin/resource-options', { cookie })).data.nodes).toContainEqual({ id: other.id, name: 'Other', mounts: null, allowed: null })
    await sql`update nodes set facts = ${{ features: ['mounts'], allowedMounts: ['/srv/maps'] }} where id = ${other.id}`
    expect((await api('GET', '/admin/resource-options', { cookie })).data.nodes).toContainEqual({ id: other.id, name: 'Other', mounts: true, allowed: ['/srv/maps'] })
  })

  test('a range of ports is removed except for the ones in use', async () => {
    const w = await world()
    const cookie = await boss()
    await api('POST', `/admin/nodes/${w.node}/allocations`, { cookie, body: { ip: '10.0.0.1', ports: '25560-25570', dedicated: true } })
    expect((await api('POST', `/admin/nodes/${w.node}/allocations/remove`, { cookie, body: { ports: '25560-25570' } })).data).toEqual({ removed: 10, inUse: 1 })
    expect((await sql`select port from allocations`).map((r: { port: number }) => r.port)).toEqual([25565])
    expect((await api('POST', `/admin/nodes/${w.node}/allocations/remove`, { cookie, body: {} })).status).toBe(422)
  })
})
