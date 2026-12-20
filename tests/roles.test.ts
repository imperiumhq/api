import { describe, expect, test } from 'bun:test'
import { routes } from '../contract/routes'
import { sql } from '../src/lib/db'
import { api, signIn, user, world } from './helpers'

async function boss() {
  const u = await user({ username: `boss${Math.random().toString(36).slice(2, 7)}`, admin: true })
  return { ...u, cookie: await signIn(u.id) }
}

async function staff(perms: string[], name = 'Support') {
  const a = await boss()
  const role = await api('POST', '/admin/roles', { cookie: a.cookie, body: { name, permissions: perms } })
  const u = await user({ username: `s${Math.random().toString(36).slice(2, 7)}` })
  await api('PUT', `/admin/users/${u.id}/role`, { cookie: a.cookie, body: { role: role.data.id } })
  return { boss: a, role: role.data, user: u, cookie: await signIn(u.id) }
}

describe('roles editor', () => {
  test('make, list, change and delete a role without any license', async () => {
    const a = await boss()
    const made = await api('POST', '/admin/roles', { cookie: a.cookie, body: { name: 'Support', description: 'Handles tickets', permissions: ['admin.users', 'admin.overview', 'admin.users'] } })
    expect(made.status).toBe(201)
    expect(made.data).toMatchObject({ name: 'Support', description: 'Handles tickets', permissions: ['admin.overview', 'admin.users'], members: 0 })
    const list = await api('GET', '/admin/roles', { cookie: a.cookie })
    expect(list.data.map((r: { name: string }) => r.name)).toEqual(['Support'])
    const changed = await api('PUT', `/admin/roles/${made.data.id}`, { cookie: a.cookie, body: { permissions: ['admin.servers'] } })
    expect(changed.data.permissions).toEqual(['admin.servers'])
    expect(changed.data.name).toBe('Support')
    expect((await api('DELETE', `/admin/roles/${made.data.id}`, { cookie: a.cookie })).status).toBe(204)
    const log = await sql`select action from audit_log order by id`
    expect(log.map((l: { action: string }) => l.action)).toEqual(['roles.create', 'roles.update', 'roles.delete'])
  })

  test('rejects unknown permissions, duplicate names and deleting a role in use', async () => {
    const a = await boss()
    const bad = await api('POST', '/admin/roles', { cookie: a.cookie, body: { name: 'X', permissions: ['admin.everything'] } })
    expect(bad.status).toBe(422)
    expect(bad.data.error.field).toBe('permissions')
    await api('POST', '/admin/roles', { cookie: a.cookie, body: { name: 'Mods' } })
    expect((await api('POST', '/admin/roles', { cookie: a.cookie, body: { name: 'mods' } })).status).toBe(409)
    const s = await staff(['admin.users'])
    const del = await api('DELETE', `/admin/roles/${s.role.id}`, { cookie: s.boss.cookie })
    expect(del.status).toBe(409)
  })

  test('only full admins manage roles', async () => {
    const s = await staff(['admin.users', 'admin.settings'])
    expect((await api('GET', '/admin/roles', { cookie: s.cookie })).status).toBe(403)
    expect((await api('POST', '/admin/roles', { cookie: s.cookie, body: { name: 'Root', permissions: ['admin.settings'] } })).status).toBe(403)
    expect((await api('PUT', `/admin/users/${s.user.id}/role`, { cookie: s.cookie, body: { role: null } })).status).toBe(403)
  })
})

describe('role holders', () => {
  test('reach only the areas their role lists', async () => {
    await world()
    const s = await staff(['admin.users', 'admin.overview'])
    expect((await api('GET', '/admin/users', { cookie: s.cookie })).status).toBe(200)
    expect((await api('GET', '/admin/overview', { cookie: s.cookie })).status).toBe(200)
    expect((await api('GET', '/admin/nodes', { cookie: s.cookie })).status).toBe(403)
    expect((await api('GET', '/admin/settings', { cookie: s.cookie })).status).toBe(403)
    expect((await api('GET', '/admin/servers', { cookie: s.cookie })).status).toBe(403)
    expect((await api('GET', '/admin/license', { cookie: s.cookie })).status).toBe(403)
  })

  test('every admin area route opens with its permission and stays shut without it', async () => {
    const areas = [...new Set(routes.filter((r) => r.perm?.startsWith('admin.')).map((r) => r.perm!))]
    for (const area of areas) {
      const s = await staff([area], `Role ${area}`)
      const other = await staff(areas.filter((x) => x !== area), `Not ${area}`)
      for (const r of routes.filter((x) => x.perm === area && x.method === 'GET' && !x.path.includes(':'))) {
        const ok = await api('GET', r.path, { cookie: s.cookie })
        expect(ok.status, `${area} ${r.path}`).not.toBe(403)
        const no = await api('GET', r.path, { cookie: other.cookie })
        expect(no.status, `without ${area} ${r.path}`).toBe(403)
      }
    }
  })

  test('changes to the role apply on the next request', async () => {
    const s = await staff(['admin.users'])
    expect((await api('GET', '/admin/nodes', { cookie: s.cookie })).status).toBe(403)
    await api('PUT', `/admin/roles/${s.role.id}`, { cookie: s.boss.cookie, body: { permissions: ['admin.nodes'] } })
    expect((await api('GET', '/admin/nodes', { cookie: s.cookie })).status).toBe(200)
    expect((await api('GET', '/admin/users', { cookie: s.cookie })).status).toBe(403)
    await api('PUT', `/admin/users/${s.user.id}/role`, { cookie: s.boss.cookie, body: { role: null } })
    expect((await api('GET', '/admin/nodes', { cookie: s.cookie })).status).toBe(403)
  })

  test('see their role on /me and in the user list', async () => {
    const s = await staff(['admin.users'])
    const me = await api('GET', '/me', { cookie: s.cookie })
    expect(me.data.adminRole).toEqual({ id: s.role.id, name: 'Support', permissions: ['admin.users'] })
    expect(me.data.admin).toBe(false)
    const list = await api('GET', '/admin/users', { cookie: s.boss.cookie })
    expect(list.data.items.find((u: { id: string }) => u.id === s.user.id).adminRole).toEqual({ id: s.role.id, name: 'Support' })
    expect((await api('GET', '/me', { cookie: s.boss.cookie })).data.adminRole).toBeNull()
  })

  test('cannot make admins or touch admins and other staff', async () => {
    const s = await staff(['admin.users'])
    const plain = await user({ username: 'plain' })
    const mk = await api('POST', '/admin/users', { cookie: s.cookie, body: { username: 'newboss', email: 'nb@example.com', admin: true, password: 'long password' } })
    expect(mk.status).toBe(403)
    expect((await api('PATCH', `/admin/users/${plain.id}`, { cookie: s.cookie, body: { admin: true } })).status).toBe(403)
    expect((await api('PATCH', `/admin/users/${s.boss.id}`, { cookie: s.cookie, body: { suspended: true } })).status).toBe(403)
    expect((await api('DELETE', `/admin/users/${s.boss.id}`, { cookie: s.cookie })).status).toBe(403)
    expect((await api('DELETE', `/admin/users/${s.boss.id}/sessions`, { cookie: s.cookie })).status).toBe(403)
    const ok = await api('PATCH', `/admin/users/${plain.id}`, { cookie: s.cookie, body: { name: 'Plain Person' } })
    expect(ok.status).toBe(200)
    const [row] = await sql`select actor_id::text from audit_log where action = 'users.update'`
    expect(row.actor_id).toBe(s.user.id)
  })
})
