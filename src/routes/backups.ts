import { Hono } from 'hono'
import type { Backup } from '../../contract/types'
import { daemonFor } from '../daemon/client'
import { followTask, startWork, taskError } from '../daemon/tasks'
import { sql } from '../lib/db'
import { ApiError, bad, body, bool, conflict, forbidden, notFound, str } from '../lib/http'
import { relayUrl } from '../lib/relay'
import { daemonOf, mint } from '../lib/server-view'
import { access, log, type Access } from '../lib/servers'
import { emit } from '../plugins/events'
import { HOLD } from './files'

export const backups = new Hono()

type Row = { id: string; uuid: string; daemon_id: string | null; name: string; bytes: string | number | null; ok: boolean | null; locked: boolean; error: string | null; created_at: Date; completed_at: Date | null; ignored: string[] }
type DaemonBackup = { id: string; bytes?: number; total_bytes?: number; sha256?: string; adapter?: string }

const out = (r: Row, live?: DaemonBackup): Backup => ({
  id: r.id,
  name: r.name,
  bytes: r.bytes !== null ? Number(r.bytes) : live ? Number(live.bytes ?? live.total_bytes ?? 0) : null,
  ok: r.ok ?? (live ? true : null),
  locked: r.locked,
  error: r.error,
  createdAt: new Date(r.created_at).toISOString(),
  completedAt: r.completed_at ? new Date(r.completed_at).toISOString() : null,
})

async function find(a: Access, ref: string) {
  if (!/^\d+$/.test(ref)) throw notFound('Backup')
  const [r] = (await sql`select id::text, uuid::text, daemon_id, name, bytes, ok, locked, error, created_at, completed_at, ignored from backups where id = ${ref} and server_id = ${a.server.id}`) as Row[]
  if (!r) throw notFound('Backup')
  return r
}

const ignoreList = (v: unknown) => {
  if (v === undefined || v === null || v === '') return []
  const items = Array.isArray(v) ? v : typeof v === 'string' ? v.split('\n') : null
  if (!items) throw bad('ignored must be a list of paths.', 'ignored')
  if (items.length > 200) throw bad('You can ignore at most 200 paths.', 'ignored')
  return items.map((x) => (typeof x === 'string' ? x.trim() : '')).filter((x) => x && !x.includes('\0'))
}

backups.get('/servers/:id/backups', async (c) => {
  const a = await access(c, 'backups.read')
  const rows = (await sql`select id::text, uuid::text, daemon_id, name, bytes, ok, locked, error, created_at, completed_at, ignored from backups where server_id = ${a.server.id} order by created_at desc, id desc`) as Row[]
  const live = new Map<string, DaemonBackup>()
  try {
    const d = await daemonOf(a)
    const list = await d.call<DaemonBackup[]>('GET', `/api/servers/${a.server.uuid}/backups`)
    for (const b of Array.isArray(list) ? list : []) if (b?.id) live.set(String(b.id), b)
  } catch {}
  return c.json(rows.map((r) => out(r, r.daemon_id ? live.get(r.daemon_id) : undefined)))
})

const COLS = sql`id::text, uuid::text, daemon_id, name, bytes, ok, locked, error, created_at, completed_at, ignored`

export const backupHold = { ms: 20_000 }

const following = new Set<string>()

type Target = { id: string; uuid: string; short_id: string; name: string; owner_id: string; node_id: string }

async function settle(s: Target, id: string, made: DaemonBackup | null, error: string | null, quiet: () => boolean): Promise<Row | null> {
  const bytes = made?.bytes ?? made?.total_bytes ?? null
  const [r] = (await (error === null
    ? sql`update backups set daemon_id = ${made?.id ? String(made.id) : null}, bytes = ${bytes}, checksum = ${made?.sha256 || null}, ok = true, completed_at = now() where id = ${id} and completed_at is null returning ${COLS}`
    : sql`update backups set ok = false, error = ${error}, completed_at = now() where id = ${id} and completed_at is null returning ${COLS}`)) as Row[]
  if (!r) return null
  if (error !== null && !quiet()) await sql`insert into notifications (user_id, server_id, kind, title, body) values (${s.owner_id}, ${s.id}, 'backup', ${`Backup of ${s.name} failed`}, ${`${r.name}: ${error}`})`
  emit('backup.finished', { server: s.short_id, uuid: s.uuid, name: s.name, backup: r.id, backupName: r.name, ok: error === null, bytes: error === null && bytes !== null ? Number(bytes) : null, error })
  return r
}

