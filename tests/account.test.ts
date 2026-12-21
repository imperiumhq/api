import { beforeEach, describe, expect, test } from 'bun:test'
import { hash, open } from '../src/lib/crypto'
import { sql } from '../src/lib/db'
import { outbox } from '../src/lib/mail'
import { resetLimits } from '../src/lib/ratelimit'
import { totp } from '../src/lib/totp'
import { api, signIn, user, world } from './helpers'

beforeEach(() => {
  resetLimits()
  outbox.length = 0
})

async function person(password = 'correct horse') {
  const u = await user({ username: 'alex', password })
  return { ...u, cookie: await signIn(u.id) }
}

const ED25519 = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIE21jont6stL2KuNatVZ3cA47mdUK+nOto7Ke/azCqjb me@laptop'
const ECDSA = 'ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBOPFYnemzGrmkEZmbrllM6iPXcOIOzb8qVzv7qv0KFbaz63S70ZCMKpIZ0OAMu4pTcBK7jRkiQO93J6ZHdBtVsc= work'
const RSA3072 =
  'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQC0GqI0GotxkqB80wHlaeeXiZ9NLO+0eG/lOMGsbB3qcRN4NWjq7V+KwFt2Fuy9fp9OmIS/skBMWQ5qHdzyVq4x56pR7PsOJxXse1GQ9iWVU92az2hDUUM4A3KtA2D9X5xkq2d8iy4y/YpgLiNflDy2x73gro3IfFwC1VnoFdjI1bjNznC0CU7d08YarOAtVvZW0DnxMTqDtfKf3UaicQvAyo5ZajoTq1RYZhHAAwyyNqRW2E8ECM0z0U6wegUNbBlVXlHfQUDayBBgrISngMnIkDDsBVMjcM9R7TVk+eXmgvgm5pW6qWEbli6CO5bx5jD0FhXKWxFyGRBkPMIHpBPjnhx4si7OpSV7S9IoTGfAI/IPR4KYViW68HynGfrARySrNRPH7xj1SukSOZybf97ZpSZ5CeUOhoPcD+wrb2FvkfHBtgsAozgjcKAujwCPl8w5I8IlksFIpdYGTlhTjABNcHHiOpnf1CUXql9uyjY1Uy6lkun48dTcgX0YlmxI7JE= rsa@box'
const RSA1024 =
  'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAAAgQCqk2Fr/WnIyHvYohdhuRxcyxYJ55rBat/Optp9Oicf/Vx2XwdI4tKHyLM5i1+DAYvV63wk68wBw9sUbNP2dyULC/3d0OwhBseESdbip7Y1oatL/5AaWg1r3kOkZo2273U9Q6SlNWgbppc10s3rhrXkQTVAltTfZ7XB6zFJ323cIw== small'

describe('me', () => {
  test('needs a session', async () => {
    const r = await api('GET', '/me')
    expect(r.status).toBe(401)
    expect(r.data.error.code).toBe('unauthenticated')
  })

  test('shows the account', async () => {
    const { id, cookie } = await person()
    const r = await api('GET', '/me', { cookie })
    expect(r.data).toEqual({ id, username: 'alex', email: 'alex@example.com', name: 'alex', admin: false, twoFactor: false, emailVerified: true, appearance: {}, hasPassword: true, createdAt: expect.any(String), avatar: null, locale: 'en', timeZone: 'UTC', pendingEmail: null, adminRole: null, canCreate: false, staff: null })
  })

  test('updates name and username', async () => {
    const { id, cookie } = await person()
    const r = await api('PATCH', '/me', { cookie, body: { name: 'Alex Doe', username: 'alexd' } })
    expect(r.status).toBe(200)
    expect(r.data.name).toBe('Alex Doe')
    expect(r.data.username).toBe('alexd')
    const [a] = await sql`select event, server_id from activity where actor_id = ${id}`
    expect(a).toEqual({ event: 'account.updated', server_id: null })
  })

  test('refuses a taken or invalid username', async () => {
    const { cookie } = await person()
    await user({ username: 'taken' })
    expect((await api('PATCH', '/me', { cookie, body: { username: 'TAKEN' } })).status).toBe(409)
    const bad = await api('PATCH', '/me', { cookie, body: { username: 'no spaces' } })
    expect(bad.status).toBe(422)
    expect(bad.data.error.field).toBe('username')
    expect((await api('PATCH', '/me', { cookie, body: { name: 'x'.repeat(65) } })).status).toBe(422)
    expect((await api('PATCH', '/me', { cookie, body: { username: 'ALEX' } })).data.username).toBe('ALEX')
  })

  test('blocks suspended users', async () => {
    const { id, cookie } = await person()
    await sql`update users set suspended_at = now() where id = ${id}`
    expect((await api('GET', '/me', { cookie })).status).toBe(403)
  })
})

