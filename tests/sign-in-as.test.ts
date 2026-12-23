import { beforeEach, expect, test } from 'bun:test'
import { sql } from '../src/lib/db'
import { resetLimits } from '../src/lib/ratelimit'
import { api, signIn, user, world } from './helpers'

beforeEach(() => resetLimits())

const cookies = (h: Headers) => h.getSetCookie().map((l) => l.split(';')[0]!).filter((l) => !l.endsWith('='))

async function acting() {
  const w = await world()
  const a = await user({ username: 'boss', admin: true })
  const own = await signIn(a.id)
  const r = await api('POST', `/admin/users/${w.owner.id}/sign-in-as`, { cookie: own })
  expect(r.status).toBe(200)
  return { w, a, own, r, cookie: cookies(r.headers).join('; ') }
}

test('an admin sees the panel as that person, with their name on what they do', async () => {
  const { r, cookie, w } = await acting()
  expect(r.data).toMatchObject({ username: 'owner', staff: 'boss' })
  expect((await api('GET', '/me', { cookie })).data).toMatchObject({ username: 'owner', staff: 'boss', admin: false })
  expect((await api('GET', '/servers', { cookie })).data).toHaveLength(1)
  expect((await api('POST', `/servers/${w.server.short_id}/command`, { cookie, body: { command: 'say hi' } })).status).toBeLessThan(300)
  const [act] = await sql`select properties from activity where server_id = ${w.server.id} order by id desc limit 1`
  expect(act.properties.by).toBe('boss')
  const [told] = await sql`select properties from activity where event = 'auth.staff_login' and actor_id = ${w.owner.id}`
  expect(told.properties).toEqual({ by: 'boss' })
})

test('sign-in settings stay out of reach', async () => {
  const { cookie } = await acting()
  for (const p of ['/me/sessions', '/me/api-keys', '/me/passkeys', '/me/ssh-keys', '/me/connections', '/me/recovery-codes', '/me/notification-prefs']) expect((await api('GET', p, { cookie })).status, p).toBe(403)
  expect((await api('PATCH', '/me', { cookie, body: { name: 'x' } })).status).toBe(403)
  expect((await api('PUT', '/me/password', { cookie, body: { password: 'a long password' } })).status).toBe(403)
  expect((await api('POST', '/me/api-keys', { cookie, body: { name: 'x', scopes: ['*'] } })).status).toBe(403)
  expect((await api('GET', '/admin/users', { cookie })).status).toBe(403)
})

test('going back returns to the own account and ends the other', async () => {
  const { cookie, a } = await acting()
  const r = await api('POST', '/auth/return', { cookie })
  expect(r.data.username).toBe('boss')
  const back = cookies(r.headers).join('; ')
  expect((await api('GET', '/me', { cookie: back })).data).toMatchObject({ username: 'boss', staff: null })
  expect((await sql`select 1 from sessions where impersonator_id is not null`)).toHaveLength(0)
  expect((await sql`select action from audit_log where actor_id = ${a.id} order by id`).map((x: { action: string }) => x.action)).toEqual(['users.sign_in_as', 'users.sign_in_as_end'])
  expect((await api('POST', '/auth/return', {})).status).toBe(401)
})

test('it ends with the admin: demoted, suspended or signed out', async () => {
  const { cookie, a } = await acting()
  await sql`update users set admin = false where id = ${a.id}`
  expect((await api('GET', '/me', { cookie })).status).toBe(401)
  await sql`update users set admin = true where id = ${a.id}`
  expect((await api('GET', '/me', { cookie })).status).toBe(200)
  await sql`delete from sessions where user_id = ${a.id}`
  expect((await api('GET', '/me', { cookie })).status).toBe(401)
})

test('never for staff, yourself, suspended people, roles or API keys', async () => {
  const w = await world()
  const a = await user({ username: 'boss', admin: true })
  const cookie = await signIn(a.id)
  const other = await user({ username: 'second', admin: true })
  expect((await api('POST', `/admin/users/${other.id}/sign-in-as`, { cookie })).status).toBe(403)
  expect((await api('POST', `/admin/users/${a.id}/sign-in-as`, { cookie })).status).toBe(409)
  const key = (await api('POST', '/me/api-keys', { cookie, body: { name: 'k', scopes: ['*'] } })).data.token
  expect((await api('POST', `/admin/users/${w.owner.id}/sign-in-as`, { headers: { authorization: `Bearer ${key}` } })).status).toBe(403)
  await sql`update users set suspended_at = now() where id = ${w.owner.id}`
  expect((await api('POST', `/admin/users/${w.owner.id}/sign-in-as`, { cookie })).status).toBe(409)
  const [r] = await sql`insert into admin_roles (name, description, permissions) values ('People', '', '{admin.users}') returning id::text`
  await sql`update users set admin = false, admin_role_id = ${r.id} where id = ${other.id}`
  expect((await api('POST', `/admin/users/${w.owner.id}/sign-in-as`, { cookie: await signIn(other.id) })).status).toBe(403)
})

test('staff can be asked to use two-factor', async () => {
  const w = await world()
  const a = await user({ username: 'boss', admin: true })
  const cookie = await signIn(a.id)
  const body = { security: { staffTwoFactor: true } }
  expect((await api('PUT', '/admin/settings', { cookie, body })).data.error.field).toBe('security.staffTwoFactor')
  await sql`update users set totp_enabled_at = now() where id = ${a.id}`
  expect((await api('PUT', '/admin/settings', { cookie, body })).status).toBe(200)
  const other = await user({ username: 'second', admin: true })
  expect((await api('GET', '/admin/users', { cookie: await signIn(other.id) })).data.error.code).toBe('two_factor_required')
  const theirs = await signIn(other.id)
  expect((await api('GET', '/me', { cookie: theirs })).status).toBe(200)
  expect((await api('GET', '/servers/smp00001', { cookie: theirs })).data.error.code).toBe('two_factor_required')
  expect((await api('GET', '/servers?all=1', { cookie: theirs })).data).toEqual([])
  expect((await api('POST', '/servers', { cookie: theirs, body: {} })).data.error.code).toBe('two_factor_required')
  await sql`insert into server_members (server_id, user_id, permissions) values (${w.server.id}, ${other.id}, '{console.read}')`
  expect((await api('GET', '/servers/smp00001', { cookie: theirs })).status).toBe(200)
  expect((await api('GET', '/servers/smp00001/files?path=/', { cookie: theirs })).status).toBe(403)
  await sql`update users set totp_enabled_at = now() where id = ${other.id}`
  expect((await api('GET', '/servers?all=1', { cookie: theirs })).data).toHaveLength(1)
})

test('nobody links their own Discord or GitHub while signed in as someone', async () => {
  const { cookie } = await acting()
  for (const path of ['/auth/oauth/discord', '/auth/oauth/discord/callback?state=x&code=y']) {
    const r = await api('GET', path, { cookie })
    expect(r.status).toBe(302)
    expect(r.headers.get('location')).toContain('error=signed_in_as')
  }
  expect(await sql`select 1 from oauth_links`).toHaveLength(0)
})
