import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { sql } from '../src/lib/db'
import { api, app, signIn, user } from './helpers'

const before = process.env.PANEL_URL
afterEach(() => {
  if (before === undefined) delete process.env.PANEL_URL
  else process.env.PANEL_URL = before
})

const boss = async () => signIn((await user({ username: 'boss', admin: true })).id)
const make = (cookie: string, headers: Record<string, string>, name = 'intruder') =>
  app.request('http://203.0.113.5/api/admin/users', {
    method: 'POST',
    headers: { cookie, host: '203.0.113.5', 'content-type': 'text/plain', ...headers },
    body: JSON.stringify({ username: name, email: `${name}@example.com`, name, password: 'a long enough password', admin: true }),
  })
const count = async () => (await sql`select count(*)::int as n from users where username like 'intruder%'`)[0].n

test('a page on another port, name or scheme can not act as the person signed in', async () => {
  const cookie = await boss()
  for (const h of [
    { origin: 'http://203.0.113.5:25565' },
    { origin: 'https://evil.example.com', 'sec-fetch-site': 'same-site' },
    { origin: 'https://evil.example.com', 'sec-fetch-site': 'cross-site' },
    { origin: 'null' },
    { origin: '' },
    { 'sec-fetch-site': 'same-site' },
    { origin: 'http://203.0.113.5.evil.example.com' },
    { origin: 'http://203.0.113.5@evil.example.com' },
  ] as Record<string, string>[]) {
    const r = await make(cookie, h)
    expect([h, r.status]).toEqual([h, 403])
    expect(((await r.json()) as any).error.code).toBe('other_site')
  }
  expect(await count()).toBe(0)
})

test('the panel itself, its set address and programs without a browser still work', async () => {
  const cookie = await boss()
  expect((await make(cookie, { origin: 'http://203.0.113.5' }, 'intruder1')).status).toBe(201)
  expect((await make(cookie, { origin: 'https://panel.example.com', 'sec-fetch-site': 'same-origin' }, 'intruder2')).status).toBe(201)
  expect((await make(cookie, {}, 'intruder3')).status).toBe(201)
  process.env.PANEL_URL = 'https://panel.example.com/'
  expect((await make(cookie, { origin: 'https://panel.example.com' }, 'intruder4')).status).toBe(201)
  expect((await make(cookie, { origin: 'http://panel.example.com' }, 'intruder5')).status).toBe(403)
  expect(await count()).toBe(4)
})

test('another page can not sign somebody in or out, and every changing method is covered', async () => {
  const cookie = await boss()
  const headers = { origin: 'http://203.0.113.5:25565', host: '203.0.113.5' }
  expect((await api('POST', '/auth/login', { body: { login: 'boss', password: 'x' }, headers })).status).toBe(403)
  for (const m of ['POST', 'PUT', 'PATCH', 'DELETE']) expect((await api(m, '/account', { cookie, body: {}, headers })).status).toBe(403)
  expect((await api('GET', '/me', { cookie, headers })).status).toBe(200)
  expect((await api('POST', '/auth/logout', { cookie: 'imperium_return=abc', headers })).status).toBe(403)
})

test('a sign-in service may post back from its own site', async () => {
  const cookie = await boss()
  const r = await api('POST', '/auth/sso/none/callback', { cookie, headers: { origin: 'https://idp.example.com', 'sec-fetch-site': 'same-site' } })
  expect(r.data?.error?.code).not.toBe('other_site')
})

test('an API key does not depend on the page', async () => {
  const r = await api('POST', '/admin/users', { body: {}, headers: { authorization: 'Bearer imp_none.none', origin: 'https://tool.example.com' } })
  expect(r.data?.error?.code).not.toBe('other_site')
})