describe('password', () => {
  test('needs the current password and signs out other sessions', async () => {
    const { id, cookie } = await person()
    const other = await signIn(id)
    expect((await api('PUT', '/me/password', { cookie, body: { current: 'wrong one', password: 'brand new password' } })).status).toBe(422)
    expect((await api('PUT', '/me/password', { cookie, body: { password: 'brand new password' } })).data.error.field).toBe('current')
    expect((await api('PUT', '/me/password', { cookie, body: { current: 'correct horse', password: 'short' } })).data.error.field).toBe('password')
    expect((await api('PUT', '/me/password', { cookie, body: { current: 'correct horse', password: 'brand new password' } })).status).toBe(204)
    expect((await api('GET', '/me', { cookie })).status).toBe(200)
    expect((await api('GET', '/me', { cookie: other })).status).toBe(401)
    expect((await api('POST', '/auth/login', { body: { login: 'alex', password: 'brand new password' } })).status).toBe(200)
  })

  test('lets an account without a password set one', async () => {
    const u = await user({ username: 'oauthonly' })
    const cookie = await signIn(u.id)
    expect((await api('PUT', '/me/password', { cookie, body: { password: 'first password' } })).status).toBe(204)
    expect((await api('POST', '/auth/login', { body: { login: 'oauthonly', password: 'first password' } })).status).toBe(200)
  })

  test('cannot be changed with an API key', async () => {
    const { cookie } = await person()
    const key = await api('POST', '/me/api-keys', { cookie, body: { name: 'ci', scopes: ['*'] } })
    const r = await api('PUT', '/me/password', { headers: { authorization: `Bearer ${key.data.token}` }, body: { current: 'correct horse', password: 'brand new password' } })
    expect(r.status).toBe(403)
  })
})

describe('email', () => {
  test('sends a confirm link to the new address and switches on confirm', async () => {
    const { id, cookie } = await person()
    expect((await api('PUT', '/me/email', { cookie, body: { email: 'new@example.com', password: 'nope' } })).status).toBe(422)
    const r = await api('PUT', '/me/email', { cookie, body: { email: 'New@Example.com', password: 'correct horse' } })
    expect(r.status).toBe(202)
    expect((await api('GET', '/me', { cookie })).data.email).toBe('alex@example.com')
    const confirm = outbox.find((m) => m.to === 'new@example.com')!
    expect(outbox.some((m) => m.to === 'alex@example.com')).toBe(true)
    const t = confirm.text.match(/token=([A-Za-z0-9_-]+)/)![1]!
    const [row] = await sql`select purpose, new_email from email_tokens where token_hash = ${hash(t)}`
    expect(row).toEqual({ purpose: 'change', new_email: 'new@example.com' })
    const v = await api('POST', '/auth/verify-email', { body: { token: t } })
    expect(v.status).toBe(200)
    expect(v.data.email).toBe('new@example.com')
    expect((await sql`select email from users where id = ${id}`)[0].email).toBe('new@example.com')
  })

  test('does not say that an address belongs to someone else, and never moves it', async () => {
    const { cookie } = await person()
    await user({ username: 'bea' })
    expect((await api('PUT', '/me/email', { cookie, body: { email: 'bea@example.com', password: 'correct horse' } })).status).toBe(202)
    const t = outbox.find((m) => m.to === 'bea@example.com')!.text.match(/token=([A-Za-z0-9_-]+)/)![1]!
    expect((await api('POST', '/auth/verify-email', { body: { token: t } })).status).toBe(409)
    expect((await api('PUT', '/me/email', { cookie, body: { email: 'nonsense', password: 'correct horse' } })).status).toBe(422)
  })

  test('fails if the address was taken before confirming', async () => {
    const { cookie } = await person()
    await api('PUT', '/me/email', { cookie, body: { email: 'new@example.com', password: 'correct horse' } })
    const t = outbox.find((m) => m.to === 'new@example.com')!.text.match(/token=([A-Za-z0-9_-]+)/)![1]!
    await sql`insert into users (username, email) values ('sniper', 'new@example.com')`
    expect((await api('POST', '/auth/verify-email', { body: { token: t } })).status).toBe(409)
  })
})

