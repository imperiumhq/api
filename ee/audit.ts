import { Hono } from 'hono'
import type { AuditRetention } from '../contract/types'
import { admin as requireAdmin } from '../src/lib/auth'
import { sql, type Sql } from '../src/lib/db'
import { bad, body } from '../src/lib/http'
import { feature, hasFeature } from '../src/lib/license'
import { setting, updateSettings } from '../src/lib/settings'
import { audit as record } from '../src/routes/admin/common'

export const audit = new Hono()

audit.use('/admin/audit/export', feature('audit'))
audit.use('/admin/audit/retention', feature('audit'))

const BATCH = 1000

function when(v: string | undefined, field: string) {
  if (!v) return null
  const t = Date.parse(v)
  if (Number.isNaN(t)) throw bad(`${field} must be a date, like 2026-01-31.`, field)
  return new Date(t)
}

const cell = (v: unknown) => {
  const s = v === null || v === undefined ? '' : typeof v === 'string' ? v : JSON.stringify(v)
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe
}

const COLUMNS = ['id', 'at', 'actor_id', 'actor', 'action', 'target', 'ip', 'before', 'after']

audit.get('/admin/audit/export', async (c) => {
  const format = c.req.query('format') ?? 'csv'
  if (format !== 'csv' && format !== 'jsonl') throw bad('format must be csv or jsonl.', 'format')
  const from = when(c.req.query('from'), 'from')
  const to = when(c.req.query('to'), 'to')
  if (from && to && from > to) throw bad('from must be before to.', 'from')
  const user = requireAdmin(c)
  await record(c, 'audit.export', format, null, { from: from?.toISOString() ?? null, to: to?.toISOString() ?? null, by: user.username })
  const enc = new TextEncoder()
  let after = '0'
  let first = true
  const stream = new ReadableStream<Uint8Array>({
    async pull(ctrl) {
      if (first && format === 'csv') ctrl.enqueue(enc.encode(`${COLUMNS.join(',')}\n`))
      first = false
      const rows = await sql`
        select a.id::text, a.actor_id::text, u.username::text, a.action, a.target, a.before, a.after, host(a.ip) as ip, a.created_at
        from audit_log a left join users u on u.id = a.actor_id
        where a.id > ${after}::bigint
          and (${from}::timestamptz is null or a.created_at >= ${from}::timestamptz)
          and (${to}::timestamptz is null or a.created_at <= ${to}::timestamptz)
        order by a.id limit ${BATCH}`
      if (!rows.length) return ctrl.close()
      after = rows[rows.length - 1].id
      const out = rows
        .map((r: any) => {
          const o = { id: r.id, at: new Date(r.created_at).toISOString(), actorId: r.actor_id ?? null, actor: r.username ?? null, action: r.action, target: r.target, ip: r.ip ?? null, before: r.before ?? null, after: r.after ?? null }
          return format === 'csv' ? [o.id, o.at, o.actorId, o.actor, o.action, o.target, o.ip, o.before, o.after].map(cell).join(',') : JSON.stringify(o)
        })
        .join('\n')
      ctrl.enqueue(enc.encode(`${out}\n`))
      if (rows.length < BATCH) ctrl.close()
    },
  })
  const stamp = new Date().toISOString().slice(0, 10)
  return new Response(stream, {
    headers: {
      'content-type': format === 'csv' ? 'text/csv; charset=utf-8' : 'application/x-ndjson; charset=utf-8',
      'content-disposition': `attachment; filename="imperium-audit-${stamp}.${format}"`,
      'cache-control': 'no-store',
    },
  })
})

const retention = async (): Promise<AuditRetention> => {
  const s = await setting<{ retentionDays: number }>('audit')
  return { days: s.retentionDays > 0 ? s.retentionDays : null }
}

audit.get('/admin/audit/retention', async (c) => c.json(await retention()))

audit.put('/admin/audit/retention', async (c) => {
  const user = requireAdmin(c)
  const b = await body(c)
  if (b.days === undefined) throw bad('days is required. Send null to keep everything.', 'days')
  const days = b.days === null ? 0 : b.days
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 0 || days > 36500) throw bad('days must be a whole number of days from 7 to 36500, or null to keep everything.', 'days')
  if (days > 0 && days < 7) throw bad('Keep at least 7 days of audit log.', 'days')
  const before = await retention()
  await sql.begin(async (tx) => {
    await updateSettings({ audit: { retentionDays: days } }, user.id, tx, true)
    await record(c, 'audit.retention', '', before, { days: days || null }, tx)
  })
  return c.json(await retention())
})

export async function auditRetentionDays(db: Sql) {
  if (!(await hasFeature('audit', db))) return null
  const s = await setting<{ retentionDays: number }>('audit', db)
  return s.retentionDays > 0 ? s.retentionDays : null
}
