import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { seal } from '../src/lib/crypto'
import { sql } from '../src/lib/db'
import { clearRemovals, settleDatabases } from '../src/lib/databases'
import { ApiError } from '../src/lib/http'
import type { Found } from '../src/lib/mysql'
import { useMysql } from '../src/routes/settings/mysql'
import { api, signIn, user, world } from './helpers'

async function member(serverId: string, permissions: string[]) {
  const u = await user()
  await sql`insert into server_members (server_id, user_id, permissions) values (${serverId}, ${u.id}, ${permissions})`
  return { ...u, cookie: await signIn(u.id) }
}

async function setup(limit = 2) {
  const w = await world()
  await sql`update servers set database_limit = ${limit} where id = ${w.server.id}`
  const [h] = await sql`insert into database_hosts (name, host, port, username, password_enc, node_id) values ('Local', 'db.fsn1.example.com', 3306, 'root', ${await seal('rootpw')}, ${w.node}) returning id::text`
  return { ...w, host: h.id as string }
}

const there = new Map<string, Found>()
const ran: string[] = []

const fakeMysql = () =>
  useMysql({
    async create(host, name, username, password, remote) {
      ran.push(`create ${host} ${name} ${username}@${remote}`)
      there.set(name, { database: true, user: true })
    },
    async password(_h, username) {
      ran.push(`password ${username}`)
    },
    async change(_h, username, from, to, max) {
      ran.push(`change ${username} ${from} ${to} ${max}`)
    },
    async drop(_h, name) {
      ran.push(`drop ${name}`)
      there.delete(name)
    },
    async find(_h, list) {
      return new Map(list.map((a) => [a.name, there.get(a.name) ?? { database: false, user: false }]))
    },
  })

beforeEach(() => {
  there.clear()
  ran.length = 0
  fakeMysql()
})
afterEach(() => useMysql())

