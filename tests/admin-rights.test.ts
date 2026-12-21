import { describe, expect, test } from 'bun:test'
import { adminAreas, adminPermissions, holdsAdmin, includesRight, rightsIn, type AdminPermission } from '../contract/permissions'
import { routes } from '../contract/routes'
import { scopesFor } from '../src/lib/keys'
import { adminPerms } from '../src/lib/roles'
import { areaOf, keyAllows } from '../src/lib/scopes'

const adminRoutes = routes.filter((r) => r.path.startsWith('/admin/') && r.perm?.startsWith('admin.'))
const areaName = (p: string) => p.split('.').slice(0, 2).join('.')

describe('rights inside an area', () => {
  test('a role from before keeps every route of its area', () => {
    for (const area of adminAreas) for (const r of adminRoutes) expect(holdsAdmin([area], r.perm as AdminPermission)).toBe(areaName(r.perm!) === area)
  })

  test('looking allows only reading', () => {
    for (const area of adminAreas.filter((a) => rightsIn(a).length))
      for (const r of adminRoutes.filter((x) => areaName(x.perm!) === area)) expect([`${r.method} ${r.path}`, holdsAdmin([`${area}.read`], r.perm as AdminPermission)]).toEqual([`${r.method} ${r.path}`, r.method === 'GET'])
  })

  test('any part includes looking, and no part includes another', () => {
    expect(holdsAdmin(['admin.servers.power'], 'admin.servers.read')).toBe(true)
    expect(holdsAdmin(['admin.servers.edit'], 'admin.servers.delete')).toBe(false)
    expect(holdsAdmin(['admin.servers.edit'], 'admin.servers')).toBe(false)
    expect(holdsAdmin(['admin.servers.edit'], 'admin.nodes.read')).toBe(false)
    expect(holdsAdmin([], 'admin.servers.read')).toBe(false)
  })

  test('the rule, spelled out for one area', () => {
    const parts = ['read', 'power', 'create', 'edit', 'suspend', 'delete'].map((p) => `admin.servers.${p}`)
    const needs = ['admin.servers', ...parts]
    const opens = Object.fromEntries(adminPermissions.map((held) => [held, needs.filter((n) => includesRight(held, n))]).filter(([, n]) => n!.length))
    expect(opens).toEqual({
      'admin.servers': needs,
      'admin.servers.read': ['admin.servers.read'],
      ...Object.fromEntries(parts.slice(1).map((p) => [p, ['admin.servers.read', p]])),
    })
  })

  test('all parts together are the whole area', () => {
    expect(holdsAdmin([...rightsIn('admin.users')], 'admin.users')).toBe(true)
    expect(holdsAdmin(rightsIn('admin.users').slice(1), 'admin.users')).toBe(false)
  })

  test('areas without parts stay as they were', () => {
    expect(holdsAdmin(['admin.audit'], 'admin.audit')).toBe(true)
    expect(holdsAdmin(['admin.overview'], 'admin.audit')).toBe(false)
  })
})

describe('what a role stores', () => {
  test('an area swallows its parts, and a part brings looking with it', () => {
    expect(adminPerms(['admin.users.edit', 'admin.users'])).toEqual(['admin.users'])
    expect(adminPerms(['admin.servers.power'])).toEqual(['admin.servers.read', 'admin.servers.power'])
    expect(adminPerms(['admin.overview', 'admin.users'])).toEqual(['admin.overview', 'admin.users'])
    expect(() => adminPerms(['admin.users.everything'])).toThrow()
  })

  test('every permission has one place in the list', () => {
    expect(new Set(adminPermissions).size).toBe(adminPermissions.length)
  })
})

describe('keys with a part of an area', () => {
  const key = (...scopes: string[]) => ({ via: 'api' as const, scopes })

  test('old keys keep working and narrow ones stay narrow', () => {
    expect(keyAllows(key('admin.servers'), 'admin.servers.delete')).toBe(true)
    expect(keyAllows(key('admin'), 'admin.servers.delete')).toBe(true)
    expect(keyAllows(key('admin.servers.suspend'), 'admin.servers.suspend')).toBe(true)
    expect(keyAllows(key('admin.servers.suspend'), 'admin.servers.delete')).toBe(false)
    expect(keyAllows(key('admin.servers.read'), 'admin')).toBe(false)
    expect(keyAllows(key('admin.servers'), 'console.read')).toBe(false)
  })

  test('nobody gives a key more than their role has', () => {
    const support = { admin: false, perms: ['admin.servers.read', 'admin.servers.power'] }
    expect(scopesFor(['admin.servers.power'], support)).toEqual(['admin.servers.power'])
    for (const s of ['admin.servers', 'admin.servers.edit', 'admin.users.read', 'admin']) expect(() => scopesFor([s], support)).toThrow()
    expect(scopesFor(['admin.servers.edit'], { admin: false, perms: ['admin.servers'] })).toEqual(['admin.servers.edit'])
  })
})

describe('the route list', () => {
  test('separates looking, power, suspending and deleting', () => {
    expect(areaOf('GET', '/admin/servers/abc')).toBe('admin.servers.read')
    expect(areaOf('POST', '/admin/servers/abc/power')).toBe('admin.servers.power')
    expect(areaOf('POST', '/admin/servers/abc/suspend')).toBe('admin.servers.suspend')
    expect(areaOf('DELETE', '/admin/servers/abc')).toBe('admin.servers.delete')
    expect(areaOf('POST', '/admin/users/4/reset-2fa')).toBe('admin.users.access')
  })

  test('has no admin route that writes with a right to look', () => {
    expect(adminRoutes.filter((r) => r.method !== 'GET' && r.perm!.endsWith('.read'))).toEqual([])
  })
})
