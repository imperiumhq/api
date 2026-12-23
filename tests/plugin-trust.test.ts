import { beforeEach, expect, test } from 'bun:test'
import { seal } from '../src/lib/crypto'
import { sql } from '../src/lib/db'
import { resetLimits } from '../src/lib/ratelimit'
import { newSecret, totp } from '../src/lib/totp'
import { api, signIn, user } from './helpers'
import { authenticator } from './passkey-kit'
import { manifest, pkg, upload } from './plugin-kit'

const PASSWORD = 'correct horse'

beforeEach(resetLimits)

async function withPlugin(password?: string) {
  const u = await user({ username: 'boss', admin: true, password })
  const cookie = await signIn(u.id)
  expect((await upload(cookie, pkg(manifest({ permissions: ['ui.server'], client: 'client.js' }), { 'client.js': 'export default 1' }))).status).toBe(201)
  return { id: u.id, cookie }
}

const trust = (cookie: string, proof: Record<string, unknown> = {}, trusted = true) => api('PUT', '/admin/plugins/acme.notes/trust', { cookie, body: { trusted, ...proof } })
const trusted = async () => (await sql`select trusted from plugins`)[0].trusted as boolean

test('trusting a plugin needs the password again, taking trust away does not', async () => {
  const a = await withPlugin(PASSWORD)
  expect((await trust(a.cookie)).status).toBe(422)
  expect((await trust(a.cookie, { password: 'nope nope' })).data.error.code).toBe('wrong_password')
  expect(await trusted()).toBe(false)
  expect((await trust(a.cookie, { password: PASSWORD })).data.trusted).toBe(true)
  expect((await trust(a.cookie, {}, false)).data.trusted).toBe(false)
  expect(await trusted()).toBe(false)
})

test('a passkey works, only once and only for this', async () => {
  const a = await withPlugin()
  const device = await authenticator()
  const start = await api('POST', '/me/passkeys', { cookie: a.cookie, body: {} })
  await api('POST', '/me/passkeys', { cookie: a.cookie, body: { name: 'Laptop', response: device.register(start.data) } })
  const other = await api('POST', '/admin/nodes/confirm', { cookie: a.cookie })
  expect((await trust(a.cookie, { passkey: await device.login(other.data) })).status).toBe(422)
  const options = await api('POST', '/admin/plugins/confirm', { cookie: a.cookie })
  expect(options.status).toBe(200)
  const passkey = await device.login(options.data)
  expect((await trust(a.cookie, { passkey })).data.trusted).toBe(true)
  expect((await trust(a.cookie, { passkey })).status).toBe(422)
})

test('a two-factor code works once, and wrong ones run out', async () => {
  const a = await withPlugin()
  const secret = newSecret()
  await sql`update users set totp_secret = ${await seal(secret)}, totp_enabled_at = now() where id = ${a.id}`
  const code = await totp(secret)
  expect((await trust(a.cookie, { code: '' })).status).toBe(422)
  expect((await trust(a.cookie, { code })).data.trusted).toBe(true)
  expect((await trust(a.cookie, { code })).status).toBe(422)
  resetLimits()
  for (let i = 0; i < 10; i++) expect((await api('DELETE', '/me/two-factor', { cookie: a.cookie, body: { code: '00000x' } })).status).toBe(422)
  expect((await api('DELETE', '/me/two-factor', { cookie: a.cookie, body: { code: '00000x' } })).status).toBe(429)
  expect((await api('POST', '/me/recovery-codes', { cookie: a.cookie, body: { code: '00000x' } })).status).toBe(429)
})

test('someone who only signs in elsewhere is told what to add first', async () => {
  const a = await withPlugin()
  const r = await trust(a.cookie, { password: 'anything' })
  expect(r.status).toBe(422)
  expect(r.data.error.message).toContain('Add a password, a passkey or two-factor sign-in')
  expect((await api('POST', '/admin/plugins/confirm', { cookie: a.cookie })).status).toBe(422)
  expect(await trusted()).toBe(false)
})