describe('databases', () => {
  test('create, list with password, rotate and delete', async () => {
    const w = await setup()
    const made: string[] = []
    useMysql({
      async create(host, name, username) {
        made.push(`create ${host} ${name} ${username}`)
      },
      async password(_h, username) {
        made.push(`password ${username}`)
      },
      async drop(_h, name) {
        made.push(`drop ${name}`)
      },
    })
    const r = await api('POST', '/servers/smp00001/databases', { cookie: w.cookie, body: { name: 'luckperms' } })
    expect(r.status).toBe(201)
    expect(r.data.name).toBe(`s${w.server.id}_luckperms`)
    expect(r.data.username).toMatch(new RegExp(`^u${w.server.id}_[a-z0-9]{10}$`))
    expect(r.data.password).toMatch(/^[A-Za-z0-9]{24}$/)
    expect(r.data).toMatchObject({ host: 'db.fsn1.example.com', port: 3306, remote: '%' })
    const [row] = await sql`select password_enc from server_databases`
    expect(Buffer.from(row.password_enc).toString()).not.toContain(r.data.password)
    const list = await api('GET', '/servers/smp00001/databases', { cookie: w.cookie })
    expect(list.data.items[0].password).toBe(r.data.password)
    expect(list.data).toMatchObject({ limit: 2, used: 1, prefix: `s${w.server.id}_` })
    const rot = await api('POST', `/servers/smp00001/databases/${r.data.id}/rotate`, { cookie: w.cookie })
    expect(rot.data.password).not.toBe(r.data.password)
    expect((await api('DELETE', `/servers/smp00001/databases/${r.data.id}`, { cookie: w.cookie })).status).toBe(204)
    expect(made).toEqual([`create ${w.host} s${w.server.id}_luckperms ${r.data.username}`, `password ${r.data.username}`, `drop s${w.server.id}_luckperms`])
    expect((await sql`select 1 from server_databases`).length).toBe(0)
  })

  test('the password is hidden without databases.view-password', async () => {
    const w = await setup()
    await api('POST', '/servers/smp00001/databases', { cookie: w.cookie, body: { name: 'shop' } })
    const m = await member(w.server.id, ['databases.read', 'databases.write'])
    const list = await api('GET', '/servers/smp00001/databases', { cookie: m.cookie })
    expect(list.status).toBe(200)
    expect(list.data.items[0].password).toBeNull()
    expect(list.data.canViewPassword).toBe(false)
    const made = await api('POST', '/servers/smp00001/databases', { cookie: m.cookie, body: { name: 'bank' } })
    expect(made.data.password).toBeNull()
    const v = await member(w.server.id, ['databases.read', 'databases.view-password'])
    expect((await api('GET', '/servers/smp00001/databases', { cookie: v.cookie })).data.items[0].password).toMatch(/^[A-Za-z0-9]{24}$/)
  })

  test('validation, limits and duplicates', async () => {
    const w = await setup(1)
    expect((await api('POST', '/servers/smp00001/databases', { cookie: w.cookie, body: { name: 'Bad Name!' } })).status).toBe(422)
    expect((await api('POST', '/servers/smp00001/databases', { cookie: w.cookie, body: { name: 'ok', remote: 'bad host' } })).status).toBe(422)
    expect((await api('POST', '/servers/smp00001/databases', { cookie: w.cookie, body: { name: 'one', remote: '203.0.113.4' } })).data.remote).toBe('203.0.113.4')
    const full = await api('POST', '/servers/smp00001/databases', { cookie: w.cookie, body: { name: 'two' } })
    expect(full.status).toBe(409)
    expect(full.data.error.message).toContain('all 1 databases')
    await sql`update servers set database_limit = 5`
    expect((await api('POST', '/servers/smp00001/databases', { cookie: w.cookie, body: { name: 'one' } })).status).toBe(409)
    await sql`update servers set database_limit = 0`
    expect((await api('POST', '/servers/smp00001/databases', { cookie: w.cookie, body: { name: 'three' } })).data.error.message).toContain('no databases')
  })

  test('picks a host on the node first, then a shared one, and respects max_databases', async () => {
    const w = await setup(5)
    const [shared] = await sql`insert into database_hosts (name, host, port, username, password_enc) values ('Shared', 'db.shared.example.com', 3306, 'root', ${await seal('x')}) returning id::text`
    await sql`update database_hosts set max_databases = 1 where id = ${w.host}`
    expect((await api('POST', '/servers/smp00001/databases', { cookie: w.cookie, body: { name: 'a' } })).data.host).toBe('db.fsn1.example.com')
    expect((await api('POST', '/servers/smp00001/databases', { cookie: w.cookie, body: { name: 'b' } })).data.host).toBe('db.shared.example.com')
    await sql`update database_hosts set max_databases = 1 where id = ${shared.id}`
    expect((await api('POST', '/servers/smp00001/databases', { cookie: w.cookie, body: { name: 'c' } })).status).toBe(409)
  })

  test('a failed create on the host rolls back', async () => {
    const w = await setup()
    useMysql({
      async create() {
        throw new ApiError(503, 'database_host_offline', 'The database server is not answering right now.')
      },
    })
    expect((await api('POST', '/servers/smp00001/databases', { cookie: w.cookie, body: { name: 'a' } })).status).toBe(503)
    expect((await sql`select 1 from server_databases`).length).toBe(0)
    expect((await sql`select name from database_removals`).map((r: { name: string }) => r.name)).toEqual([`s${w.server.id}_a`])
    fakeMysql()
    expect(await clearRemovals()).toBe(1)
    expect(ran).toEqual([])
    useMysql({
      async create() {
        throw new ApiError(409, 'database_exists', 'A database with that name is already on the database server.')
      },
    })
    expect((await api('POST', '/servers/smp00001/databases', { cookie: w.cookie, body: { name: 'b' } })).status).toBe(409)
    expect((await sql`select 1 from database_removals`).length).toBe(0)
  })

  test('a database without its user is left alone and not forgotten', async () => {
    const w = await setup()
    await sql`insert into database_removals (host_id, name, username, remote) values (${w.host}, 's1_a', 'u1_a', '%')`
    there.set('s1_a', { database: true, user: false })
    expect(await clearRemovals()).toBe(0)
    expect(ran).toEqual([])
    expect((await sql`select tries, error from database_removals`)[0]).toMatchObject({ tries: 1, error: expect.stringContaining('its user is not') })
  })

  test('permissions', async () => {
    const w = await setup()
    const r = await member(w.server.id, ['databases.read'])
    expect((await api('POST', '/servers/smp00001/databases', { cookie: r.cookie, body: { name: 'a' } })).status).toBe(403)
    const n = await member(w.server.id, ['console.read'])
    expect((await api('GET', '/servers/smp00001/databases', { cookie: n.cookie })).status).toBe(403)
    expect((await api('POST', '/servers/smp00001/databases/1/rotate', { cookie: w.cookie })).status).toBe(404)
  })
})

