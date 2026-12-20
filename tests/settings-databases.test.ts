import { afterEach, describe, expect, test } from 'bun:test'
import { seal } from '../src/lib/crypto'
import { sql } from '../src/lib/db'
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
    expect(r.data.username).toMatch(new RegExp(`^u${w.server.id}_[a-z0-9]{6}$`))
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
        throw new Error('mysql down')
      },
      async password() {},
      async drop() {},
    })
    expect((await api('POST', '/servers/smp00001/databases', { cookie: w.cookie, body: { name: 'a' } })).status).toBe(500)
    expect((await sql`select 1 from server_databases`).length).toBe(0)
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
