import { describe, expect, test } from 'bun:test'
import { adminPermissions, holdsAdmin, includesRight, rightsIn, type AdminPermission } from '../contract/permissions'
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

  test('every admin route opens with its right and stays shut when only the others are held', async () => {
    for (const need of [...new Set(routes.filter((r) => r.perm?.startsWith('admin.')).map((r) => r.perm as AdminPermission))]) {
      const rest = adminPermissions.filter((p) => !includesRight(p, need) && p !== rightsIn(need).at(-1))
      expect(holdsAdmin(rest, need), need).toBe(false)
      const s = await staff([need], `Role ${need}`)
      const other = await staff(rest, `Not ${need}`)
      for (const r of routes.filter((x) => x.perm === need)) {
        const no = await api(r.method, r.path.replace(/:[a-zA-Z]+/g, '1'), { cookie: other.cookie, body: r.method === 'GET' ? undefined : {} })
        expect(no.status, `without ${need} ${r.method} ${r.path}`).toBe(403)
        if (r.method !== 'GET' || r.path.includes(':')) continue
        expect((await api('GET', r.path, { cookie: s.cookie })).status, `${need} ${r.path}`).not.toBe(403)
      }
    }
  }, 120_000)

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

describe('roles with a part of an area', () => {
  const PATCH_NAME = { name: 'Renamed' }

  test('support staff look at servers without changing anything', async () => {
    const w = await world()
    const s = await staff(['admin.servers.read'])
    const at = `/admin/servers/${w.server.short_id}`
    for (const path of ['/admin/servers', '/admin/servers/options', at, `${at}/ports`, `${at}/databases`, `${at}/variables`, `${at}/activity`]) expect((await api('GET', path, { cookie: s.cookie })).status, path).toBe(200)
    for (const [method, path, body] of [['PATCH', at, PATCH_NAME], ['POST', `${at}/power`, { action: 'start' }], ['POST', `${at}/suspend`, {}], ['POST', `${at}/reinstall`, {}], ['DELETE', at, {}], ['PUT', `${at}/variables`, { variables: {} }], ['POST', `${at}/transfer`, { node: w.node }]] as const) {
      expect((await api(method, path, { cookie: s.cookie, body })).status, `${method} ${path}`).toBe(403)
    }
    const [row] = await sql`select name from servers where id = ${w.server.id}`
    expect(row.name).toBe('Survival SMP')
  })

  test('hides secrets in the variables from people who only look', async () => {
    const w = await world()
    const [v] = await sql`insert into template_variables (template_id, env, name, user_viewable) values (${w.template}, 'RCON_PASSWORD', 'RCON password', true) returning id`
    const [m] = await sql`insert into template_variables (template_id, env, name, user_viewable) values (${w.template}, 'MAX_PLAYERS', 'Slots', true) returning id`
    await sql`insert into server_variables (server_id, variable_id, value) values (${w.server.id}, ${v.id}, 'hunter2'), (${w.server.id}, ${m.id}, '20')`
    const path = `/admin/servers/${w.server.short_id}/variables`
    const look = (await api('GET', path, { cookie: (await staff(['admin.servers.read'], 'Look')).cookie })).data.variables
    expect(look.find((x: { env: string }) => x.env === 'RCON_PASSWORD')).toMatchObject({ value: '', hidden: true })
    expect(look.find((x: { env: string }) => x.env === 'MAX_PLAYERS').value).toBe('20')
    const edit = (await api('GET', path, { cookie: (await staff(['admin.servers.edit'], 'Edit')).cookie })).data.variables
    expect(edit.find((x: { env: string }) => x.env === 'RCON_PASSWORD').value).toBe('hunter2')
  })

  test('changing a server does not let someone take it over', async () => {
    const w = await world()
    const s = await staff(['admin.servers.edit'], 'Edit')
    const at = `/admin/servers/${w.server.short_id}`
    expect((await api('PATCH', at, { cookie: s.cookie, body: { description: 'Moved ticket 4' } })).status).toBe(200)
    expect((await api('PATCH', at, { cookie: s.cookie, body: { ownerId: s.user.id } })).status).toBe(403)
    const all = await staff(['admin.servers'], 'All of it')
    expect((await api('PATCH', at, { cookie: all.cookie, body: { ownerId: all.user.id } })).status).toBe(200)
  })

  test('changing people does not include their sign-in', async () => {
    const s = await staff(['admin.users.edit'], 'Desk')
    const p = await user({ username: 'plain' })
    expect((await api('PATCH', `/admin/users/${p.id}`, { cookie: s.cookie, body: { note: 'Called twice' } })).status).toBe(200)
    expect((await api('PATCH', `/admin/users/${p.id}`, { cookie: s.cookie, body: { email: 'mine@example.com' } })).status).toBe(403)
    expect((await api('POST', `/admin/users/${p.id}/reset`, { cookie: s.cookie })).status).toBe(403)
    expect((await api('DELETE', `/admin/users/${p.id}`, { cookie: s.cookie })).status).toBe(403)
    const helper = await staff(['admin.users.access'], 'Helper')
    expect((await api('DELETE', `/admin/users/${p.id}/sessions`, { cookie: helper.cookie })).status).toBe(200)
  })

  test('adding storage does not allow removing one through the same call', async () => {
    const s = await staff(['admin.resources.edit'], 'Storage')
    const made = await api('PUT', '/admin/backup-destinations', { cookie: s.cookie, body: { destinations: [{ name: 'Local', kind: 'local' }] } })
    expect(made.status).toBe(200)
    expect((await api('PUT', '/admin/backup-destinations', { cookie: s.cookie, body: { destinations: [] } })).status).toBe(403)
  })

  test('a role saved with a part also gets the right to look', async () => {
    const a = await boss()
    const r = await api('POST', '/admin/roles', { cookie: a.cookie, body: { name: 'Power', permissions: ['admin.servers.power'] } })
    expect(r.data.permissions).toEqual(['admin.servers.read', 'admin.servers.power'])
  })
})