describe('databases that were never made', () => {
  const old = async (serverId: string, host: string, name: string) =>
    (await sql`insert into server_databases (server_id, host_id, name, username, password_enc) values (${serverId}, ${host}, ${name}, ${`u_${name}`}, ${await seal('abcdefghijkmnopqrstuvwxy')}) returning id::text`)[0].id as string

  test('are shown as not checked, then made with the login people already have', async () => {
    const w = await setup(5)
    await old(w.server.id, w.host, 's1_shop')
    const before = (await api('GET', '/servers/smp00001/databases', { cookie: w.cookie })).data.items[0]
    expect(before).toMatchObject({ state: 'unknown', ready: false })
    expect(before.message).toContain('not checked yet')
    expect((await api('POST', `/servers/smp00001/databases/${before.id}/rotate`, { cookie: w.cookie })).data.error.code).toBe('database_not_ready')
    expect(await settleDatabases()).toEqual({ ready: 0, made: 1, conflicts: 0, waiting: 0 })
    expect(ran).toEqual([`create ${w.host} s1_shop u_s1_shop@%`])
    const after = (await api('GET', '/servers/smp00001/databases', { cookie: w.cookie })).data.items[0]
    expect(after).toMatchObject({ state: 'ready', ready: true, message: null, password: before.password })
  })

  test('one that is there is only marked, half of one is left alone', async () => {
    const w = await setup(5)
    await old(w.server.id, w.host, 's1_a')
    const half = await old(w.server.id, w.host, 's1_b')
    there.set('s1_a', { database: true, user: true })
    there.set('s1_b', { database: true, user: false })
    expect(await settleDatabases()).toEqual({ ready: 1, made: 0, conflicts: 1, waiting: 0 })
    expect(ran).toEqual([])
    expect((await api('DELETE', `/servers/smp00001/databases/${half}`, { cookie: w.cookie })).data.error.code).toBe('database_conflict')
    expect(ran).toEqual([])
  })

  test('a host that is away says so and is asked again later', async () => {
    const w = await setup(5)
    await old(w.server.id, w.host, 's1_a')
    useMysql({
      async find() {
        throw new ApiError(503, 'database_host_offline', 'The database server is not answering right now.')
      },
    })
    expect(await settleDatabases()).toMatchObject({ waiting: 1 })
    expect((await api('GET', '/servers/smp00001/databases', { cookie: w.cookie })).data.items[0]).toMatchObject({ state: 'unknown', ready: false })
    expect(await settleDatabases()).toMatchObject({ waiting: 0 })
    expect(await settleDatabases(sql, { now: true })).toMatchObject({ waiting: 1 })
  })

  test('deleting one never drops a database that is not ours', async () => {
    const w = await setup(5)
    const id = await old(w.server.id, w.host, 's1_a')
    there.set('s1_a', { database: true, user: false })
    expect((await api('DELETE', `/servers/smp00001/databases/${id}`, { cookie: w.cookie })).status).toBe(204)
    expect(await clearRemovals()).toBe(0)
    expect(ran).toEqual([])
    expect((await sql`select error from database_removals`)[0].error).toContain('its user is not')
  })
})

