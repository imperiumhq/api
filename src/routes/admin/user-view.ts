import type { Context } from 'hono'
import { allOf, sql } from '../../lib/db'
import { forbidden, notFound } from '../../lib/http'
import { adminGrant } from '../../lib/roles'
import { keyAllows } from '../../lib/scopes'
import { iso } from './common'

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

export const select = (id: string | null, cursor: string | null, q: string | null, status: string | null, limit: number) => sql`
  select u.id::text, u.uuid::text, u.username::text, u.email::text, u.name, u.admin, u.suspended_at, u.suspended_reason, u.totp_enabled_at, u.email_verified_at, u.created_at, u.external_id, u.note,
    u.admin_role_id::text as role_id, (select ar.name::text from admin_roles ar where ar.id = u.admin_role_id) as role_name,
    (u.password_hash is null and u.email_verified_at is null and not exists (select 1 from oauth_links o where o.user_id = u.id) and not exists (select 1 from passkeys p where p.user_id = u.id)) as invited,
    (select count(*)::int from passkeys p where p.user_id = u.id) as passkeys,
    (select coalesce(array_agg(o.provider), '{}') from oauth_links o where o.user_id = u.id) as oauth,
    (select count(*)::int from servers s where s.owner_id = u.id) as servers,
    (select max(seen_at) from sessions se where se.user_id = u.id and se.impersonator_id is null) as seen_at
  from users u
  where ${allOf([
    id && sql`u.id = ${id}::bigint`,
    cursor && sql`u.id < ${cursor}::bigint`,
    q && sql`(u.username::text ilike ${q} or u.email::text ilike ${q} or u.name ilike ${q} or u.external_id ilike ${q})`,
    status === 'suspended' && sql`u.suspended_at is not null`,
    status === 'admin' && sql`u.admin`,
    status === 'active' && sql`u.suspended_at is null`,
  ])}
  order by u.id desc limit ${limit}`

export async function one(id: string) {
  const [r] = await select(id, null, null, null, 1)
  if (!r) throw notFound('User')
  return userRow(r)
}

export function staffOnly(actor: { admin: boolean }, target?: { admin: boolean; adminRole: unknown }) {
  if (!actor.admin && target && (target.admin || target.adminRole)) throw forbidden('Only full admins can change admins and staff.')
}

export async function mayServers(c: Context, actor: { admin: boolean; adminRoleId: string | null }) {
  if (!keyAllows(c.get('auth')!, 'admin.servers')) return false
  return actor.admin || (!!actor.adminRoleId && (await adminGrant(actor.adminRoleId, 'admin.servers')))
}

export async function mayTakeOver(c: Context, actor: { admin: boolean; adminRoleId: string | null }, target: { id: string; username: string }) {
  if (await mayServers(c, actor)) return
  const [r] = await sql`select exists (select 1 from servers where owner_id = ${target.id}) or exists (select 1 from server_members where user_id = ${target.id}) as has`
  if (r.has) throw forbidden(`${target.username} can use servers that your role does not manage, so only a full admin can do this.`)
}