describe('appearance', () => {
  test('saves a JSON object with a size limit', async () => {
    const { cookie } = await person()
    const r = await api('PUT', '/me/appearance', { cookie, body: { theme: 'dark', accent: '#ff0' } })
    expect(r.status).toBe(200)
    expect((await api('GET', '/me', { cookie })).data.appearance).toEqual({ theme: 'dark', accent: '#ff0' })
    expect((await api('PUT', '/me/appearance', { cookie, body: { big: 'x'.repeat(9000) } })).status).toBe(422)
    expect((await api('PUT', '/me/appearance', { cookie, body: [1, 2] })).status).toBe(422)
  })
})

describe('two-factor setup', () => {
  test('enables with a code and hands out recovery codes once', async () => {
    const { id, cookie } = await person()
    const other = await signIn(id)
    const start = await api('POST', '/me/two-factor', { cookie, body: {} })
    expect(start.status).toBe(200)
    expect(start.data.secret).toMatch(/^[A-Z2-7]{32}$/)
    expect(start.data.url).toStartWith('otpauth://totp/Imperium%3Aalex%40example.com?secret=')
    const [pending] = await sql`select totp_pending, totp_enabled_at from users where id = ${id}`
    expect(pending.totp_enabled_at).toBeNull()
    expect(Buffer.from(pending.totp_pending).toString()).not.toContain(start.data.secret)
    expect(await open(new Uint8Array(pending.totp_pending))).toBe(start.data.secret)

    expect((await api('POST', '/me/two-factor', { cookie, body: { code: '12345' } })).status).toBe(422)
    const done = await api('POST', '/me/two-factor', { cookie, body: { code: await totp(start.data.secret) } })
    expect(done.status).toBe(200)
    expect(done.data.recoveryCodes).toHaveLength(10)
    expect(new Set(done.data.recoveryCodes).size).toBe(10)
    const stored = await sql`select code_hash from recovery_codes where user_id = ${id}`
    expect(stored).toHaveLength(10)
    expect(stored.map((r: any) => r.code_hash)).toContain(hash(done.data.recoveryCodes[0].replace('-', '')))
    expect((await api('GET', '/me', { cookie })).data.twoFactor).toBe(true)
    expect((await api('GET', '/me', { cookie: other })).status).toBe(401)
    expect((await api('POST', '/me/two-factor', { cookie, body: {} })).status).toBe(409)

    const login = await api('POST', '/auth/login', { body: { login: 'alex', password: 'correct horse' } })
    expect(login.data).toEqual({ twoFactor: true })
    const pendingCookie = login.headers.getSetCookie()[0]!.split(';')[0]!
    expect((await api('POST', '/auth/two-factor', { cookie: pendingCookie, body: { code: done.data.recoveryCodes[3] } })).status).toBe(200)
  })

  test('turning it off needs the password', async () => {
    const { id, cookie } = await person()
    const start = await api('POST', '/me/two-factor', { cookie, body: {} })
    await api('POST', '/me/two-factor', { cookie, body: { code: await totp(start.data.secret) } })
    expect((await api('DELETE', '/me/two-factor', { cookie, body: { password: 'wrong' } })).status).toBe(422)
    expect((await api('DELETE', '/me/two-factor', { cookie, body: { password: 'correct horse' } })).status).toBe(204)
    expect((await api('GET', '/me', { cookie })).data.twoFactor).toBe(false)
    expect((await sql`select count(*)::int as n from recovery_codes where user_id = ${id}`)[0].n).toBe(0)
    expect((await api('DELETE', '/me/two-factor', { cookie, body: { password: 'correct horse' } })).status).toBe(422)
  })

  test('needs setup to start before a code is accepted', async () => {
    const { cookie } = await person()
    expect((await api('POST', '/me/two-factor', { cookie, body: { code: '123456' } })).status).toBe(422)
  })
})

