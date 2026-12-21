import type { Context } from 'hono'
import { sql } from '../../lib/db'
import { forbidden, notFound } from '../../lib/http'
import { people } from '../../lib/people-list'
import { iso, mayDo } from './common'

export const userRow = (r: any) => ({
  id: r.id,
  uuid: r.uuid,
  username: r.username,
  email: r.email,
  name: r.name,
  admin: r.admin,
  adminRole: r.role_id ? { id: r.role_id, name: r.role_name } : null,
  status: r.suspended_at ? 'suspended' : r.invited ? 'invited' : 'active',
  suspendedAt: iso(r.suspended_at),
  suspendedReason: r.suspended_reason,
  twoFactor: !!r.totp_enabled_at,
  passkeys: r.passkeys,
  emailVerified: !!r.email_verified_at,
  oauth: r.oauth ?? [],
  servers: r.servers,
  lastSeenAt: iso(r.seen_at),
  createdAt: iso(r.created_at),
  externalId: r.external_id ?? null,
  note: r.note ?? '',
})

export async function one(id: string) {
  const [r] = await people({ id, limit: 1 })
  if (!r) throw notFound('User')
  return userRow(r)
}

export function staffOnly(actor: { admin: boolean }, target?: { admin: boolean; adminRole: unknown }) {
  if (!actor.admin && target && (target.admin || target.adminRole)) throw forbidden('Only full admins can change admins and staff.')
}

export const mayServers = (c: Context) => mayDo(c, 'admin.servers')

export async function mayTakeOver(c: Context, target: { id: string; username: string }) {
  if (mayServers(c)) return
  const [r] = await sql`select exists (select 1 from servers where owner_id = ${target.id}) or exists (select 1 from server_members where user_id = ${target.id}) as has`
  if (r.has) throw forbidden(`${target.username} can use servers that your role does not manage, so only a full admin can do this.`)
}