const PASSWORD = 'a long enough password'
const here = '198.51.100.7'
const away = '198.51.100.8'
const signInAt = async (ip: string, headers: Record<string, string> = {}) => {
  const r = await api('POST', '/auth/login', { body: { login: 'boss', password: PASSWORD }, headers: { 'x-forwarded-for': ip, ...headers } })
  expect(r.status).toBe(200)
  const line = r.headers.getSetCookie().find((l) => l.startsWith('imperium_session='))!
  return { line, cookie: line.split(';')[0]! }
}
const status = async (cookie: string, ip?: string, headers: Record<string, string> = {}) =>
  (await api('GET', '/me', { cookie, headers: { ...(ip ? { 'x-forwarded-for': ip } : {}), ...headers } })).status

describe('where a session works', () => {
  beforeEach(async () => {
    process.env.TRUST_PROXY = '1'
    await user({ username: 'boss', admin: true, password: PASSWORD })
  })
  afterEach(() => {
    delete process.env.TRUST_PROXY
  })

  test('made without https, only from its own address, also when it comes back over https', async () => {
    const { line, cookie } = await signInAt(here)
    expect(line).not.toContain('Secure')
    expect(await status(cookie, here)).toBe(200)
    expect(await status(cookie, away)).toBe(401)
    expect(await status(cookie, away, { 'x-forwarded-proto': 'https' })).toBe(401)
    expect(await status(cookie, away, { origin: 'https://panel.example.com' })).toBe(401)
    expect(await status(cookie)).toBe(401)
    expect(await status(cookie.replace('=h.', '=s.'), away)).toBe(401)
    expect(await status(cookie.replace('=h.', '='), here)).toBe(401)
  })

  test('IPv6 works within the same network only', async () => {
    const { cookie } = await signInAt('2001:db8:1:2::5')
    expect(await status(cookie, '2001:db8:1:2:aaaa::9')).toBe(200)
    expect(await status(cookie, '2001:db8:1:3::5')).toBe(401)
    expect(await status(cookie, here)).toBe(401)
  })

  test('made on an https page, from every address and with a secure cookie', async () => {
    for (const h of [{ 'x-forwarded-proto': 'https' }, { origin: 'https://panel.example.com', 'sec-fetch-site': 'same-origin' }] as Record<string, string>[]) {
      const { line, cookie } = await signInAt(here, h)
      expect(line).toContain('Secure')
      expect(await status(cookie, away)).toBe(200)
    }
  })

  test('a session without a known address does not work from a known one', async () => {
    const { cookie } = await signInAt(here)
    await sql`update sessions set ip = null`
    expect(await status(cookie, away)).toBe(401)
  })

  test('sessions from before this version stay at their address', async () => {
    const [u] = await sql`select id::text from users where username = 'boss'`
    const cookie = await signIn(u.id)
    await sql`update sessions set ip = ${here}`
    expect(await status(cookie, here)).toBe(200)
    expect(await status(cookie, away, { 'x-forwarded-proto': 'https' })).toBe(401)
  })

  test('the way back to the own account checks the address too', async () => {
    const { cookie } = await signInAt(here)
    const back = (ip: string) => api('POST', '/auth/return', { cookie: cookie.replace('imperium_session', 'imperium_return'), headers: { 'x-forwarded-for': ip } })
    const stolen = await back(away)
    expect(JSON.stringify(stolen.data)).not.toContain('boss@example.com')
    expect(stolen.status).not.toBe(200)
    expect((await back(here)).status).toBe(200)
  })

  test('a half finished sign-in can not be finished somewhere else', async () => {
    await sql`update users set totp_enabled_at = now(), totp_secret = ${Buffer.from('x')}`
    const { cookie } = await signInAt(here)
    const r = await api('POST', '/auth/two-factor', { cookie, body: { code: 'nope-nope' }, headers: { 'x-forwarded-for': away } })
    expect(r.status).toBe(401)
    expect((await api('POST', '/auth/two-factor', { cookie, body: { code: 'nope-nope' }, headers: { 'x-forwarded-for': here } })).status).toBe(422)
  })
})

test('the same name over another scheme is another page', async () => {
  const cookie = await boss()
  expect((await make(cookie, { origin: 'http://203.0.113.5', 'sec-fetch-site': 'cross-site' })).status).toBe(403)
  expect(await count()).toBe(0)
})