describe('passkeys', () => {
  test('lists and removes passkeys', async () => {
    const { id, cookie } = await person()
    const [p] = await sql`insert into passkeys (user_id, name, credential_id, public_key) values (${id}, 'Phone', ${new Uint8Array([1, 2, 3])}, ${new Uint8Array([4])}) returning id::text`
    const list = await api('GET', '/me/passkeys', { cookie })
    expect(list.data).toEqual([expect.objectContaining({ id: p.id, name: 'Phone', usedAt: null })])
    const other = await user({ username: 'bea' })
    expect((await api('DELETE', `/me/passkeys/${p.id}`, { cookie: await signIn(other.id) })).status).toBe(404)
    expect((await api('DELETE', `/me/passkeys/${p.id}`, { cookie })).status).toBe(204)
    expect((await api('GET', '/me/passkeys', { cookie })).data).toEqual([])
  })

  test('will not remove the only way to sign in', async () => {
    const u = await user({ username: 'keyonly' })
    const cookie = await signIn(u.id)
    const [p] = await sql`insert into passkeys (user_id, name, credential_id, public_key) values (${u.id}, 'Phone', ${new Uint8Array([9])}, ${new Uint8Array([4])}) returning id::text`
    expect((await api('DELETE', `/me/passkeys/${p.id}`, { cookie })).status).toBe(409)
  })
})

describe('sessions', () => {
  test('lists sessions and marks the current one', async () => {
    const { id, cookie } = await person()
    await signIn(id)
    const r = await api('GET', '/me/sessions', { cookie })
    expect(r.data).toHaveLength(2)
    expect(r.data.filter((s: any) => s.current)).toHaveLength(1)
    expect(r.data[0]).toHaveProperty('userAgent')
  })

  test('revokes a session', async () => {
    const { id, cookie } = await person()
    const other = await signIn(id)
    const list = await api('GET', '/me/sessions', { cookie })
    const target = list.data.find((s: any) => !s.current)
    expect((await api('DELETE', `/me/sessions/${target.id}`, { cookie })).status).toBe(204)
    expect((await api('GET', '/me', { cookie: other })).status).toBe(401)
    expect((await api('GET', '/me', { cookie })).status).toBe(200)
    expect((await api('DELETE', `/me/sessions/${target.id}`, { cookie })).status).toBe(404)
  })

  test('cannot revoke another user session', async () => {
    const { cookie } = await person()
    const bea = await user({ username: 'bea' })
    const beaCookie = await signIn(bea.id)
    const [s] = await sql`select id from sessions where user_id = ${bea.id}`
    expect((await api('DELETE', `/me/sessions/${s.id}`, { cookie })).status).toBe(404)
    expect((await api('GET', '/me', { cookie: beaCookie })).status).toBe(200)
  })
})

