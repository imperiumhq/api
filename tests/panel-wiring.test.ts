import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { hash } from '../src/lib/crypto'
import { sql } from '../src/lib/db'
import { outbox, panelLink } from '../src/lib/mail'
import { resetLimits } from '../src/lib/ratelimit'
import { api, app, reply, signIn, user, world } from './helpers'

beforeEach(() => {
  resetLimits()
  outbox.length = 0
})

afterEach(() => {
  delete process.env.COOKIE_SECURE
  delete process.env.TRUST_PROXY
})

const sessionCookie = (h: Headers) => h.getSetCookie().find((l) => l.startsWith('imperium_session='))!

async function loginAt(url: string, body: Record<string, unknown>, headers: Record<string, string> = {}) {
  const res = await app.request(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
  return { status: res.status, cookie: sessionCookie(res.headers), data: await res.json() }
}

describe('panel links', () => {
  test('use hash routes', () => {
    expect(panelLink('/reset?token=abc')).toBe('http://localhost:5191/#/reset?token=abc')
    expect(panelLink('servers/x')).toBe('http://localhost:5191/#/servers/x')
    expect(panelLink('/', 'https://panel.example.com/')).toBe('https://panel.example.com/#/')
  })

  test('mail links point at hash routes', async () => {
    await user({ username: 'bea', password: 'old password' })
    await api('POST', '/auth/forgot', { body: { email: 'bea@example.com' } })
    expect(outbox[0].link).toMatch(/^http:\/\/localhost:5191\/#\/reset\?token=/)
    const w = await world()
    await api('POST', '/servers/smp00001/people', { cookie: w.cookie, body: { email: 'new@example.com', permissions: ['console.read'] } })
    expect(outbox.at(-1)!.link).toMatch(/^http:\/\/localhost:5191\/#\/register\?invite=/)
  })
})

describe('ws-token', () => {
  test('returns the url with the token on it', async () => {
    const w = await world()
    await sql`update nodes set api_url = 'https://fsn1.example.com:8443' where id = ${w.node}`
    reply('POST /api/servers/.*/tokens', { token: 'a b&c', expires_at: 2000000000 })
    const r = await api('GET', '/servers/smp00001/ws-token', { cookie: w.cookie })
    expect(r.data.token).toMatch(/^[\w-]{40,}$/)
    expect(new URL(r.data.url).searchParams.get('token')).toBe(r.data.token)
  })
})

describe('server cards', () => {
  test('carry limits and the owner name', async () => {
    const w = await world()
    const r = await api('GET', '/servers', { cookie: w.cookie })
    expect(r.data[0]).toMatchObject({ ownerName: 'owner', limits: { memoryMiB: 8192, cpuPct: 0, diskMiB: 51200 } })
    const one = await api('GET', '/servers/smp00001', { cookie: w.cookie })
    expect(one.data.ownerName).toBe('owner')
    expect(one.data.limits).toMatchObject({ memoryMiB: 8192, swapMiB: 0, databases: 0 })
  })
})

describe('resend verification', () => {
  test('sends a fresh link to unverified accounts only', async () => {
    const u = await user({ username: 'bea' })
    await sql`update users set email_verified_at = null where id = ${u.id}`
    const cookie = await signIn(u.id)
    expect((await api('POST', '/auth/resend-verification', { cookie })).status).toBe(204)
    expect(outbox).toHaveLength(1)
    expect(outbox[0].link).toMatch(/#\/verify-email\?token=/)
    const t = outbox[0].link!.split('token=')[1]!
    expect((await api('POST', '/auth/resend-verification', { cookie })).status).toBe(204)
    expect((await sql`select count(*)::int as n from email_tokens where user_id = ${u.id}`)[0].n).toBe(1)
    expect((await api('POST', '/auth/verify-email', { body: { token: t } })).status).toBe(422)
    expect((await api('POST', '/auth/resend-verification', { cookie })).status).toBe(204)
    expect((await api('POST', '/auth/resend-verification', { cookie })).status).toBe(429)
  })

  test('does nothing for verified accounts and needs a sign in', async () => {
    const u = await user({ username: 'bea' })
    expect((await api('POST', '/auth/resend-verification', { cookie: await signIn(u.id) })).status).toBe(204)
    expect(outbox).toHaveLength(0)
    expect((await api('POST', '/auth/resend-verification')).status).toBe(401)
  })
})

describe('session cookies', () => {
  test('are not Secure on plain http', async () => {
    await user({ username: 'bea', password: 'a good password' })
    const r = await loginAt('http://192.168.1.20:3080/api/auth/login', { login: 'bea', password: 'a good password' })
    expect(r.status).toBe(200)
    expect(r.cookie).not.toContain('Secure')
    expect(r.cookie).toContain('Max-Age=2592000')
  })

  test('are Secure on https, behind a trusted https proxy, or with COOKIE_SECURE=1', async () => {
    await user({ username: 'bea', password: 'a good password' })
    const body = { login: 'bea', password: 'a good password' }
    expect((await loginAt('https://panel.example.com/api/auth/login', body)).cookie).toContain('Secure')
    expect((await loginAt('http://10.0.0.5/api/auth/login', body, { 'x-forwarded-proto': 'https' })).cookie).not.toContain('Secure')
    process.env.TRUST_PROXY = '1'
    expect((await loginAt('http://10.0.0.5/api/auth/login', body, { 'x-forwarded-proto': 'https' })).cookie).toContain('Secure')
    delete process.env.TRUST_PROXY
    process.env.COOKIE_SECURE = '1'
    expect((await loginAt('http://10.0.0.5/api/auth/login', body)).cookie).toContain('Secure')
  })

  test('remember false makes a browser session that lasts 12 hours', async () => {
    await user({ username: 'bea', password: 'a good password' })
    const r = await loginAt('http://localhost/api/auth/login', { login: 'bea', password: 'a good password', remember: false })
    expect(r.status).toBe(200)
    expect(r.cookie).not.toContain('Max-Age')
    const [s] = await sql`select remember, extract(epoch from expires_at - now())::int as left from sessions`
    expect(s.remember).toBe(false)
    expect(s.left).toBeGreaterThan(11 * 3600)
    expect(s.left).toBeLessThanOrEqual(12 * 3600)
    expect((await loginAt('http://localhost/api/auth/login', { login: 'bea', password: 'a good password', remember: 'no' })).status).toBe(422)
  })
})

describe('reset password', () => {
  async function resetToken(userId: string) {
    await sql`insert into email_tokens (token_hash, user_id, purpose, expires_at) values (${hash('reset-me')}, ${userId}, 'reset', now() + interval '1 hour')`
    return 'reset-me'
  }

  test('signs other sessions out by default', async () => {
    const u = await user({ username: 'bea', password: 'old password' })
    await signIn(u.id)
    const r = await api('POST', '/auth/reset', { body: { token: await resetToken(u.id), password: 'new password here' } })
    expect(r.status).toBe(204)
    expect((await sql`select count(*)::int as n from sessions`)[0].n).toBe(0)
  })

  test('keeps sessions with signOutOthers false, and keeps the current one either way', async () => {
    const u = await user({ username: 'bea', password: 'old password' })
    await signIn(u.id)
    const r = await api('POST', '/auth/reset', { body: { token: await resetToken(u.id), password: 'new password here', signOutOthers: false } })
    expect(r.status).toBe(204)
    expect((await sql`select count(*)::int as n from sessions`)[0].n).toBe(1)
    await sql`delete from sessions`
    const mine = await signIn(u.id)
    await signIn(u.id)
    await sql`delete from email_tokens`
    expect((await api('POST', '/auth/reset', { cookie: mine, body: { token: await resetToken(u.id), password: 'another password' } })).status).toBe(204)
    expect((await sql`select count(*)::int as n from sessions`)[0].n).toBe(1)
    expect((await api('GET', '/me', { cookie: mine })).status).toBe(200)
  })
})