const reason = (e: unknown) => (e instanceof ApiError ? e.message : 'The node could not make the backup.')

async function follow(s: Target, id: string, task: string, quiet: () => boolean) {
  const d = await daemonFor(s.node_id)
  const t = await followTask<DaemonBackup>(d, s.uuid, task, BACKUP_MAX)
  if (t.state === 'running') throw new ApiError(502, 'too_slow', 'The node was still making the backup after a day.')
  if (t.state === 'failed') throw taskError(t)
  return settle(s, id, t.result ?? null, null, quiet)
}

const BACKUP_MAX = 86_400_000

export async function resumeBackups() {
  const rows = (await sql`select b.id::text as backup, b.task, s.id::text, s.uuid::text, s.short_id, s.name, s.owner_id::text, s.node_id::text from backups b join servers s on s.id = b.server_id where b.completed_at is null and b.task is not null order by b.created_at limit 100`) as (Target & { backup: string; task: string })[]
  let resumed = 0
  for (const r of rows) {
    if (following.has(r.backup)) continue
    following.add(r.backup)
    resumed++
    void follow(r, r.backup, r.task, () => false)
      .catch((e) => settle(r, r.backup, null, reason(e), () => false))
      .catch(() => {})
      .finally(() => following.delete(r.backup))
  }
  return resumed
}

export async function createBackup(a: Access, opts: { name: string; ignored?: string[]; locked?: boolean; wait?: boolean; holdMs?: number }): Promise<Backup> {
  const ignored = opts.ignored ?? []
  const locked = opts.locked ?? false
  const name = opts.name
  const row = await sql.begin(async (tx) => {
    const [s] = await tx`select backup_limit from servers where id = ${a.server.id} for update`
    const limit = Number(s.backup_limit)
    const [{ n }] = await tx`select count(*)::int as n from backups where server_id = ${a.server.id} and ok is distinct from false`
    if (limit <= 0) throw conflict('This server is not allowed any backups. Ask an admin to raise the limit.')
    if (n >= limit) throw conflict(`This server already has ${limit} backup${limit === 1 ? '' : 's'}, which is its limit. Delete one first.`)
    const [busy] = await tx`select 1 from backups where server_id = ${a.server.id} and ok is null and completed_at is null and (task is not null or created_at > now() - interval '2 hours')`
    if (busy) throw conflict('A backup is already being made. Wait for it to finish.')
    const [dest] = await tx`select id::text, kind from backup_destinations where is_default`
    const [r] = await tx`
      insert into backups (server_id, destination_id, name, ignored, locked) values (${a.server.id}, ${dest?.id ?? null}, ${name}, ${sql.array(ignored, 'TEXT')}, ${locked})
      returning id::text, uuid::text, daemon_id, name, bytes, ok, locked, error, created_at, completed_at, ignored`
    return { row: r as Row, adapter: dest?.kind === 's3' || dest?.kind === 'b2' ? 's3' : 'local' }
  })
  const id = row.row.id
  await log(a, 'backup.create', name, { backup: id })
  const target: Target = a.server
  let watched = true
  following.add(id)
  const work = (async () => {
    try {
      const d = await daemonOf(a)
      const s = await startWork<DaemonBackup>(d, a.server.uuid, 'backup', { adapter: row.adapter, ignore: ignored.join('\n') })
      if ('result' in s) return await settle(target, id, s.result ?? null, null, () => watched)
      await sql`update backups set task = ${s.task} where id = ${id}`
      return await follow(target, id, s.task, () => watched)
    } catch (e) {
      await settle(target, id, null, reason(e), () => watched)
      throw e
    } finally {
      following.delete(id)
    }
  })()
  if (!opts.wait) {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<'late'>((r) => (timer = setTimeout(() => r('late'), opts.holdMs ?? backupHold.ms)))
    const first = await Promise.race([work, late]).finally(() => clearTimeout(timer))
    if (first === 'late') {
      watched = false
      work.catch(() => {})
      return out(row.row)
    }
  }
  await work
  const [r] = (await sql`select ${COLS} from backups where id = ${id}`) as Row[]
  if (!r) throw notFound('Backup')
  return out(r)
}

backups.get('/servers/:id/backups/:backup', async (c) => {
  const a = await access(c, 'backups.read')
  return c.json(out(await find(a, c.req.param('backup'))))
})

