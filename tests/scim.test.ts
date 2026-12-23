import { describe, expect, test } from 'bun:test'
import { sql } from '../src/lib/db'
import { api, signIn, user } from './helpers'
import { install } from './licensing'

async function boss() {
  const u = await user({ username: 'boss', admin: true })
  return { ...u, cookie: await signIn(u.id) }
}

async function ready() {
  await install({ features: ['scim'] })
  const a = await boss()
  const r = await api('POST', '/admin/scim/token', { cookie: a.cookie })
  expect(r.status).toBe(201)
  return { a, token: r.data.token as string, h: { authorization: `Bearer ${r.data.token}` } }
}

const scim = (method: string, path: string, token: string, body?: unknown) => api(method, `/scim/v2${path}`, { headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/scim+json' } : {}) }, body })

describe('SCIM token', () => {
  test('is shown once and only its hash is stored', async () => {
    const { a, token } = await ready()
    expect(token).toMatch(/^scim_/)
    const [row] = await sql`select value::text as v from panel_settings where key = 'scim'`
    expect(row.v).not.toContain(token)
    const s = await api('GET', '/admin/scim', { cookie: a.cookie })
    expect(s.data).toMatchObject({ enabled: true, baseUrl: 'http://localhost:5191/api/scim/v2', lastUsedAt: null })
    expect(JSON.stringify(s.data)).not.toContain(token)
    expect((await api('DELETE', '/admin/scim/token', { cookie: a.cookie })).status).toBe(204)
    expect((await scim('GET', '/Users', token)).status).toBe(401)
  })

  test('wrong tokens and missing licenses are refused in SCIM error shape', async () => {
    const { token } = await ready()
    const bad = await scim('GET', '/Users', 'scim_nope')
    expect(bad.status).toBe(401)
    expect(bad.data.schemas).toEqual(['urn:ietf:params:scim:api:messages:2.0:Error'])
    expect((await api('GET', '/scim/v2/Users')).status).toBe(401)
    await install({ features: ['audit'] })
    const lapsed = await scim('GET', '/Users', token)
    expect(lapsed.status).toBe(402)
  })

  test('rotating makes the old token stop working', async () => {
    const { a, token } = await ready()
    const next = await api('POST', '/admin/scim/token', { cookie: a.cookie })
    expect((await scim('GET', '/Users', token)).status).toBe(401)
    expect((await scim('GET', '/Users', next.data.token)).status).toBe(200)
  })
})

describe('SCIM users', () => {
  test('the Okta flow: look up, create, read, deactivate, reactivate', async () => {
    const { token } = await ready()
    const none = await scim('GET', '/Users?filter=userName%20eq%20%22kim%40acme.test%22&startIndex=1&count=100', token)
    expect(none.data).toMatchObject({ totalResults: 0, Resources: [] })
    const made = await scim('POST', '/Users', token, { schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'], userName: 'kim@acme.test', name: { givenName: 'Kim', familyName: 'Lee' }, emails: [{ value: 'kim@acme.test', primary: true }], externalId: '00u1', active: true })
    expect(made.status).toBe(201)
    expect(made.headers.get('content-type')).toContain('application/scim+json')
    expect(made.data).toMatchObject({ userName: 'kim@acme.test', externalId: '00u1', active: true, displayName: 'Kim Lee' })
    const id = made.data.id
    const dup = await scim('POST', '/Users', token, { userName: 'kim@acme.test' })
    expect(dup.status).toBe(409)
    expect(dup.data.scimType).toBe('uniqueness')
    const found = await scim('GET', '/Users?filter=userName eq "KIM@acme.test"', token)
    expect(found.data.totalResults).toBe(1)
    expect((await scim('GET', '/Users?filter=externalId eq "00u1"', token)).data.Resources[0].id).toBe(id)
    const cookie = await signIn(id)
    const off = await scim('PATCH', `/Users/${id}`, token, { schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'], Operations: [{ op: 'replace', value: { active: false } }] })
    expect(off.data.active).toBe(false)
    expect((await api('GET', '/me', { cookie })).status).toBe(401)
    const [u] = await sql`select suspended_at is not null as s from users where id = ${id}`
    expect(u.s).toBe(true)
    const on = await scim('PATCH', `/Users/${id}`, token, { Operations: [{ op: 'Replace', path: 'active', value: 'True' }] })
    expect(on.data.active).toBe(true)
    const put = await scim('PUT', `/Users/${id}`, token, { userName: 'kim.lee@acme.test', displayName: 'Kim L', active: true })
    expect(put.data).toMatchObject({ userName: 'kim.lee@acme.test', displayName: 'Kim L' })
    expect((await sql`select count(*)::int as n from audit_log where action like 'scim.%'`)[0].n).toBeGreaterThanOrEqual(4)
  })

  test('delete takes the user out of SCIM and suspends them, then they can be provisioned again', async () => {
    const { token } = await ready()
    const made = await scim('POST', '/Users', token, { userName: 'gone@acme.test' })
    expect((await scim('DELETE', `/Users/${made.data.id}`, token)).status).toBe(204)
    expect((await scim('GET', `/Users/${made.data.id}`, token)).status).toBe(404)
    expect((await scim('GET', '/Users', token)).data.Resources.map((r: { userName: string }) => r.userName)).not.toContain('gone@acme.test')
    const back = await scim('POST', '/Users', token, { userName: 'gone@acme.test' })
    expect(back.status).toBe(201)
    expect(back.data.id).toBe(made.data.id)
    expect(back.data.active).toBe(true)
  })

  test('a suspension made by staff stays, whatever the identity provider sends', async () => {
    const { token } = await ready()
    const { data } = await scim('POST', '/Users', token, { userName: 'held@acme.test' })
    await sql`update users set suspended_at = now(), suspended_reason = 'Abuse' where id = ${data.id}`
    const send = (active: boolean) => scim('PATCH', `/Users/${data.id}`, token, { Operations: [{ op: 'replace', path: 'active', value: active }] })
    expect((await send(true)).data.active).toBe(false)
    expect((await scim('PUT', `/Users/${data.id}`, token, { userName: 'held@acme.test', active: true })).data.active).toBe(false)
    await send(false)
    expect((await send(true)).data.active).toBe(false)
    await scim('DELETE', `/Users/${data.id}`, token)
    expect((await scim('POST', '/Users', token, { userName: 'held@acme.test' })).data.active).toBe(false)
    expect((await sql`select suspended_reason from users where id = ${data.id}`)[0].suspended_reason).toBe('Abuse')
  })

  test('paging and bad filters', async () => {
    const { token } = await ready()
    for (const n of ['a', 'b', 'c']) await scim('POST', '/Users', token, { userName: `${n}@acme.test` })
    const p = await scim('GET', '/Users?startIndex=2&count=2', token)
    expect(p.data).toMatchObject({ totalResults: 3, startIndex: 2, itemsPerPage: 2 })
    expect((await scim('GET', '/Users?filter=name co "x"', token)).status).toBe(400)
    expect((await scim('GET', '/Users/abc', token)).status).toBe(404)
    expect((await scim('POST', '/Users', token, { userName: 'no-email' })).status).toBe(400)
  })

  test('service provider config answers', async () => {
    const { token } = await ready()
    const r = await scim('GET', '/ServiceProviderConfig', token)
    expect(r.data.patch.supported).toBe(true)
    expect((await scim('GET', '/ResourceTypes', token)).data.totalResults).toBe(2)
    expect((await scim('GET', '/Schemas', token)).status).toBe(200)
  })
})

describe('SCIM groups', () => {
  test('only roles made by the identity provider can be deleted by it', async () => {
    const { token } = await ready()
    const own = await scim('POST', '/Groups', token, { displayName: 'From Okta' })
    const [role] = await sql`insert into admin_roles (name, description, permissions) values ('Support', '', ${sql.array(['admin.overview'], 'TEXT')}) returning scim_id::text`
    expect((await scim('DELETE', `/Groups/${role.scim_id}`, token)).status).toBe(403)
    expect((await scim('DELETE', `/Groups/${own.data.id}`, token)).status).toBe(204)
    expect((await sql`select name::text from admin_roles where name in ('Support', 'From Okta')`).map((r: any) => r.name)).toEqual(['Support'])
  })

  test('groups are admin roles and membership sets the role', async () => {
    const { a, token } = await ready()
    const u1 = await scim('POST', '/Users', token, { userName: 'one@acme.test' })
    const u2 = await scim('POST', '/Users', token, { userName: 'two@acme.test' })
    const g = await scim('POST', '/Groups', token, { displayName: 'Panel Support', members: [{ value: u1.data.id }] })
    expect(g.status).toBe(201)
    expect(g.data.members.map((m: { value: string }) => m.value)).toEqual([u1.data.id])
    const roles = await api('GET', '/admin/roles', { cookie: a.cookie })
    expect(roles.data[0]).toMatchObject({ name: 'Panel Support', permissions: [], members: 1 })
    const add = await scim('PATCH', `/Groups/${g.data.id}`, token, { Operations: [{ op: 'add', path: 'members', value: [{ value: u2.data.id }] }] })
    expect(add.data.members.length).toBe(2)
    const rm = await scim('PATCH', `/Groups/${g.data.id}`, token, { Operations: [{ op: 'remove', path: `members[value eq "${u1.data.id}"]` }] })
    expect(rm.data.members.map((m: { value: string }) => m.value)).toEqual([u2.data.id])
    const ren = await scim('PATCH', `/Groups/${g.data.id}`, token, { Operations: [{ op: 'replace', value: { displayName: 'Support Team' } }] })
    expect(ren.data.displayName).toBe('Support Team')
    expect((await scim('GET', '/Groups?filter=displayName eq "support team"', token)).data.totalResults).toBe(1)
    expect((await scim('GET', `/Users/${u2.data.id}`, token)).data.groups[0].display).toBe('Support Team')
    await scim('PATCH', `/Groups/${g.data.id}`, token, { Operations: [{ op: 'add', path: 'members', value: [{ value: a.id }] }] })
    const [boss] = await sql`select admin_role_id from users where id = ${a.id}`
    expect(boss.admin_role_id).toBeNull()
    expect((await scim('DELETE', `/Groups/${g.data.id}`, token)).status).toBe(204)
    expect((await api('GET', '/admin/roles', { cookie: a.cookie })).data).toEqual([])
    expect((await scim('GET', `/Groups/${g.data.id}`, token)).status).toBe(404)
  })
})

describe('SCIM limits', () => {
  test('cannot see, change or suspend panel admins', async () => {
    const { a, token } = await ready()
    const list = await scim('GET', '/Users', token)
    expect(list.data.Resources.map((u: any) => u.id)).not.toContain(a.id)
    expect((await scim('GET', `/Users/${a.id}`, token)).status).toBe(404)
    expect((await scim('PUT', `/Users/${a.id}`, token, { userName: 'evil@example.net', active: true })).status).toBe(404)
    expect((await scim('PATCH', `/Users/${a.id}`, token, { schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'], Operations: [{ op: 'replace', path: 'active', value: false }] })).status).toBe(404)
    expect((await scim('DELETE', `/Users/${a.id}`, token)).status).toBe(404)
    const [row] = await sql`select email::text, suspended_at from users where id = ${a.id}`
    expect(row.suspended_at).toBeNull()
    expect(row.email).not.toBe('evil@example.net')
  })

  test('slows down repeated bad tokens', async () => {
    await ready()
    let last = 0
    for (let i = 0; i < 22; i++) last = (await scim('GET', '/Users', `scim_bad${i}`)).status
    expect(last).toBe(429)
  })
})
