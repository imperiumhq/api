import type { AdminPermission, Permission } from '../../contract/permissions'
import { routes } from '../../contract/routes'

export type Scope = Permission | AdminPermission | 'admin'
type Key = { via: 'session' | 'api'; scopes?: string[] }

export function keyAllows(auth: Key, need: Scope) {
  if (auth.via !== 'api') return true
  const has = auth.scopes ?? []
  if (has.includes('*') || has.includes(need)) return true
  return need.startsWith('admin.') && has.includes('admin')
}

export const actsAsAdmin = (auth: Key & { user: { admin: boolean } }) => auth.user.admin && keyAllows(auth, 'admin')

const params = (path: string) => path.split('/').filter((p) => p.startsWith(':')).length

const areas = routes
  .filter((r) => r.path.startsWith('/admin/'))
  .map((r) => ({ method: r.method as string, re: new RegExp(`^${r.path.replace(/:[a-zA-Z]+/g, '[^/]+')}$`), perm: r.perm, params: params(r.path) }))
  .sort((a, b) => a.params - b.params)

export function areaOf(method: string, path: string): AdminPermission | null {
  const hit = areas.find((a) => a.method === method && a.re.test(path))
  return hit?.perm?.startsWith('admin.') ? (hit.perm as AdminPermission) : null
}
