import { Hono, type Context } from 'hono'
import { backupHold, bucketFor, createBackup, howFar, inStorage, inTime, link, load, loadAll, onItsNode, removeBackup, retryUpload, roomForBackup, startRestore, view, type DaemonBackup } from '../lib/backups'
import { sql } from '../lib/db'
import { bad, body, bool, conflict, forbidden, notFound, str } from '../lib/http'
import { relayLink, relayUrl } from '../lib/relay'
import { daemonOf, mint } from '../lib/server-view'
import { access, can, log, type Access } from '../lib/servers'
import { ensureFree } from '../lib/work'
import { HOLD } from './files'

export { backupHold, createBackup, resumeBackups } from '../lib/backups'

export const backups = new Hono()

const holdOf = (c: Context) => {
  const hold = (c.env as Record<symbol, unknown> | undefined)?.[HOLD]
  return typeof hold === 'number' ? hold : backupHold.ms
}

async function find(a: Access, ref: string) {
  if (!/^\d{1,18}$/.test(ref)) throw notFound('Backup')
  const r = await load(ref)
  if (!r || r.server_id !== a.server.id) throw notFound('Backup')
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
  const rows = await loadAll(a.server.id)
  const live = new Map<string, DaemonBackup>()
  if (rows.some((r) => r.on_node)) {
    try {
      const d = await daemonOf(a)
      const list = await d.call<DaemonBackup[]>('GET', `/api/servers/${a.server.uuid}/backups`)
      for (const b of Array.isArray(list) ? list : []) if (b?.id) live.set(String(b.id), b)
    } catch {}
  }
  const pcts = await Promise.all(rows.map(howFar))
  return c.json(rows.map((r, i) => view(r, r.daemon_id ? live.get(r.daemon_id) : undefined, pcts[i])))
})

backups.get('/servers/:id/backups/:backup', async (c) => {
  const a = await access(c, 'backups.read')
  const r = await find(a, c.req.param('backup'))
  return c.json(view(r, undefined, await howFar(r)))
})

backups.post('/servers/:id/backups', async (c) => {
  const a = await access(c, 'backups.create')
  const b = await body<Record<string, unknown>>(c)
  const name = b.name === undefined || b.name === null || b.name === '' ? `Backup ${new Date().toISOString().slice(0, 16).replace('T', ' ')}` : str(b.name, 'name', { max: 100 })
  const ignored = ignoreList(b.ignored)
  const locked = b.locked === undefined ? false : bool(b.locked, 'locked')
  return c.json(await createBackup(a, { name, ignored, locked, holdMs: holdOf(c) }), 201)
})

backups.patch('/servers/:id/backups/:backup', async (c) => {
  const a = await access(c, 'backups.create')
  const r = await find(a, c.req.param('backup'))
  const b = await body<Record<string, unknown>>(c)
  const name = b.name === undefined ? r.name : str(b.name, 'name', { max: 100 })
  const locked = b.locked === undefined ? r.locked : bool(b.locked, 'locked')
  if (r.locked && !locked) can(a, 'backups.delete')
  if (locked && !r.locked && r.source !== 'manual' && !a.user.admin) await roomForBackup(a)
  await sql`update backups set name = ${name}, locked = ${locked} where id = ${r.id}`
  if (locked !== r.locked) await log(a, locked ? 'backup.lock' : 'backup.unlock', name, { backup: r.id })
  if (name !== r.name) await log(a, 'backup.rename', name, { backup: r.id, from: r.name })
  return c.json(view((await load(r.id)) ?? r))
})

backups.post('/servers/:id/backups/:backup/restore', async (c) => {
  const a = await access(c, 'backups.restore')
  const r = await find(a, c.req.param('backup'))
  const b = await body<Record<string, unknown>>(c)
  const truncate = b.truncate === undefined ? false : bool(b.truncate, 'truncate')
  const { done } = await startRestore(a, r, truncate)
  if (await inTime(done.then(() => true), holdOf(c))) return c.json({ ok: true })
  return c.json({ ok: false, running: true }, 202)
})

backups.post('/servers/:id/backups/:backup/upload', async (c) => {
  const a = await access(c, 'backups.create')
  const r = await find(a, c.req.param('backup'))
  return c.json(view(await retryUpload(a, r)), 202)
})

backups.get('/servers/:id/backups/:backup/download-url', async (c) => {
  const a = await access(c, 'backups.download')
  const r = await find(a, c.req.param('backup'))
  if (r.ok !== true || !r.daemon_id) throw conflict('This backup did not finish, so there is nothing to download.')
  if (inStorage(r)) {
    const to = await link(r, 3600)
    await log(a, 'backup.download', r.name, { backup: r.id })
    const { url, expiresAt } = await relayLink(c, a, to, `backup-${r.uuid}.tar.zst`, (await bucketFor(r)).allowPrivate === true)
    return c.json({ url, expiresAt })
  }
  await onItsNode(r)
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
  if (r.completed_at === null && r.task) throw conflict('This backup is still being made. Wait for it to finish.')
  if (r.restore_state === 'running') throw conflict('This backup is being restored. Wait for it to finish.')
  await ensureFree(a.server.id)
  await removeBackup(r)
  await log(a, 'backup.delete', r.name, { backup: r.id, forced: r.locked })
  return c.json({ ok: true })
})