backups.post('/servers/:id/backups', async (c) => {
  const a = await access(c, 'backups.create')
  const b = await body<Record<string, unknown>>(c)
  const name = b.name === undefined || b.name === null || b.name === '' ? `Backup ${new Date().toISOString().slice(0, 16).replace('T', ' ')}` : str(b.name, 'name', { max: 100 })
  const ignored = ignoreList(b.ignored)
  const locked = b.locked === undefined ? false : bool(b.locked, 'locked')
  const hold = (c.env as Record<symbol, unknown> | undefined)?.[HOLD]
  return c.json(await createBackup(a, { name, ignored, locked, ...(typeof hold === 'number' ? { holdMs: hold } : {}) }), 201)
})

backups.patch('/servers/:id/backups/:backup', async (c) => {
  const a = await access(c, 'backups.create')
  const r = await find(a, c.req.param('backup'))
  const b = await body<Record<string, unknown>>(c)
  const name = b.name === undefined ? r.name : str(b.name, 'name', { max: 100 })
  const locked = b.locked === undefined ? r.locked : bool(b.locked, 'locked')
  const [u] = (await sql`update backups set name = ${name}, locked = ${locked} where id = ${r.id} returning id::text, uuid::text, daemon_id, name, bytes, ok, locked, error, created_at, completed_at, ignored`) as Row[]
  if (locked !== r.locked) await log(a, locked ? 'backup.lock' : 'backup.unlock', name, { backup: r.id })
  if (name !== r.name) await log(a, 'backup.rename', name, { backup: r.id, from: r.name })
  return c.json(out(u))
})

backups.post('/servers/:id/backups/:backup/restore', async (c) => {
  const a = await access(c, 'backups.restore')
  const r = await find(a, c.req.param('backup'))
  if (r.ok !== true || !r.daemon_id) throw conflict('This backup did not finish, so it cannot be restored.')
  const b = await body<Record<string, unknown>>(c)
  const truncate = b.truncate === undefined ? false : bool(b.truncate, 'truncate')
  const [claimed] = await sql`update servers set status = 'restoring' where id = ${a.server.id} and (status is null or status in ('install_failed', 'reinstall_failed')) returning id`
  if (!claimed) {
    const [s] = await sql`select status from servers where id = ${a.server.id}`
    throw conflict(s?.status === 'restoring' ? 'A restore is already running on this server.' : 'Wait until the server has finished its current task.')
  }
  try {
    const d = await daemonOf(a)
    await d.call('POST', `/api/servers/${a.server.uuid}/backups/${encodeURIComponent(r.daemon_id)}/restore`, { truncate_directory: truncate })
  } finally {
    await sql`update servers set status = null where id = ${a.server.id} and status = 'restoring'`
  }
  await log(a, 'backup.restore', r.name, { backup: r.id, truncate })
  return c.json({ ok: true })
})

backups.get('/servers/:id/backups/:backup/download-url', async (c) => {
  const a = await access(c, 'backups.download')
  const r = await find(a, c.req.param('backup'))
  if (r.ok !== true || !r.daemon_id) throw conflict('This backup did not finish, so there is nothing to download.')
  const m = await mint(a, 'backup_download', { backup: r.daemon_id })
  await log(a, 'backup.download', r.name, { backup: r.id })
  const { url, expiresAt } = await relayUrl(c, a, 'backup', m)
  return c.json({ url, expiresAt })
})

backups.delete('/servers/:id/backups/:backup', async (c) => {
  const a = await access(c, 'backups.delete')
  const r = await find(a, c.req.param('backup'))
  const b = await body<Record<string, unknown>>(c)
  const force = b.force === undefined ? false : bool(b.force, 'force')
  if (r.locked) {
    if (!force) throw conflict('This backup is locked. Unlock it before deleting it.')
    if (!a.owner) throw forbidden('Only the server owner can delete a locked backup.')
  }
  if (r.daemon_id) {
    try {
      const d = await daemonOf(a)
      await d.call('DELETE', `/api/servers/${a.server.uuid}/backups/${encodeURIComponent(r.daemon_id)}`)
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 404) throw e
    }
  }
  await sql`delete from backups where id = ${r.id}`
  await log(a, 'backup.delete', r.name, { backup: r.id, forced: r.locked })
  return c.json({ ok: true })
})
