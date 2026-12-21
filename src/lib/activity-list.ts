import type { AdminActivity, AdminActivityKind } from '../../contract/platform'
import { allOf, sql } from './db'
import { bad } from './http'

export type ActivityFilter = { kind: AdminActivityKind | null; search: string | null; actor: string | null; ip: string | null; failed: boolean; since: string | null; until: string | null; cursor: string | null; limit: number }

const FAILED = '(failed|crashed|denied)'

function day(v: string | undefined, field: string) {
  if (!v) return null
  if (Number.isNaN(Date.parse(v))) throw bad(`${field} must be a date.`, field)
  return new Date(v).toISOString()
}

export function activityFilter(q: (name: string) => string | undefined, page: { cursor: string | null; limit: number }): ActivityFilter {
  const kind = q('kind') || null
  if (kind && !['signin', 'account', 'server'].includes(kind)) throw bad('kind must be signin, account or server.', 'kind')
  const actor = q('actor')?.trim() || null
  if (actor && !/^\d{1,18}$/.test(actor)) throw bad('actor must be a user id.', 'actor')
  const ip = q('ip')?.trim() || null
  if (ip && !/^[0-9a-fA-F:.]{2,45}$/.test(ip)) throw bad('ip must be an IP address.', 'ip')
  const text = q('q')?.trim()
  return { ...page, kind: kind as AdminActivityKind | null, actor, ip, search: text ? `%${text.slice(0, 100).replace(/[\\%_]/g, (m) => `\\${m}`)}%` : null, failed: q('failed') === '1', since: day(q('since'), 'since'), until: day(q('until'), 'until') }
}

export const kindOf = (event: string): AdminActivityKind => (event.startsWith('auth.') ? 'signin' : event.startsWith('account.') ? 'account' : 'server')

export async function activityRows(f: ActivityFilter): Promise<AdminActivity[]> {
  const rows = await sql`
    select a.id::text, a.event, a.subject, a.properties, host(a.ip) as ip, a.created_at, a.actor_kind, a.actor_id::text, u.username::text, s.short_id, s.name as server_name
    from activity a left join users u on u.id = a.actor_id left join servers s on s.id = a.server_id
    where ${allOf([
      f.cursor && sql`a.id < ${f.cursor}::bigint`,
      f.kind === 'signin' && sql`a.event like 'auth.%'`,
      f.kind === 'account' && sql`a.event like 'account.%'`,
      f.kind === 'server' && sql`a.event not like 'auth.%' and a.event not like 'account.%'`,
      f.actor && sql`a.actor_id = ${f.actor}::bigint`,
      f.ip && sql`a.ip = ${f.ip}::inet`,
      f.failed && sql`a.event ~ ${FAILED}`,
      f.since && sql`a.created_at >= ${f.since}::timestamptz`,
      f.until && sql`a.created_at < ${f.until}::timestamptz`,
      f.search && sql`(u.username::text ilike ${f.search} or s.name ilike ${f.search} or s.short_id ilike ${f.search} or a.subject ilike ${f.search} or host(a.ip) ilike ${f.search})`,
    ])}
    order by a.id desc limit ${f.limit + 1}`
  return rows.map((r: any) => ({
    id: r.id,
    kind: kindOf(r.event),
    event: r.event,
    subject: r.subject,
    failed: new RegExp(FAILED).test(r.event),
    actor: { id: r.actor_id, name: r.username ?? '', kind: r.actor_kind },
    server: r.short_id ? { id: r.short_id, name: r.server_name } : null,
    properties: r.properties ?? {},
    ip: r.ip,
    at: new Date(r.created_at).toISOString(),
  }))
}
