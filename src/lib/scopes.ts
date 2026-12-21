import { holdsAdmin, type AdminPermission, type Permission } from '../../contract/permissions'
import { routes } from '../../contract/routes'

export type Scope = Permission | AdminPermission | 'admin'
type Key = { via: 'session' | 'api'; scopes?: string[] }

export function keyAllows(auth: Key, need: Scope) {
  if (auth.via !== 'api') return true
  const has = auth.scopes ?? []
  if (has.includes('*') || has.includes(need)) return true
  return need.startsWith('admin.') && (has.includes('admin') || holdsAdmin(has, need as AdminPermission))
}

export const actsAsAdmin = (auth: Key & { user: { admin: boolean } }) => auth.user.admin && keyAllows(auth, 'admin')

export type Reach = 'ok' | 'key' | 'staff'

const keyWrites = ['POST /me/notifications/read', 'DELETE /me/notifications/', 'PUT /me/folders', 'PUT /me/appearance']
const staffReads = ['/me', '/me/limits', '/me/notifications', '/me/folders', '/me/activity']

export function accountReach(auth: Key & { staff?: unknown }, method: string, path: string): Reach {
  const read = method === 'GET' || method === 'HEAD'
  if (auth.staff) return read && staffReads.includes(path) ? 'ok' : 'staff'
  if (auth.via !== 'api') return 'ok'
  if (read && (path === '/me' || path === '/me/limits')) return 'ok'
  if (!auth.scopes?.includes('*')) return 'key'
  return read || keyWrites.some((k) => (k.endsWith('/') ? `${method} ${path}`.startsWith(k) : `${method} ${path}` === k)) ? 'ok' : 'key'
}

const params = (path: string) => path.split('/').filter((p) => p.startsWith(':')).length

const areas = routes
  .filter((r) => r.path.startsWith('/admin/'))
  .map((r) => ({ method: r.method as string, re: new RegExp(`^${r.path.replace(/:[a-zA-Z]+/g, '[^/]+')}$`), perm: r.perm, params: params(r.path) }))
  .sort((a, b) => a.params - b.params)

export function areaOf(method: string, path: string): AdminPermission | null {
  const hit = areas.find((a) => a.method === method && a.re.test(path))
  return hit?.perm?.startsWith('admin.') ? (hit.perm as AdminPermission) : null
}
