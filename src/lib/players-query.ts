import type { Daemon } from '../daemon/client'
import { sql, type Sql } from './db'
import { QUERY_VARS, queryPlan, type QueryPlan } from './query'

export type Answer = { players: number | null; slots: number | null }
export const nothing: Answer = { players: null, slots: null }

export async function plansFor(where: { node?: string; server?: string }, db: Sql = sql): Promise<Map<string, QueryPlan>> {
  const rows = await db`
    select s.id::text, s.game, s.software,
      (select array_agg(a.port order by (a.id = s.allocation_id) desc, a.port) from allocations a where a.server_id = s.id or a.id = s.allocation_id) as ports,
      coalesce((select jsonb_object_agg(v.env, coalesce(sv.value, v.default_value)) from template_variables v left join server_variables sv on sv.variable_id = v.id and sv.server_id = s.id where v.template_id = s.template_id and v.env = any(${sql.array([...QUERY_VARS], 'TEXT')})), '{}') as vars,
      coalesce((select jsonb_object_agg(e.variable, a.port::text) from extra_ports e join allocations a on a.id = e.allocation_id where e.server_id = s.id and e.variable = any(${sql.array([...QUERY_VARS], 'TEXT')})), '{}') as extra
    from servers s where (${where.node ?? null}::bigint is null or s.node_id = ${where.node ?? null}::bigint) and (${where.server ?? null}::bigint is null or s.id = ${where.server ?? null}::bigint)`
  const out = new Map<string, QueryPlan>()
  for (const r of rows) {
    const plan = queryPlan(r, { ...r.vars, ...r.extra }, [...(r.ports ?? [])].map(Number))
    if (plan) out.set(r.id, plan)
  }
  return out
}

const whole = (v: unknown, max: number) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max ? v : null)

export async function askGame(d: Daemon, uuid: string, plan: QueryPlan | undefined, timeoutMs = 5_000): Promise<Answer> {
  if (!plan) return nothing
  try {
    const q = await d.call<{ online?: boolean; players?: unknown; max?: unknown } | null>('POST', `/api/servers/${uuid}/query`, plan, undefined, timeoutMs)
    if (!q || q.online === false) return nothing
    return { players: whole(q.players, 1_000_000), slots: whole(q.max, 1_000_000) || null }
  } catch {
    return nothing
  }
}
