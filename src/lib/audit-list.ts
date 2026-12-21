import { bad } from './http'
import { sql } from './db'

export type AuditFilter = { cursor: string | null; limit: number; actions: string[]; actor: string | null; system: boolean; target: string | null; search: string | null; ip: string | null; risky: boolean; since: string | null; until: string | null }

export const RISKY = '(delete|uninstall|suspend|deactivate|maintenance_on|transfer|reset_2fa|sessions_revoke|revoke|undone|refused|failed|trust|role)'

const safe = (s: string) => s.replace(/[\\%_]/g, (m) => `\\${m}`)
const has = (s: string | undefined) => (s?.trim() ? `%${safe(s.trim())}%` : null)

function day(v: string | undefined, field: string) {
  if (!v) return null
  if (Number.isNaN(Date.parse(v))) throw bad(`${field} must be a date.`, field)
  return new Date(v).toISOString()
}

export function auditFilter(q: (name: string) => string | undefined, page: { cursor: string | null; limit: number }): AuditFilter {
  const actor = q('actor')?.trim() || null
  if (actor && actor !== 'system' && !/^\d{1,18}$/.test(actor)) throw bad('actor must be a user id, or system.', 'actor')
  const actions = (q('action') ?? '').split(',').map((a) => a.trim()).filter(Boolean)
  if (actions.length > 20) throw bad('Ask for at most 20 actions at once.', 'action')
  const ip = q('ip')?.trim() || null
  if (ip && !/^[0-9a-fA-F:.]{2,45}$/.test(ip)) throw bad('ip must be an IP address.', 'ip')
  return { ...page, actions, actor: actor === 'system' ? null : actor, system: actor === 'system', target: has(q('target')), search: has(q('q')), ip, risky: q('risky') === '1', since: day(q('since'), 'since'), until: day(q('until'), 'until') }
}

export const auditRows = (f: AuditFilter) => sql`
  select a.id::text, a.actor_id::text, u.username::text, a.action, a.target, a.before, a.after, host(a.ip) as ip, a.created_at,
    coalesce(s.name, t.name) as label, coalesce(s.short_id, n.id::text, p.id::text, t.id::text) as ref,
    case when s.id is not null then 'servers' when n.id is not null then 'nodes' when p.id is not null then 'users' when t.id is not null then 'templates' end as area
  from audit_log a
  left join users u on u.id = a.actor_id
  left join servers s on a.action like 'servers.%' and s.short_id = a.target
  left join lateral (select id from nodes where a.action like 'nodes.%' and name = a.target limit 1) n on true
  left join lateral (select id from users where a.action like 'users.%' and username = a.target::citext limit 1) p on true
  left join lateral (select id, name from templates where a.action like 'templates.%' and name = a.target limit 1) t on true
  where (${f.cursor}::bigint is null or a.id < ${f.cursor}::bigint)
    and (${f.actions.length === 0} or a.action = any(${sql.array(f.actions, 'TEXT')}) or a.action like any(${sql.array(f.actions.map((x) => `${safe(x)}.%`), 'TEXT')}))
    and (${f.actor}::bigint is null or a.actor_id = ${f.actor}::bigint)
    and (not ${f.system} or a.actor_id is null)
    and (${f.target}::text is null or a.target ilike ${f.target})
    and (${f.search}::text is null or a.target ilike ${f.search} or u.username::text ilike ${f.search} or a.action ilike ${f.search} or s.name ilike ${f.search} or host(a.ip) ilike ${f.search})
    and (${f.ip}::text is null or host(a.ip) = ${f.ip})
    and (not ${f.risky} or a.action ~ ${RISKY})
    and (${f.since}::timestamptz is null or a.created_at >= ${f.since}::timestamptz)
    and (${f.until}::timestamptz is null or a.created_at < ${f.until}::timestamptz)
  order by a.id desc limit ${f.limit + 1}`

export const auditPeople = async () => (await sql`select u.id::text, u.username::text as name from users u where exists (select 1 from audit_log a where a.actor_id = u.id) order by lower(u.username::text) limit 500`) as { id: string; name: string }[]
