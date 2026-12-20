import { adminPermissions, type AdminPermission } from '../../contract/permissions'
import type { MyAdminRole } from '../../contract/types'
import { sql } from './db'
import { bad } from './http'

const known = (p: string): p is AdminPermission => (adminPermissions as readonly string[]).includes(p)

export async function adminGrant(roleId: string, perm: AdminPermission) {
  const [r] = await sql`select permissions from admin_roles where id = ${roleId}`
  return !!r && (r.permissions as string[]).includes(perm)
}

export async function myAdminRole(userId: string): Promise<MyAdminRole | null> {
  const [r] = await sql`select r.id::text, r.name::text, r.permissions from users u join admin_roles r on r.id = u.admin_role_id where u.id = ${userId}`
  return r ? { id: r.id, name: r.name, permissions: (r.permissions as string[]).filter(known) } : null
}

export function adminPerms(v: unknown, field = 'permissions'): AdminPermission[] {
  if (!Array.isArray(v)) throw bad(`${field} must be a list.`, field)
  for (const p of v) if (typeof p !== 'string' || !known(p)) throw bad(`${typeof p === 'string' ? p : 'That'} is not an admin permission.`, field)
  return adminPermissions.filter((p) => v.includes(p))
}
