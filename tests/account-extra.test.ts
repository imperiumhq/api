import { beforeEach, describe, expect, test } from 'bun:test'
import { sql } from '../src/lib/db'
import { outbox } from '../src/lib/mail'
import { resetLimits } from '../src/lib/ratelimit'
import { totp } from '../src/lib/totp'
import { api, signIn, user, world } from './helpers'

beforeEach(() => {
  resetLimits()
  outbox.length = 0
})

async function person(password: string | null = 'correct horse') {
  const u = await user({ username: 'alex', password: password ?? undefined })
  return { ...u, cookie: await signIn(u.id) }
}

async function withTwoFactor(cookie: string) {
  const start = await api('POST', '/me/two-factor', { cookie, body: {} })
  const done = await api('POST', '/me/two-factor', { cookie, body: { code: await totp(start.data.secret) } })
  return { secret: start.data.secret as string, codes: done.data.recoveryCodes as string[] }
}

describe('me', () => {
  test('a user without a password says so', async () => {
    const { cookie } = await person(null)
    const r = await api('GET', '/me', { cookie })
    expect(r.data.hasPassword).toBe(false)
    expect(new Date(r.data.createdAt).getTime()).toBeGreaterThan(0)
  })

  test('locale and time zone save and are checked', async () => {
    const { cookie } = await person()
    const r = await api('PATCH', '/me', { cookie, body: { locale: 'pt-br', timeZone: 'Europe/Berlin' } })
    expect(r.status).toBe(200)
    expect(r.data.locale).toBe('pt-BR')
    expect(r.data.timeZone).toBe('Europe/Berlin')
    expect((await api('PATCH', '/me', { cookie, body: { timeZone: 'Mars/Olympus' } })).data.error.field).toBe('timeZone')
    expect((await api('PATCH', '/me', { cookie, body: { locale: 'not a locale' } })).data.error.field).toBe('locale')
  })

  test('avatar comes from the stored url', async () => {
    const { id, cookie } = await person()
    await sql`update users set avatar_url = 'https://cdn.example.com/a.png' where id = ${id}`
    expect((await api('GET', '/me', { cookie })).data.avatar).toBe('https://cdn.example.com/a.png')
  })
})

describe('email change', () => {
  test('a pending change shows and can be cancelled', async () => {
    const { cookie } = await person()
    expect((await api('DELETE', '/me/email-change', { cookie })).status).toBe(404)
    expect((await api('PUT', '/me/email', { cookie, body: { email: 'new@example.com', password: 'correct horse' } })).status).toBe(202)
    expect((await api('GET', '/me', { cookie })).data.pendingEmail).toBe('new@example.com')
    expect((await api('DELETE', '/me/email-change', { cookie })).status).toBe(204)
    expect((await api('GET', '/me', { cookie })).data.pendingEmail).toBeNull()
    expect((await sql`select count(*)::int as n from email_tokens where purpose = 'change'`)[0].n).toBe(0)
  })
})

describe('passkeys', () => {
  test('rename', async () => {
    const { id, cookie } = await person()
    const [k] = await sql`insert into passkeys (user_id, name, credential_id, public_key) values (${id}, 'Old', ${new Uint8Array([1, 2])}, ${new Uint8Array([3])}) returning id::text`
    const r = await api('PATCH', `/me/passkeys/${k.id}`, { cookie, body: { name: 'Laptop' } })
    expect(r.status).toBe(200)
    expect(r.data.name).toBe('Laptop')
    expect((await api('PATCH', `/me/passkeys/${k.id}`, { cookie, body: { name: '' } })).status).toBe(422)
    const other = await user({ username: 'bea' })
    expect((await api('PATCH', `/me/passkeys/${k.id}`, { cookie: await signIn(other.id), body: { name: 'Mine' } })).status).toBe(404)
  })
})

