import { Hono, type Context } from 'hono'
import type { AdminBackup, AdminBackupTotals } from '../../../contract/platform'
import { admin as requireAdmin } from '../../lib/auth'
import { load, removeBackup, retryUpload } from '../../lib/backups'
import { allOf, sql } from '../../lib/db'
import { bad, conflict, notFound } from '../../lib/http'
import type { Access } from '../../lib/servers'
import { ensureFree } from '../../lib/work'
import { audit, idParam, iso, like, optId, pageOf, paging } from './common'

export const backups = new Hono()

const STATES = ['running', 'done', 'failed', 'stuck']
const stuck = () => sql`b.upload_state = 'failed' or (b.upload_state = 'waiting' and b.upload_tries > 0)`

const stored = (r: any): AdminBackup['stored'] => (r.ok !== true ? null : r.upload_state === 'stored' ? 'storage' : r.stuck ? 'stuck' : r.upload_state ? 'sending' : 'node')

const row = (r: any): AdminBackup => ({ id: r.id, name: r.name, server: { id: r.short_id, name: r.server }, owner: r.owner, storage: r.storage ?? null, bytes: r.bytes === null ? null : Number(r.bytes), state: r.ok === null ? 'running' : r.ok ? 'done' : 'failed', stored: stored(r), error: r.error ?? r.upload_error ?? null, locked: r.locked, source: r.source, createdAt: iso(r.created_at)! })

backups.get('/admin/backups', async (c) => {
  const { limit, cursor } = paging(c)
  const state = c.req.query('state') || null
  if (state && !STATES.includes(state)) throw bad(`state must be one of ${STATES.join(', ')}.`, 'state')
  const q = like(c.req.query('q'))
  const storage = optId(c.req.query('storage'), 'storage')
  const rows = await sql`
    select b.id::text, b.name, b.bytes, b.ok, b.locked, b.error, b.upload_error, b.upload_state, coalesce(${stuck()}, false) as stuck, b.source, b.created_at, s.short_id, s.name as server, u.username::text as owner, d.name as storage
    from backups b join servers s on s.id = b.server_id join users u on u.id = s.owner_id left join backup_destinations d on d.id = b.destination_id
    where ${allOf([
      cursor && sql`b.id < ${cursor}::bigint`,
      state === 'running' && sql`b.ok is null`,
      state === 'done' && sql`b.ok`,
      state === 'failed' && sql`b.ok is false`,
      state === 'stuck' && sql`(${stuck()})`,
      storage && sql`b.destination_id = ${storage}::bigint`,
      q && sql`(b.name ilike ${q} or s.name ilike ${q} or u.username::text ilike ${q})`,
    ])}
    order by b.id desc limit ${limit + 1}`
  const page = pageOf(rows.map(row), limit)
  if (cursor) return c.json(page)
  const [t] = await sql`select count(*)::int as count, coalesce(sum(bytes) filter (where ok), 0)::bigint as bytes, count(*) filter (where ok is false)::int as failed, count(*) filter (where ${stuck()})::int as stuck from backups b`
  return c.json({ ...page, totals: { count: t.count, bytes: Number(t.bytes), failed: t.failed, stuck: t.stuck } satisfies AdminBackupTotals })
})

async function find(c: Context) {
  const r = await load(idParam(c, 'backup', 'Backup'))
  if (!r) throw notFound('Backup')
  const [s] = await sql`select id::text, uuid::text, short_id, owner_id::text, node_id::text, name, game, software, status from servers where id = ${r.server_id}`
  return { r, s: s as Access['server'] }
}

backups.post('/admin/backups/:backup/retry', async (c) => {
  const user = requireAdmin(c)
  const { r, s } = await find(c)
  await retryUpload({ server: s, user, owner: false, permissions: [] }, r)
  await audit(c, 'backups.retry', r.name, null, { server: s.short_id })
  return c.json({ queued: true }, 202)
})

backups.delete('/admin/backups/:backup', async (c) => {
  requireAdmin(c)
  const { r, s } = await find(c)
  if (r.locked) throw conflict('This backup is locked. Unlock it on the server first.')
  if (r.ok === null) throw conflict('This backup is still being made.')
  await ensureFree(s.id)
  await removeBackup(r)
  await audit(c, 'backups.delete', r.name, { server: s.short_id, bytes: r.bytes === null ? null : Number(r.bytes) }, null)
  return c.body(null, 204)
})
