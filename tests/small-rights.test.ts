import { beforeEach, expect, test } from 'bun:test'
import { sql } from '../src/lib/db'
import { resetLimits } from '../src/lib/ratelimit'
import { api, signIn, user, world } from './helpers'

beforeEach(resetLimits)

async function staff(permissions: string[]) {
  const u = await user()
  const [role] = await sql`insert into admin_roles (name, permissions) values (${`role-${u.id}`}, ${permissions}) returning id::text`
  await sql`update users set admin_role_id = ${role.id} where id = ${u.id}`
  return signIn(u.id)
}

test('a key of staff without two-factor stops with the rule', async () => {
  const cookie = await signIn((await user({ admin: true })).id)
  const { token } = (await api('POST', '/me/api-keys', { cookie, body: { name: 'k', scopes: ['*'] } })).data
  const ask = () => api('GET', '/admin/users', { headers: { authorization: `Bearer ${token}` } })
  expect((await ask()).status).toBe(200)
  await sql`insert into panel_settings (key, value) values ('security', ${{ staffTwoFactor: true }}) on conflict (key) do update set value = excluded.value`
  expect((await ask()).data.error.code).toBe('two_factor_required')
  await sql`update users set totp_enabled_at = now()`
  expect((await ask()).status).toBe(200)
})

test('only full admins mark an address as confirmed', async () => {
  const p = await user()
  await sql`update users set email_verified_at = null, password_hash = 'x' where id = ${p.id}`
  const confirm = async (cookie: string) => (await api('PATCH', `/admin/users/${p.id}`, { cookie, body: { emailVerified: true } })).status
  expect(await confirm(await staff(['admin.users']))).toBe(403)
  expect(await confirm(await signIn((await user({ admin: true })).id))).toBe(200)
})

test('the overview shows the audit log only to those who may read it', async () => {
  await sql`insert into audit_log (action, target) values ('x', 'y')`
  expect((await api('GET', '/admin/overview', { cookie: await staff(['admin.overview']) })).data.audit).toEqual([])
  expect((await api('GET', '/admin/overview', { cookie: await staff(['admin.overview', 'admin.audit']) })).data.audit.length).toBeGreaterThan(0)
})

test('wrong passwords in the account are limited', async () => {
  const u = await user({ password: 'correct horse' })
  const cookie = await signIn(u.id)
  const change = (current: string) => api('PUT', '/me/password', { cookie, body: { current, password: 'brand new password' } })
  for (let i = 0; i < 10; i++) expect((await change('nope nope')).status).toBe(422)
  expect((await change('correct horse')).status).toBe(429)
})

test('unlocking a backup needs the right to delete it, and locks count against the plan', async () => {
  const w = await world()
  await sql`update servers set backup_limit = 1 where id = ${w.server.id}`
  const make = async (source: string, locked: boolean) => (await sql`insert into backups (server_id, node_id, name, ok, completed_at, source, locked) values (${w.server.id}, ${w.node}, 'b', true, now(), ${source}, ${locked}) returning id::text`)[0].id as string
  const [one, two] = [await make('schedule', true), await make('schedule', false)]
  const m = await user()
  await sql`insert into server_members (server_id, user_id, permissions) values (${w.server.id}, ${m.id}, '{backups.read,backups.create}')`
  const lock = async (cookie: string, id: string, locked: boolean) => (await api('PATCH', `/servers/smp00001/backups/${id}`, { cookie, body: { locked } })).status
  expect(await lock(await signIn(m.id), one, false)).toBe(403)
  expect(await lock(w.cookie, two, true)).toBe(409)
  expect(await lock(w.cookie, one, false)).toBe(200)
  expect(await lock(w.cookie, two, true)).toBe(200)
})

test('an uploaded file is only tracked in a folder for content', async () => {
  const w = await world()
  const track = async (path: string) => (await api('POST', '/servers/smp00001/content', { cookie: w.cookie, body: { kind: 'plugin', source: 'upload', path } })).status
  expect(await track('server.properties')).toBe(422)
  expect(await track('world/level.dat')).toBe(422)
  expect(await track('plugins/Mine.jar')).toBe(201)
})
