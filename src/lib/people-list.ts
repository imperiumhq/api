import type { PeopleCounts } from '../../contract/types'
import { allOf, sql } from './db'
import { bad } from './http'

export const personStates = ['active', 'invited', 'suspended'] as const
export type PersonState = (typeof personStates)[number]

export type PeopleFilter = { q: string | null; status: PersonState | 'admin' | null; role: 'admin' | 'staff' | 'none' | { id: string } | null; twoFactor: boolean | null }

const like = (q: string | undefined) => {
  const s = q?.trim().slice(0, 200)
  return s ? `%${s.replace(/[\\%_]/g, (m) => `\\${m}`)}%` : null
}

export function peopleFilter(get: (name: string) => string | undefined): PeopleFilter {
  const status = get('status') || null
  if (status && status !== 'admin' && !(personStates as readonly string[]).includes(status)) throw bad('status must be active, invited, suspended or admin.', 'status')
  const role = get('role') || null
  if (role && !['admin', 'staff', 'none'].includes(role) && !/^\d{1,18}$/.test(role)) throw bad('role must be admin, staff, none or the id of a role.', 'role')
  const two = get('twoFactor') || null
  if (two && two !== 'on' && two !== 'off') throw bad('twoFactor must be on or off.', 'twoFactor')
  return {
    q: like(get('q')),
    status: status as PeopleFilter['status'],
    role: role && /^\d/.test(role) ? { id: role } : (role as 'admin' | 'staff' | 'none' | null),
    twoFactor: two ? two === 'on' : null,
  }
}

export const invited = () => sql`(u.password_hash is null and u.email_verified_at is null and not exists (select 1 from oauth_links o where o.user_id = u.id) and not exists (select 1 from passkeys p where p.user_id = u.id))`

const matches = (f: PeopleFilter) => [
  f.q && sql`(u.username::text ilike ${f.q} or u.email::text ilike ${f.q} or u.name ilike ${f.q} or u.external_id ilike ${f.q})`,
  f.role === 'admin' && sql`u.admin`,
  f.role === 'staff' && sql`(u.admin or u.admin_role_id is not null)`,
  f.role === 'none' && sql`(not u.admin and u.admin_role_id is null)`,
  f.role && typeof f.role === 'object' && sql`(not u.admin and u.admin_role_id = ${f.role.id}::bigint)`,
  f.twoFactor !== null && sql`(u.totp_enabled_at is not null) = ${f.twoFactor}`,
]

export const people = (o: { id?: string; cursor?: string | null; filter?: PeopleFilter; limit: number }) => sql`
  select u.id::text, u.uuid::text, u.username::text, u.email::text, u.name, u.admin, u.suspended_at, u.suspended_reason, u.totp_enabled_at, u.email_verified_at, u.created_at, u.external_id, u.note,
    u.admin_role_id::text as role_id, (select ar.name::text from admin_roles ar where ar.id = u.admin_role_id) as role_name,
    ${invited()} as invited,
    (select count(*)::int from passkeys p where p.user_id = u.id) as passkeys,
    (select coalesce(array_agg(o.provider), '{}') from oauth_links o where o.user_id = u.id) as oauth,
    (select count(*)::int from servers s where s.owner_id = u.id) as servers,
    (select max(seen_at) from sessions se where se.user_id = u.id and se.impersonator_id is null) as seen_at
  from users u
  where ${allOf([
    !!o.id && sql`u.id = ${o.id}::bigint`,
    !!o.cursor && sql`u.id < ${o.cursor}::bigint`,
    ...(o.filter ? matches(o.filter) : []),
    o.filter?.status === 'suspended' && sql`u.suspended_at is not null`,
    o.filter?.status === 'admin' && sql`u.admin`,
    o.filter?.status === 'invited' && sql`(u.suspended_at is null and ${invited()})`,
    o.filter?.status === 'active' && sql`(u.suspended_at is null and not ${invited()})`,
  ])}
  order by u.id desc limit ${o.limit}`

export async function peopleCounts(filter: PeopleFilter): Promise<PeopleCounts> {
  const [r] = await sql`
    select count(*) filter (where state = 'active')::int as active, count(*) filter (where state = 'invited')::int as invited, count(*) filter (where state = 'suspended')::int as suspended,
      (select count(*)::int from users s where (s.admin or s.admin_role_id is not null) and s.totp_enabled_at is null and s.suspended_at is null) as staff
    from (select case when u.suspended_at is not null then 'suspended' when ${invited()} then 'invited' else 'active' end as state from users u where ${allOf(matches(filter))}) x`
  return { active: r.active, invited: r.invited, suspended: r.suspended, staffWithoutTwoFactor: r.staff }
}
