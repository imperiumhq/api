import { describe, expect, test } from 'bun:test'
import { adminPermissions, allPermissions } from '../contract/permissions'
import { routes } from '../contract/routes'
import { actsAsAdmin, areaOf, keyAllows } from '../src/lib/scopes'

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