describe('changes', () => {
  test('the allowed address is changed on the host, the connection limit only by admins', async () => {
    const w = await setup()
    const made = (await api('POST', '/servers/smp00001/databases', { cookie: w.cookie, body: { name: 'a' } })).data
    ran.length = 0
    const r = await api('PATCH', `/servers/smp00001/databases/${made.id}`, { cookie: w.cookie, body: { remote: '203.0.113.4' } })
    expect(r.data.remote).toBe('203.0.113.4')
    expect(ran).toEqual([`change ${made.username} % 203.0.113.4 0`])
    expect((await api('PATCH', `/servers/smp00001/databases/${made.id}`, { cookie: w.cookie, body: { maxConnections: 5 } })).status).toBe(422)
    const boss = await user({ admin: true })
    expect((await api('PATCH', `/servers/smp00001/databases/${made.id}`, { cookie: await signIn(boss.id), body: { maxConnections: 5 } })).data.maxConnections).toBe(5)
  })

  test('a failed change on the host keeps what the panel had', async () => {
    const w = await setup()
    const made = (await api('POST', '/servers/smp00001/databases', { cookie: w.cookie, body: { name: 'a' } })).data
    useMysql({
      async change() {
        throw new ApiError(503, 'database_host_offline', 'away')
      },
      async password() {
        throw new ApiError(503, 'database_host_offline', 'away')
      },
    })
    expect((await api('PATCH', `/servers/smp00001/databases/${made.id}`, { cookie: w.cookie, body: { remote: '10.0.0.1' } })).status).toBe(503)
    expect((await api('POST', `/servers/smp00001/databases/${made.id}/rotate`, { cookie: w.cookie })).status).toBe(503)
    expect((await api('GET', '/servers/smp00001/databases', { cookie: w.cookie })).data.items[0]).toMatchObject({ remote: '%', password: made.password })
  })

  test('hosts for the location are used when the node has none, other places never', async () => {
    const w = await setup()
    await sql`delete from database_hosts`
    const [other] = await sql`insert into locations (short, name) values ('hel', 'Helsinki') returning id`
    await sql`insert into database_hosts (name, host, username, password_enc, location_id) values ('Helsinki', 'db.hel.example.com', 'root', ${await seal('x')}, ${other.id})`
    expect((await api('POST', '/servers/smp00001/databases', { cookie: w.cookie, body: { name: 'a' } })).status).toBe(409)
    expect((await api('GET', '/servers/smp00001/databases', { cookie: w.cookie })).data.available).toBe(false)
    await sql`insert into database_hosts (name, host, public_host, public_port, username, password_enc, location_id) select 'Falkenstein', '10.0.0.9', 'db.example.com', 3307, 'root', ${await seal('x')}, location_id from nodes where id = ${w.node}`
    expect((await api('POST', '/servers/smp00001/databases', { cookie: w.cookie, body: { name: 'a' } })).data).toMatchObject({ host: 'db.example.com', port: 3307 })
  })
})

test('a linked FiveM database needs the right to see its password, and follows a new one', async () => {
  const w = await setup()
  await sql`insert into template_variables (template_id, env, name) values (${w.template}, 'MYSQL_CONNECTION_STRING', 'Database')`
  const made = (await api('POST', '/servers/smp00001/databases', { cookie: w.cookie, body: { name: 'qbox' } })).data
  const link = (cookie: string) => api('PUT', '/servers/smp00001/game-state/cfx', { cookie, body: { value: { fivem: { txadmin: false, database: made.name } } } })
  const stored = async () => (await sql`select value from server_variables`)[0]?.value as string | undefined
  const helper = await member(w.server.id, ['settings.game'])
  expect((await link(helper.cookie)).data.applied).toEqual({ txadmin: null, database: null })
  expect(await stored()).toBeUndefined()
  expect((await link(w.cookie)).data.applied.database).toBe('MYSQL_CONNECTION_STRING')
  expect(await stored()).toBe(`mysql://${made.username}:${made.password}@db.fsn1.example.com:3306/${made.name}?charset=utf8mb4`)
  const fresh = (await api('POST', `/servers/smp00001/databases/${made.id}/rotate`, { cookie: w.cookie })).data
  expect(await stored()).toContain(fresh.password)
})