describe('api keys', () => {
  test('creates a key that works once shown', async () => {
    const { id, cookie } = await person()
    const r = await api('POST', '/me/api-keys', { cookie, body: { name: 'deploy bot', scopes: ['console.read', 'power.start'] } })
    expect(r.status).toBe(201)
    expect(r.data.key.prefix).toMatch(/^imp_[a-z0-9]{8}$/)
    expect(r.data.token).toStartWith(`${r.data.key.prefix}.`)
    const [row] = await sql`select secret_hash, scopes from api_keys where user_id = ${id}`
    expect(row.secret_hash).toBe(hash(r.data.token.split('.')[1]))
    expect(row.scopes).toEqual(['console.read', 'power.start'])
    const me = await api('GET', '/me', { headers: { authorization: `Bearer ${r.data.token}` } })
    expect(me.status).toBe(200)
    expect(me.data.id).toBe(id)
    const list = await api('GET', '/me/api-keys', { cookie })
    expect(list.data).toHaveLength(1)
    expect(JSON.stringify(list.data)).not.toContain(r.data.token.split('.')[1])
    expect(list.data[0].usedAt).not.toBeNull()
  })

  test('checks scopes', async () => {
    const { cookie } = await person()
    expect((await api('POST', '/me/api-keys', { cookie, body: { name: 'x', scopes: [] } })).status).toBe(422)
    expect((await api('POST', '/me/api-keys', { cookie, body: { name: 'x', scopes: ['root.everything'] } })).status).toBe(422)
    expect((await api('POST', '/me/api-keys', { cookie, body: { name: 'x' } })).status).toBe(422)
    expect((await api('POST', '/me/api-keys', { cookie, body: { name: 'x', scopes: ['*'] } })).status).toBe(201)
  })

  test('scopes limit what the key can do on a server', async () => {
    const w = await world()
    const r = await api('POST', '/me/api-keys', { cookie: w.cookie, body: { name: 'ro', scopes: ['files.read'] } })
    const { access } = await import('../src/lib/servers')
    const { Hono } = await import('hono')
    const { authenticate } = await import('../src/lib/auth')
    const { onError } = await import('../src/lib/http')
    const probe = new Hono()
    probe.use(authenticate)
    probe.onError(onError)
    probe.get('/s/:id', async (c) => (await access(c, 'power.start'), c.json({ ok: true })))
    const res = await probe.request(`/s/${w.server.short_id}`, { headers: { authorization: `Bearer ${r.data.token}` } })
    expect(res.status).toBe(403)
  })

  test('expired keys stop working and keys can be deleted', async () => {
    const { cookie } = await person()
    expect((await api('POST', '/me/api-keys', { cookie, body: { name: 'old', scopes: ['*'], expiresAt: '2001-01-01T00:00:00Z' } })).status).toBe(422)
    const r = await api('POST', '/me/api-keys', { cookie, body: { name: 'soon', scopes: ['*'], expiresAt: new Date(Date.now() + 86400000).toISOString() } })
    expect(r.data.key.expiresAt).not.toBeNull()
    await sql`update api_keys set expires_at = now() - interval '1 second'`
    expect((await api('GET', '/me', { headers: { authorization: `Bearer ${r.data.token}` } })).status).toBe(401)
    expect((await api('DELETE', `/me/api-keys/${r.data.key.id}`, { cookie })).status).toBe(204)
    expect((await api('DELETE', `/me/api-keys/${r.data.key.id}`, { cookie })).status).toBe(404)
  })

  test('an API key cannot mint more keys', async () => {
    const { cookie } = await person()
    const r = await api('POST', '/me/api-keys', { cookie, body: { name: 'x', scopes: ['*'] } })
    expect((await api('POST', '/me/api-keys', { headers: { authorization: `Bearer ${r.data.token}` }, body: { name: 'y', scopes: ['*'] } })).status).toBe(403)
  })
})

