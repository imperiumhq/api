import { describe, expect, test } from 'bun:test'
import { adminPermissions, allPermissions } from '../contract/permissions'
import { routes } from '../contract/routes'
import { accountReach, actsAsAdmin, areaOf, keyAllows } from '../src/lib/scopes'

const key = (...scopes: string[]) => ({ via: 'api' as const, scopes })

describe('API key scopes', () => {
  test('a session is never limited', () => {
    for (const p of [...allPermissions, ...adminPermissions, 'admin' as const]) expect(keyAllows({ via: 'session' }, p)).toBe(true)
  })

  test('a key does what it lists and nothing else', () => {
    expect(keyAllows(key('console.read'), 'console.read')).toBe(true)
    expect(keyAllows(key('console.read'), 'console.send')).toBe(false)
    for (const p of [...adminPermissions, 'admin' as const]) expect(keyAllows(key(...allPermissions), p), p).toBe(false)
  })

  test('a key without scopes can do nothing', () => {
    expect(keyAllows(key(), 'console.read')).toBe(false)
    expect(keyAllows({ via: 'api' }, 'admin')).toBe(false)
  })

  test('the star opens everything, admin opens the admin area only', () => {
    for (const p of [...allPermissions, ...adminPermissions, 'admin' as const]) expect(keyAllows(key('*'), p), p).toBe(true)
    for (const p of adminPermissions) expect(keyAllows(key('admin'), p), p).toBe(true)
    expect(keyAllows(key('admin'), 'files.read')).toBe(false)
    expect(keyAllows(key('admin.users'), 'admin')).toBe(false)
  })

  test('an admin key only counts as an admin with the admin scope', () => {
    const user = { admin: true }
    expect(actsAsAdmin({ via: 'session', user })).toBe(true)
    expect(actsAsAdmin({ ...key('*'), user })).toBe(true)
    expect(actsAsAdmin({ ...key('admin.users'), user })).toBe(false)
    expect(actsAsAdmin({ ...key('*'), user: { admin: false } })).toBe(false)
  })
})

describe('account routes', () => {
  const own = routes.filter((r) => r.path.startsWith('/me'))
  const at = (r: { path: string }) => r.path.replace(/:[a-zA-Z]+/g, '7')

  test('a narrow key may only see who it belongs to', () => {
    for (const r of own) expect(accountReach(key(...allPermissions, 'admin'), r.method, at(r)), `${r.method} ${r.path}`).toBe(r.method === 'GET' && ['/me', '/me/limits'].includes(r.path) ? 'ok' : 'key')
  })

  test('a full key reads everything but never changes the account', () => {
    const open = own.filter((r) => r.method !== 'GET' && accountReach(key('*'), r.method, at(r)) === 'ok').map((r) => `${r.method} ${r.path}`)
    expect(open.sort()).toEqual(['DELETE /me/notifications/:notification', 'POST /me/notifications/read', 'PUT /me/appearance', 'PUT /me/folders'])
    for (const r of own.filter((r) => r.method === 'GET')) expect(accountReach(key('*'), 'GET', at(r))).toBe('ok')
  })

  test('staff signed in as someone never see or change how that person signs in', () => {
    const staff = { via: 'session' as const, staff: { id: '1' } }
    for (const r of own) if (r.method !== 'GET' || /passkeys|sessions|keys|connections|recovery|prefs/.test(r.path)) expect(accountReach(staff, r.method, at(r)), `${r.method} ${r.path}`).toBe('staff')
    expect(accountReach(staff, 'GET', '/me')).toBe('ok')
  })
})

describe('the area of an admin route', () => {
  test('comes from the contract for every route', () => {
    for (const r of routes.filter((r) => r.path.startsWith('/admin/'))) {
      const want = r.perm?.startsWith('admin.') ? r.perm : null
      expect(areaOf(r.method, r.path.replace(/:[a-zA-Z]+/g, '7')), `${r.method} ${r.path}`).toBe(want as never)
    }
  })

  test('is unknown for anything the contract does not list', () => {
    expect(areaOf('GET', '/admin/users/')).toBeNull()
    expect(areaOf('HEAD', '/admin/users')).toBeNull()
    expect(areaOf('GET', '/admin/nothing')).toBeNull()
  })
})