describe('recovery codes', () => {
  test('count and regenerate with a password or a code', async () => {
    const { id, cookie } = await person()
    expect((await api('GET', '/me/recovery-codes', { cookie })).data).toEqual({ enabled: false, remaining: 0 })
    expect((await api('POST', '/me/recovery-codes', { cookie, body: { password: 'correct horse' } })).status).toBe(409)
    const { secret } = await withTwoFactor(cookie)
    await sql`update recovery_codes set used_at = now() where id = (select min(id) from recovery_codes where user_id = ${id})`
    expect((await api('GET', '/me/recovery-codes', { cookie })).data).toEqual({ enabled: true, remaining: 9 })
    expect((await api('POST', '/me/recovery-codes', { cookie, body: { password: 'wrong' } })).status).toBe(422)
    const r = await api('POST', '/me/recovery-codes', { cookie, body: { password: 'correct horse' } })
    expect(r.status).toBe(200)
    expect(r.data.recoveryCodes).toHaveLength(10)
    expect((await api('GET', '/me/recovery-codes', { cookie })).data.remaining).toBe(10)
    await sql`update users set totp_last_step = 0 where id = ${id}`
    const byCode = await api('POST', '/me/recovery-codes', { cookie, body: { code: await totp(secret) } })
    expect(byCode.status).toBe(200)
    expect(byCode.data.recoveryCodes).not.toEqual(r.data.recoveryCodes)
    expect((await api('POST', '/me/recovery-codes', { cookie, body: { code: '000000' } })).status).toBe(422)
  })
})

describe('notifications', () => {
  test('delete one', async () => {
    const { id, cookie } = await person()
    const [n] = await sql`insert into notifications (user_id, kind, title) values (${id}, 'crash', 'It fell over') returning id::text`
    const other = await user({ username: 'bea' })
    expect((await api('DELETE', `/me/notifications/${n.id}`, { cookie: await signIn(other.id) })).status).toBe(404)
    expect((await api('DELETE', `/me/notifications/${n.id}`, { cookie })).status).toBe(204)
    expect((await api('DELETE', `/me/notifications/${n.id}`, { cookie })).status).toBe(404)
  })

  test('Discord webhook and quiet hours', async () => {
    const { cookie } = await person()
    const d = await api('GET', '/me/notification-prefs', { cookie })
    expect(d.data).toMatchObject({ discord: { set: false, error: null }, email: { ready: false, reason: 'off' }, quietHours: null })
    const hook = 'https://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz_ABCDEF-123'
    const r = await api('PUT', '/me/notification-prefs', { cookie, body: { webhookUrl: hook, quietHours: { from: '22:00', to: '07:30', tz: 'Europe/Berlin' } } })
    expect(r.status).toBe(200)
    expect(r.data).toMatchObject({ discord: { set: true, error: null }, quietHours: { from: '22:00', to: '07:30', tz: 'Europe/Berlin' } })
    expect(JSON.stringify(r.data)).not.toContain('abcdefghijklmnopqrstuvwxyz')
    expect((await sql`select notify_webhook_url from users where notify_webhook_enc is not null`)[0].notify_webhook_url).toBeNull()
    expect(r.data.prefs).toHaveLength(6)
    expect((await api('PUT', '/me/notification-prefs', { cookie, body: { webhookUrl: 'https://evil.example.com/api/webhooks/1/x' } })).data.error.field).toBe('webhookUrl')
    expect((await api('PUT', '/me/notification-prefs', { cookie, body: { webhookUrl: 'http://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz' } })).status).toBe(422)
    expect((await api('PUT', '/me/notification-prefs', { cookie, body: { quietHours: { from: '25:00', to: '07:00', tz: 'UTC' } } })).data.error.field).toBe('quietHours.from')
    expect((await api('PUT', '/me/notification-prefs', { cookie, body: { quietHours: { from: '22:00', to: '07:00', tz: 'Nowhere/Land' } } })).data.error.field).toBe('quietHours.tz')
    const cleared = await api('PUT', '/me/notification-prefs', { cookie, body: { webhookUrl: null, quietHours: null } })
    expect(cleared.data).toMatchObject({ discord: { set: false }, quietHours: null })
  })
})

describe('activity', () => {
  test('rows carry the server name', async () => {
    const w = await world()
    await sql`insert into activity (server_id, actor_id, event, subject) values (${w.server.id}, ${w.owner.id}, 'server.power.start', '')`
    await sql`insert into activity (server_id, actor_id, event, subject) values (null, ${w.owner.id}, 'account.updated', '')`
    const r = await api('GET', '/me/activity', { cookie: w.cookie })
    const power = r.data.items.find((x: any) => x.event === 'server.power.start')
    expect(power).toMatchObject({ server: 'smp00001', serverName: 'Survival SMP' })
    expect(r.data.items.find((x: any) => x.event === 'account.updated')).toMatchObject({ server: null, serverName: null })
  })
})
