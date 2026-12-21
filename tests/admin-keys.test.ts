import { describe, expect, test } from 'bun:test'
import { adminPermissions, allPermissions, includesRight } from '../contract/permissions'
import { routes } from '../contract/routes'
import { hash } from '../src/lib/crypto'
import { sql } from '../src/lib/db'
import { api, user, world } from './helpers'

const adminRoutes = routes.filter((r) => r.path.startsWith('/admin/'))
const fill = (path: string) => path.replace(/:[a-zA-Z]+/g, '1')

async function key(userId: string, scopes: string[]) {
  const prefix = `imp_${Math.random().toString(36).slice(2, 10)}`
  await sql`insert into api_keys (user_id, name, prefix, secret_hash, scopes) values (${userId}, 'key', ${prefix}, ${hash('s3cret')}, ${sql.array(scopes, 'TEXT')})`
  return { authorization: `Bearer ${prefix}.s3cret` }
}

const boss = () => user({ username: 'boss', admin: true })
const send = (r: { method: string; path: string }, headers: Record<string, string>) => api(r.method, fill(r.path), { headers, body: r.method === 'GET' || r.method === 'DELETE' ? undefined : {} })

describe("an admin's API key", () => {
  test('with every server scope reaches no admin route at all', async () => {
    const headers = await key((await boss()).id, [...allPermissions])
    for (const r of adminRoutes) {
      const res = await send(r, headers)
      expect(res.status, `${r.method} ${r.path}`).toBe(403)
      expect(res.data.error.message, `${r.method} ${r.path}`).toBe('This API key cannot do that.')
    }
  })

  test('without scopes reaches no admin route', async () => {
    const headers = await key((await boss()).id, [])
    for (const r of adminRoutes) expect((await send(r, headers)).status, `${r.method} ${r.path}`).toBe(403)
  })

  test('with one admin scope opens what that right includes and nothing else', async () => {
    const a = await boss()
    for (const right of adminPermissions) {
      const headers = await key(a.id, [right])
      for (const r of adminRoutes) {
        if (!includesRight(right, r.perm!)) expect((await send(r, headers)).status, `${right} on ${r.method} ${r.path}`).toBe(403)
        else if (r.method === 'GET' && !r.path.includes(':')) expect((await send(r, headers)).data?.error?.message, `${right} on ${r.path}`).not.toBe('This API key cannot do that.')
      }
    }
  }, 120_000)

  test('with the star or the admin scope opens the admin area', async () => {
    const a = await boss()
    for (const scope of ['*', 'admin']) {
      const headers = await key(a.id, [scope])
      for (const path of ['/admin/users', '/admin/roles', '/admin/nodes']) expect((await api('GET', path, { headers })).status, `${scope} ${path}`).toBe(200)
    }
  })

  test('for people can not make admins or change other admins', async () => {
    const a = await boss()
    const other = await user({ username: 'other', admin: true })
    const plain = await user({ username: 'plain' })
    const headers = await key(a.id, ['admin.users'])
    expect((await api('POST', '/admin/users', { headers, body: { username: 'sneaky', email: 's@example.com', admin: true, password: 'long password' } })).status).toBe(403)
    expect((await api('PATCH', `/admin/users/${plain.id}`, { headers, body: { admin: true } })).status).toBe(403)
    expect((await api('PATCH', `/admin/users/${other.id}`, { headers, body: { suspended: true } })).status).toBe(403)
    expect((await api('PATCH', `/admin/users/${plain.id}`, { headers, body: { name: 'Plain Person' } })).status).toBe(200)
  })

  test('of a staff member stays inside both the role and the scopes', async () => {
    const u = await user({ username: 'staff' })
    const [role] = await sql`insert into admin_roles (name, permissions) values ('Support', ${sql.array(['admin.users'], 'TEXT')}) returning id::text`
    await sql`update users set admin_role_id = ${role.id} where id = ${u.id}`
    expect((await api('GET', '/admin/users', { headers: await key(u.id, ['admin.users']) })).status).toBe(200)
    expect((await api('GET', '/admin/users', { headers: await key(u.id, ['console.read']) })).status).toBe(403)
    expect((await api('GET', '/admin/nodes', { headers: await key(u.id, ['admin.nodes']) })).status).toBe(403)
  })
})

describe('an API key on server routes', () => {
  test('only sees the permissions it was given', async () => {
    const w = await world()
    const headers = await key((await boss()).id, ['console.read'])
    const r = await api('GET', `/servers/${w.server.short_id}`, { headers })
    expect(r.status).toBe(200)
    expect(r.data.permissions).toEqual(['console.read'])
  })
})