describe('ssh keys', () => {
  test('adds keys with the same fingerprint ssh-keygen shows', async () => {
    const { cookie } = await person()
    const ed = await api('POST', '/me/ssh-keys', { cookie, body: { name: 'Laptop', publicKey: ED25519 } })
    expect(ed.status).toBe(201)
    expect(ed.data.fingerprint).toBe('SHA256:fxr2703IsF7cfxKhfJJtxPtaRo4hyvLg81dTUyV0VSg')
    expect(ed.data.publicKey).toBe(ED25519.split(' ').slice(0, 2).join(' '))
    const ec = await api('POST', '/me/ssh-keys', { cookie, body: { publicKey: ECDSA } })
    expect(ec.data.fingerprint).toBe('SHA256:TDFsQnC1Pu4dE1rEBjG2kF+burZ3Ig9cfOmvwJjkG/E')
    expect(ec.data.name).toBe('work')
    const rsa = await api('POST', '/me/ssh-keys', { cookie, body: { name: 'Box', publicKey: RSA3072 } })
    expect(rsa.data.fingerprint).toBe('SHA256:uBX69GAmgHwuogxNysap+iilQ/D4JogUae1lbp0joGE')
    expect((await api('GET', '/me/ssh-keys', { cookie })).data).toHaveLength(3)
  })

  test('rejects bad, weak and duplicate keys', async () => {
    const { cookie } = await person()
    expect((await api('POST', '/me/ssh-keys', { cookie, body: { name: 'x', publicKey: 'hello world' } })).status).toBe(422)
    expect((await api('POST', '/me/ssh-keys', { cookie, body: { name: 'x', publicKey: 'ssh-ed25519 AAAA' } })).status).toBe(422)
    expect((await api('POST', '/me/ssh-keys', { cookie, body: { name: 'x', publicKey: ED25519.replace('ssh-ed25519', 'ssh-rsa') } })).status).toBe(422)
    const weak = await api('POST', '/me/ssh-keys', { cookie, body: { name: 'x', publicKey: RSA1024 } })
    expect(weak.status).toBe(422)
    expect(weak.data.error.message).toContain('2048')
    expect((await api('POST', '/me/ssh-keys', { cookie, body: { name: 'a', publicKey: ED25519 } })).status).toBe(201)
    expect((await api('POST', '/me/ssh-keys', { cookie, body: { name: 'b', publicKey: ED25519 } })).status).toBe(409)
  })

  test('deletes only my keys', async () => {
    const { cookie } = await person()
    const k = await api('POST', '/me/ssh-keys', { cookie, body: { name: 'a', publicKey: ED25519 } })
    const bea = await user({ username: 'bea' })
    expect((await api('DELETE', `/me/ssh-keys/${k.data.id}`, { cookie: await signIn(bea.id) })).status).toBe(404)
    expect((await api('DELETE', `/me/ssh-keys/${k.data.id}`, { cookie })).status).toBe(204)
  })
})

describe('connections', () => {
  test('unlinks when another way to sign in is left', async () => {
    const { id, cookie } = await person()
    await sql`insert into oauth_links (user_id, provider, subject, handle) values (${id}, 'github', '1', 'alex')`
    expect((await api('GET', '/me/connections', { cookie })).data).toEqual([expect.objectContaining({ provider: 'github', handle: 'alex' })])
    expect((await api('DELETE', '/me/connections/github', { cookie })).status).toBe(204)
    expect((await api('DELETE', '/me/connections/github', { cookie })).status).toBe(404)
    expect((await api('DELETE', '/me/connections/myspace', { cookie })).status).toBe(404)
  })

  test('refuses to unlink the last way to sign in', async () => {
    const u = await user({ username: 'oauthonly' })
    const cookie = await signIn(u.id)
    await sql`insert into oauth_links (user_id, provider, subject) values (${u.id}, 'discord', '1')`
    const r = await api('DELETE', '/me/connections/discord', { cookie })
    expect(r.status).toBe(409)
    await sql`insert into oauth_links (user_id, provider, subject) values (${u.id}, 'google', '2')`
    expect((await api('DELETE', '/me/connections/discord', { cookie })).status).toBe(204)
  })
})

