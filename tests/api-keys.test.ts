import { beforeEach, describe, expect, test } from 'bun:test'
import { sql } from '../src/lib/db'
import { address, scopesFor } from '../src/lib/keys'
import { resetLimits } from '../src/lib/ratelimit'
import { api, signIn, user } from './helpers'

beforeEach(() => resetLimits())

const bearer = (token: string, ip = '203.0.113.9') => ({ authorization: `Bearer ${token}`, 'x-forwarded-for': ip })

async function boss() {
  const u = await user({ username: 'boss', admin: true })
  return { ...u, cookie: await signIn(u.id) }
}

describe('what a key may list', () => {
  test('addresses and ranges', () => {
    expect(address('203.0.113.4')).toBe('203.0.113.4/32')
    expect(address(' 203.0.113.0/24 ')).toBe('203.0.113.0/24')
    expect(address('2001:db8::/32')).toBe('2001:db8::/32')
    for (const v of ['', 'example.com', '203.0.113.4/33', '203.0.113.4/', '1.2.3', '::1/129', 'fe80::1%eth0', 5, null]) expect(() => address(v), String(v)).toThrow()
  })

  test('nobody can give a key more than they have', () => {
    const none = { admin: false, perms: [] }
    expect(scopesFor(['console.read', '*'], none)).toEqual(['console.read', '*'])
    for (const s of ['admin', 'admin.users']) expect(() => scopesFor([s], none)).toThrow()
    expect(scopesFor(['admin.users'], { admin: false, perms: ['admin.users'] })).toEqual(['admin.users'])
    expect(() => scopesFor(['admin.nodes'], { admin: false, perms: ['admin.users'] })).toThrow()
    expect(scopesFor(['admin', 'admin.nodes'], { admin: true, perms: [] })).toEqual(['admin', 'admin.nodes'])
    expect(() => scopesFor(['admin.everything'], { admin: true, perms: [] })).toThrow()
  })
})

describe('keys for the panel', () => {
  test('are shown once, listed with their owner and can be revoked', async () => {
    const a = await boss()
    const r = await api('POST', '/admin/api-keys', { cookie: a.cookie, body: { name: 'WHMCS', scopes: ['admin.users', 'admin.servers'] } })
    expect(r.status).toBe(201)
    expect(r.data.key).toMatchObject({ name: 'WHMCS', application: true, usedAt: null, owner: { id: a.id, username: 'boss' } })
    expect((await api('GET', '/admin/users', { headers: bearer(r.data.token) })).status).toBe(200)
    expect((await api('GET', '/admin/nodes', { headers: bearer(r.data.token) })).status).toBe(403)
    const list = await api('GET', '/admin/api-keys?kind=application', { cookie: a.cookie })
    expect(list.data.items[0]).toMatchObject({ usedIp: '203.0.113.9' })
    expect(JSON.stringify(list.data)).not.toContain(r.data.token.split('.')[1])
    expect((await api('GET', '/me/api-keys', { cookie: a.cookie })).data).toEqual([])
    expect((await api('DELETE', `/admin/api-keys/${r.data.key.id}`, { cookie: a.cookie })).status).toBe(204)
    expect((await api('GET', '/admin/users', { headers: bearer(r.data.token) })).status).toBe(401)
    const log = await sql`select action, before, after from audit_log order by id`
    expect(log.map((l: { action: string }) => l.action)).toEqual(['api_keys.create', 'api_keys.delete'])
    expect(JSON.stringify(log)).not.toContain(r.data.token.split('.')[1])
  })

  test('can not be made or removed with a key, and lose their power with their owner', async () => {
    const a = await boss()
    const { data } = await api('POST', '/admin/api-keys', { cookie: a.cookie, body: { name: 'all', scopes: ['*'] } })
    expect((await api('POST', '/admin/api-keys', { headers: bearer(data.token), body: { name: 'more', scopes: ['*'] } })).status).toBe(403)
    expect((await api('DELETE', `/admin/api-keys/${data.key.id}`, { headers: bearer(data.token) })).status).toBe(403)
    await sql`update users set admin = false where id = ${a.id}`
    expect((await api('GET', '/admin/users', { headers: bearer(data.token) })).status).toBe(403)
    await sql`update users set suspended_at = now() where id = ${a.id}`
    expect((await api('GET', '/me', { headers: bearer(data.token) })).status).toBe(403)
  })
})

describe('where a key works', () => {
  test('only from its addresses', async () => {
    const a = await boss()
    const { data } = await api('POST', '/me/api-keys', { cookie: a.cookie, body: { name: 'bot', scopes: ['*'], allowedIps: ['203.0.113.77/24', '2001:db8:1::5'] } })
    expect(data.key.allowedIps).toEqual(['203.0.113.0/24', '2001:db8:1::5'])
    expect((await api('GET', '/me', { headers: bearer(data.token) })).status).toBe(200)
    expect((await api('GET', '/me', { headers: bearer(data.token, '2001:db8:1::5') })).status).toBe(200)
    const other = await api('GET', '/me', { headers: bearer(data.token, '198.51.100.1') })
    expect(other.status).toBe(403)
    expect(other.data.error.code).toBe('key_address')
    const wrong = await api('GET', '/me', { headers: bearer(`${data.key.prefix}.wrong`, '198.51.100.1') })
    expect(wrong.status).toBe(401)
  })

  test('guessing is slowed down per address', async () => {
    const a = await boss()
    const { data } = await api('POST', '/me/api-keys', { cookie: a.cookie, body: { name: 'bot', scopes: ['*'] } })
    for (let i = 0; i < 60; i++) expect((await api('GET', '/me', { headers: bearer(`${data.key.prefix}.guess${i}`) })).status).toBe(401)
    expect((await api('GET', '/me', { headers: bearer(`${data.key.prefix}.again`) })).status).toBe(429)
    expect((await api('GET', '/me', { headers: bearer(data.token, '198.51.100.1') })).status).toBe(200)
  })
})

test('a key can not touch the account it belongs to', async () => {
  const a = await boss()
  const { data } = await api('POST', '/me/api-keys', { cookie: a.cookie, body: { name: 'bot', scopes: ['*'] } })
  const headers = bearer(data.token)
  const [s] = (await api('GET', '/me/sessions', { cookie: a.cookie })).data
  expect((await api('PATCH', '/me', { headers, body: { username: 'other' } })).status).toBe(403)
  expect((await api('DELETE', `/me/sessions/${s.id}`, { headers })).status).toBe(403)
  expect((await api('DELETE', `/me/api-keys/${data.key.id}`, { headers })).status).toBe(403)
  expect((await api('PUT', '/me/notification-prefs', { headers, body: { webhookUrl: null } })).status).toBe(403)
  expect((await api('GET', '/me', { headers })).data.username).toBe('boss')
})
