import { describe, expect, test } from 'bun:test'
import { sql } from '../src/lib/db'
import { api, signIn, user } from './helpers'

describe('the list', () => {
  async function crowd() {
    const boss = await user({ username: 'boss', admin: true })
    const [role] = await sql`insert into admin_roles (name, permissions) values ('Support', '{admin.users.read}') returning id::text`
    const sup = await user({ username: 'support' })
    await sql`update users set admin_role_id = ${role.id}, totp_secret = null, totp_enabled_at = now() where id = ${sup.id}`
    await user({ username: 'plain' })
    const held = await user({ username: 'held' })
    await sql`update users set suspended_at = now() where id = ${held.id}`
    await sql`insert into users (username, email, name) values ('guest', 'guest@example.com', 'guest')`
    return { role: role.id as string, sup, cookie: await signIn(boss.id) }
  }
  const names = (r: { data: { items: { username: string }[] } }) => r.data.items.map((u) => u.username).sort()

  test('filters on the server and counts each state', async () => {
    const { cookie, role } = await crowd()
    const all = await api('GET', '/admin/users', { cookie })
    expect(all.data.counts).toEqual({ active: 3, invited: 1, suspended: 1, staffWithoutTwoFactor: 1 })
    expect(names(await api('GET', '/admin/users?status=invited', { cookie }))).toEqual(['guest'])
    expect(names(await api('GET', '/admin/users?status=active', { cookie }))).toEqual(['boss', 'plain', 'support'])
    expect(names(await api('GET', `/admin/users?role=${role}`, { cookie }))).toEqual(['support'])
    expect(names(await api('GET', '/admin/users?role=staff', { cookie }))).toEqual(['boss', 'support'])
    expect(names(await api('GET', '/admin/users?role=none&status=suspended', { cookie }))).toEqual(['held'])
    expect(names(await api('GET', '/admin/users?twoFactor=on', { cookie }))).toEqual(['support'])
  })

  test('counts follow the search but not the chosen state', async () => {
    const { cookie } = await crowd()
    const r = await api('GET', '/admin/users?q=guest&status=active', { cookie })
    expect(r.data.items).toEqual([])
    expect(r.data.counts).toMatchObject({ active: 0, invited: 1, suspended: 0 })
  })

  test('later pages leave the counts out', async () => {
    const { cookie } = await crowd()
    const first = await api('GET', '/admin/users?limit=2', { cookie })
    const more = await api('GET', `/admin/users?limit=2&cursor=${first.data.next}`, { cookie })
    expect(more.data.counts).toBeUndefined()
    expect(more.data.items).toHaveLength(2)
  })

  test('one person can be read on their own', async () => {
    const { cookie, sup } = await crowd()
    expect((await api('GET', `/admin/users/${sup.id}`, { cookie })).data).toMatchObject({ username: 'support', adminRole: { name: 'Support' } })
    expect((await api('GET', '/admin/users/999999', { cookie })).status).toBe(404)
    expect((await api('GET', `/admin/users/${sup.id}`, { cookie: await signIn((await user()).id) })).status).toBe(403)
  })

  test('an invite without a username picks a free one, and a clash names its field', async () => {
    const { cookie } = await crowd()
    const r = await api('POST', '/admin/users', { cookie, body: { email: 'plain@elsewhere.example' } })
    expect(r.status).toBe(201)
    expect(r.data.user.username).not.toBe('plain')
    expect((await api('POST', '/admin/users', { cookie, body: { email: 'plain@elsewhere.example' } })).data.error.field).toBe('email')
    expect((await api('POST', '/admin/users', { cookie, body: { username: 'plain', email: 'new@elsewhere.example' } })).data.error.field).toBe('username')
  })
})