describe('notifications', () => {
  test('pages newest first and marks read', async () => {
    const { id, cookie } = await person()
    for (let i = 1; i <= 30; i++) await sql`insert into notifications (user_id, kind, title) values (${id}, 'backup', ${`n${i}`})`
    const bea = await user({ username: 'bea' })
    await sql`insert into notifications (user_id, kind, title) values (${bea.id}, 'crash', 'not yours')`
    const first = await api('GET', '/me/notifications?limit=20', { cookie })
    expect(first.data.items).toHaveLength(20)
    expect(first.data.items[0].title).toBe('n30')
    expect(first.data.unread).toBe(30)
    expect(first.data.next).not.toBeNull()
    const second = await api('GET', `/me/notifications?limit=20&cursor=${first.data.next}`, { cookie })
    expect(second.data.items).toHaveLength(10)
    expect(second.data.items.at(-1).title).toBe('n1')
    expect(second.data.next).toBeNull()

    expect((await api('POST', '/me/notifications/read', { cookie, body: { ids: [first.data.items[0].id] } })).status).toBe(204)
    expect((await api('GET', '/me/notifications?limit=1', { cookie })).data.items[0].read).toBe(true)
    expect((await api('POST', '/me/notifications/read', { cookie, body: { ids: ['abc'] } })).status).toBe(422)
    await api('POST', '/me/notifications/read', { cookie, body: {} })
    expect((await api('GET', '/me/notifications', { cookie })).data.unread).toBe(0)
    expect((await sql`select read_at from notifications where user_id = ${bea.id}`)[0].read_at).toBeNull()
  })

  test('prefs have defaults and save', async () => {
    const { cookie } = await person()
    const d = await api('GET', '/me/notification-prefs', { cookie })
    expect(d.data.prefs.find((p: any) => p.event === 'crash')).toEqual({ event: 'crash', email: true, push: true, discord: false })
    const r = await api('PUT', '/me/notification-prefs', { cookie, body: { prefs: [{ event: 'crash', email: false, push: true, discord: true }] } })
    expect(r.status).toBe(200)
    expect(r.data.prefs.find((p: any) => p.event === 'crash')).toEqual({ event: 'crash', email: false, push: true, discord: true })
    expect((await api('PUT', '/me/notification-prefs', { cookie, body: { prefs: [{ event: 'party', email: true, push: true, discord: true }] } })).status).toBe(422)
    expect((await api('PUT', '/me/notification-prefs', { cookie, body: { prefs: [{ event: 'crash', email: 'yes', push: true, discord: true }] } })).status).toBe(422)
  })
})

describe('activity', () => {
  test('shows only things I did, newest first', async () => {
    const { id, cookie } = await person()
    const bea = await user({ username: 'bea' })
    for (let i = 0; i < 3; i++) await sql`insert into activity (actor_id, event, subject, ip) values (${id}, ${`e${i}`}, 's', '192.0.2.1')`
    await sql`insert into activity (actor_id, event) values (${bea.id}, 'theirs')`
    const r = await api('GET', '/me/activity?limit=2', { cookie })
    expect(r.data.items.map((a: any) => a.event)).toEqual(['e2', 'e1'])
    expect(r.data.items[0]).toEqual(expect.objectContaining({ subject: 's', ip: '192.0.2.1', actor: { kind: 'user', name: 'alex' } }))
    const next = await api('GET', `/me/activity?limit=2&cursor=${r.data.next}`, { cookie })
    expect(next.data.items.map((a: any) => a.event)).toEqual(['e0'])
    expect(next.data.next).toBeNull()
  })
})

describe('folders', () => {
  test('replaces the list and keeps ids', async () => {
    const { cookie } = await person()
    const a = await api('PUT', '/me/folders', { cookie, body: { folders: [{ name: 'Survival' }, { name: 'Modded' }] } })
    expect(a.data.map((f: any) => f.name)).toEqual(['Survival', 'Modded'])
    const [s, m] = a.data
    const b = await api('PUT', '/me/folders', { cookie, body: { folders: [{ id: m.id, name: 'Survival' }, { id: s.id, name: 'Modded' }, { name: 'Events' }] } })
    expect(b.status).toBe(200)
    expect(b.data).toEqual([
      { id: m.id, name: 'Survival', sort: 0 },
      { id: s.id, name: 'Modded', sort: 1 },
      expect.objectContaining({ name: 'Events', sort: 2 }),
    ])
    const c = await api('PUT', '/me/folders', { cookie, body: { folders: [{ id: s.id, name: 'Only' }] } })
    expect(c.data).toEqual([{ id: s.id, name: 'Only', sort: 0 }])
    expect((await api('GET', '/me/folders', { cookie })).data).toEqual(c.data)
  })

  test('rejects duplicates and other people folders', async () => {
    const { cookie } = await person()
    expect((await api('PUT', '/me/folders', { cookie, body: { folders: [{ name: 'A' }, { name: 'a' }] } })).status).toBe(422)
    const bea = await user({ username: 'bea' })
    const [f] = await sql`insert into folders (user_id, name) values (${bea.id}, 'hers') returning id::text`
    expect((await api('PUT', '/me/folders', { cookie, body: { folders: [{ id: f.id, name: 'mine now' }] } })).status).toBe(422)
    expect((await sql`select name from folders where id = ${f.id}`)[0].name).toBe('hers')
  })
})
