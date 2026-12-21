import { followTask, runWork, taskError, type NodeTask } from '../../daemon/tasks'
import { Hono } from 'hono'
import { open, seal } from '../../lib/crypto'
import { sql } from '../../lib/db'
import { ApiError, bad, body, bool, conflict, int, notFound, str } from '../../lib/http'
import { publicHost, publicUrl } from '../../lib/remote'
import { access, log, type Access } from '../../lib/servers'
import { nodeCan } from '../../lib/node-features'
import { keepAlive } from '../../lib/stale'
import { ensureFree } from '../../lib/work'
import { daemon, ensureDir, idParam, ip, iso, oneOf } from './common'

export const imports = new Hono()

const PROFILE_LIMIT = 10
const protocols = ['sftp', 'ftp', 'ftps'] as const

type ProfileRow = { id: string; name: string; protocol: string; host: string; port: number; username: string; path: string; key_auth: boolean; has_secret: boolean }

const profileRows = (serverId: string) => sql`
  select id::text, name, protocol, host, port, username, path, key_auth, secret_enc is not null as has_secret
  from import_profiles where server_id = ${serverId} order by import_profiles.id` as Promise<ProfileRow[]>

const profileView = (p: ProfileRow) => ({ id: p.id, name: p.name, protocol: p.protocol, host: p.host, port: Number(p.port), username: p.username, path: p.path, keyAuth: p.key_auth, hasSecret: p.has_secret })

function hostShape(v: unknown, field: string) {
  const h = str(v, field, { max: 253 }).toLowerCase().replace(/^\[|\]$/g, '')
  if (!/^[a-z0-9.:-]+$/.test(h)) throw bad("That doesn't look like a host address.", field)
  return h
}

function folder(v: unknown, field: string) {
  const p = str(v, field, { max: 255, optional: true }) || '/'
  if (!p.startsWith('/') || p.split('/').some((x) => x === '..') || /[\0\\]/.test(p)) throw bad('Use a folder path that starts with /.', field)
  return p
}

imports.get('/servers/:id/imports/profiles', async (c) => {
  const a = await access(c, 'settings.import')
  return c.json({ items: (await profileRows(a.server.id)).map(profileView) })
})

imports.put('/servers/:id/imports/profiles', async (c) => {
  const a = await access(c, 'settings.import')
  const b = await body(c)
  if (!Array.isArray(b.profiles)) throw bad('Send the list of saved connections.', 'profiles')
  if (b.profiles.length > PROFILE_LIMIT) throw bad(`You can save up to ${PROFILE_LIMIT} connections.`, 'profiles')
  const existing = await profileRows(a.server.id)
  const parsed: { id: string | null; name: string; protocol: string; host: string; port: number; username: string; path: string; keyAuth: boolean; secret: string | null | undefined }[] = []
  for (const [i, raw] of (b.profiles as unknown[]).entries()) {
    const p = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
    const f = (k: string) => `profiles.${i}.${k}`
    const id = p.id === undefined || p.id === null ? null : String(p.id)
    if (id && !existing.some((e) => e.id === id)) throw bad('One of those connections no longer exists. Reload and try again.', f('id'))
    const protocol = oneOf(p.protocol, f('protocol'), protocols, 'sftp')
    const secret = p.secret === undefined ? undefined : p.secret === null || p.secret === '' ? null : str(p.secret, f('secret'), { max: 16384 })
    parsed.push({
      id,
      name: str(p.name, f('name'), { max: 64 }),
      protocol,
      host: hostShape(p.host, f('host')),
      port: p.port === undefined ? (protocol === 'sftp' ? 22 : 21) : int(p.port, f('port'), { min: 1, max: 65535 }),
      username: str(p.username, f('username'), { max: 128 }),
      path: folder(p.path, f('path')),
      keyAuth: p.keyAuth === undefined ? false : bool(p.keyAuth, f('keyAuth')),
      secret,
    })
  }
  await sql.begin(async (tx) => {
    const keep = parsed.map((p) => p.id).filter((x): x is string => !!x)
    await tx`delete from import_profiles where server_id = ${a.server.id} and not (id = any(${keep}::bigint[]))`
    for (const p of parsed) {
      const enc = p.secret === undefined ? undefined : p.secret === null ? null : await seal(p.secret)
      if (p.id) {
        await tx`update import_profiles set name = ${p.name}, protocol = ${p.protocol}, host = ${p.host}, port = ${p.port}, username = ${p.username}, path = ${p.path}, key_auth = ${p.keyAuth},
          secret_enc = case when ${enc !== undefined} then ${enc ?? null}::bytea else secret_enc end where id = ${p.id} and server_id = ${a.server.id}`
      } else {
        await tx`insert into import_profiles (server_id, name, protocol, host, port, username, path, key_auth, secret_enc) values (${a.server.id}, ${p.name}, ${p.protocol}, ${p.host}, ${p.port}, ${p.username}, ${p.path}, ${p.keyAuth}, ${enc ?? null})`
      }
    }
  })
  await log(a, 'import.profiles', '', { count: parsed.length }, ip(c))
  return c.json({ items: (await profileRows(a.server.id)).map(profileView) })
})

const notReady = () => new ApiError(503, 'not_supported', "Copying straight from an SFTP or FTP host isn't ready on this node yet. Zip the files on the old host and import them from a download link instead.")

type Source = { protocol: string; host: string; port: number; username: string; password: string | null; private_key: string | null; path: string }

async function remoteSource(a: Access, b: Record<string, unknown>): Promise<{ source: Source; profile: string | null }> {
  if (b.profile !== undefined && b.profile !== null && b.profile !== '') {
    const [p] = await sql`select id::text, protocol, host, port, username, path, key_auth, secret_enc from import_profiles where id = ${idParam(String(b.profile), 'Saved connection')} and server_id = ${a.server.id}`
    if (!p) throw notFound('Saved connection')
    await publicHost(p.host, 'profile')
    const secret = p.secret_enc ? await open(new Uint8Array(p.secret_enc)) : null
    return { profile: p.id, source: { protocol: p.protocol, host: p.host, port: Number(p.port), username: p.username, password: p.key_auth ? null : secret, private_key: p.key_auth ? secret : null, path: b.path === undefined ? p.path : folder(b.path, 'path') } }
  }
  const protocol = oneOf(b.protocol, 'protocol', protocols, 'sftp')
  const port = b.port === undefined ? (protocol === 'sftp' ? 22 : 21) : int(b.port, 'port', { min: 1, max: 65535 })
  const host = hostShape(b.host, 'host')
  await publicHost(host)
  const secret = b.secret === undefined || b.secret === null || b.secret === '' ? null : str(b.secret, 'secret', { max: 16384 })
  const key = b.keyAuth === undefined ? false : bool(b.keyAuth, 'keyAuth')
  return { profile: null, source: { protocol, host, port, username: str(b.username, 'username', { max: 128 }), password: key ? null : secret, private_key: key ? secret : null, path: folder(b.path, 'path') } }
}

imports.post('/servers/:id/imports/test', async (c) => {
  const a = await access(c, 'settings.import')
  const b = await body(c)
  if (b.url !== undefined && b.url !== null && b.url !== '') {
    const u = await publicUrl(str(b.url, 'url', { max: 2048 }))
    return c.json({ ok: true, kind: 'url', url: u.toString() })
  }
  const { source } = await remoteSource(a, b)
  if (!(await nodeCan(a.server.node_id, 'remote-import'))) throw notReady()
  const r = await (await daemon(a)).call<{ files?: unknown }>('POST', `/api/servers/${a.server.uuid}/remote/list`, { source }, undefined, 45_000)
  const files = (Array.isArray(r?.files) ? r.files : []).slice(0, 500).map((f: { name?: unknown; size?: unknown; kind?: unknown }) => ({ name: String(f?.name ?? ''), size: Number(f?.size) || 0, kind: f?.kind === 'directory' ? 'directory' : 'file' }))
  return c.json({ ok: true, kind: 'remote', path: source.path, files })
})

type ImportRow = { id: string; source_url: string | null; profile_id: string | null; target_dir: string; status: string; bytes_done: number; bytes_total: number | null; files_done: number | null; error: string | null; started_at: string; finished_at: string | null }

const importView = (r: ImportRow) => ({ id: r.id, url: r.source_url, profile: r.profile_id, targetDir: r.target_dir, status: r.status, bytesDone: Number(r.bytes_done), bytesTotal: r.bytes_total === null ? null : Number(r.bytes_total), filesDone: r.files_done === null ? null : Number(r.files_done), error: r.error, startedAt: iso(r.started_at), finishedAt: iso(r.finished_at) })

const archive = /\.(zip|tar|tar\.gz|tgz|tar\.xz|txz|tar\.bz2|tbz2|tar\.zst|7z|rar|gz)$/i

const running = new Map<string, { abort: AbortController; done: Promise<void> }>()

export const settled = (id: string) => running.get(id)?.done ?? Promise.resolve()

const importCols = sql`id::text, source_url, profile_id::text, target_dir, status, bytes_done, bytes_total, files_done, error, started_at, finished_at`

async function importRow(id: string) {
  const [r] = await sql`select ${importCols} from imports where id = ${id}`
  return r as ImportRow
}

async function runImport(a: Access, id: string, url: string, target: string, extract: boolean, signal: AbortSignal, from?: string) {
  const rest = keepAlive('import', id)
  const step = () => {
    if (signal.aborted) throw new ApiError(409, 'cancelled', 'The import was cancelled.')
  }
  try {
    const d = await daemon(a)
    step()
    await ensureDir(d, a.server.uuid, target)
    step()
    const pulled = await runWork<{ path?: string; bytes?: number } | null>(d, a.server.uuid, 'files/pull', { root: target, url })
    step()
    const bytes = Number(pulled && typeof pulled === 'object' ? (pulled.bytes ?? 0) : 0) || 0
    await sql`update imports set bytes_done = ${bytes}, bytes_total = ${bytes} where id = ${id} and status = 'running'`
    const file = pulled && typeof pulled === 'object' && typeof pulled.path === 'string' ? pulled.path.split('/').pop() : undefined
    if (extract && file && archive.test(file)) {
      await runWork(d, a.server.uuid, 'files/decompress', { root: target, file })
      step()
      await d.call('POST', `/api/servers/${a.server.uuid}/files/delete`, { root: target, files: [file] })
    }
    step()
    const done = await sql`update imports set status = 'done', finished_at = now() where id = ${id} and status = 'running' returning id`
    if (done.length) await log(a, 'import.done', url, {}, from)
  } catch (e) {
    if (signal.aborted) return
    const message = e instanceof ApiError ? e.message : 'The import failed.'
    const failed = await sql`update imports set status = 'failed', error = ${message}, finished_at = now() where id = ${id} and status = 'running' returning id`
    if (failed.length) await log(a, 'import.failed', url, { error: message }, from)
  } finally {
    rest()
  }
}

const NEWS_MS = 3000

async function runRemote(a: Access, id: string, source: Source, target: string, overwrite: boolean, signal: AbortSignal, from?: string) {
  const rest = keepAlive('import', id)
  const label = `${source.protocol}://${source.host}${source.path}`
  try {
    const d = await daemon(a)
    await ensureDir(d, a.server.uuid, target)
    const started = await d.call<{ task?: string } | null>('POST', `/api/servers/${a.server.uuid}/remote/import`, { source, root: target, overwrite }, undefined, 45_000)
    if (!started?.task) throw new ApiError(502, 'daemon_error', 'The node did not start the import.')
    const task = started.task
    const stop = () => void d.call('DELETE', `/api/servers/${a.server.uuid}/tasks/${task}`).catch(() => {})
    if (signal.aborted) stop()
    signal.addEventListener('abort', stop, { once: true })
    let told = 0
    const news = async (t: NodeTask) => {
      if (signal.aborted) throw new ApiError(409, 'cancelled', 'The import was cancelled.')
      if (!t.progress || (t.state === 'running' && Date.now() - told < NEWS_MS)) return
      told = Date.now()
      await sql`update imports set bytes_done = ${Math.round(Number(t.progress.bytes_done) || 0)}, bytes_total = ${t.progress.bytes_total == null ? null : Math.round(Number(t.progress.bytes_total) || 0)}, files_done = ${t.progress.files_done == null ? null : Math.round(Number(t.progress.files_done) || 0)} where id = ${id} and status = 'running'`
    }
    const t = await followTask(d, a.server.uuid, task, 12 * 3_600_000, news)
    if (t.state === 'running') throw new ApiError(502, 'too_slow', 'The node is still copying after twelve hours, so the panel stopped waiting.')
    if (t.state === 'failed') throw taskError(t)
    const done = await sql`update imports set status = 'done', finished_at = now() where id = ${id} and status = 'running' returning id`
    if (done.length) await log(a, 'import.done', label, {}, from)
  } catch (e) {
    if (signal.aborted) return
    const message = e instanceof ApiError ? e.message : 'The import failed.'
    const failed = await sql`update imports set status = 'failed', error = ${message}, finished_at = now() where id = ${id} and status = 'running' returning id`
    if (failed.length) await log(a, 'import.failed', label, { error: message }, from)
  } finally {
    rest()
  }
}

imports.get('/servers/:id/imports', async (c) => {
  const a = await access(c, 'settings.import')
  const rows = (await sql`select ${importCols} from imports where server_id = ${a.server.id} order by imports.id desc limit 20`) as ImportRow[]
  return c.json({ items: rows.map(importView) })
})

imports.post('/servers/:id/imports', async (c) => {
  const a = await access(c, 'settings.import')
  const b = await body(c)
  const target = folder(b.targetDir, 'targetDir')
  const overwrite = b.overwrite === undefined ? false : bool(b.overwrite, 'overwrite')
  const remote = b.url === undefined || b.url === null || b.url === '' ? await remoteSource(a, b) : null
  if (remote && !(await nodeCan(a.server.node_id, 'remote-import'))) throw notReady()
  const url = remote ? null : (await publicUrl(str(b.url, 'url', { max: 2048 }))).toString()
  const extract = url === null ? false : b.extract === undefined ? archive.test(new URL(url).pathname) : bool(b.extract, 'extract')
  await ensureFree(a.server.id)
  const [busy] = await sql`select 1 from imports where server_id = ${a.server.id} and status in ('queued', 'running')`
  if (busy) throw conflict('Another import is still running. Wait for it or cancel it first.')
  const [row] = await sql`insert into imports (server_id, source_url, profile_id, target_dir, overwrite, status) values (${a.server.id}, ${url}, ${remote?.profile ?? null}, ${target}, ${overwrite}, 'running') returning id::text`
  await log(a, 'import.start', url ?? `${remote!.source.protocol}://${remote!.source.host}${remote!.source.path}`, { targetDir: target }, ip(c))
  const first = await importRow(row.id)
  const abort = new AbortController()
  const job = remote ? runRemote(a, row.id, remote.source, target, overwrite, abort.signal, ip(c)) : runImport(a, row.id, url!, target, extract, abort.signal, ip(c))
  const done = job.finally(() => running.delete(row.id))
  running.set(row.id, { abort, done })
  return c.json(importView(first), 202)
})

imports.delete('/servers/:id/imports/:import', async (c) => {
  const a = await access(c, 'settings.import')
  const id = idParam(c.req.param('import'), 'Import')
  const [r] = await sql`select status from imports where id = ${id} and server_id = ${a.server.id}`
  if (!r) throw notFound('Import')
  if (r.status !== 'queued' && r.status !== 'running') throw conflict('That import already finished.')
  running.get(id)?.abort.abort()
  await sql`update imports set status = 'cancelled', finished_at = now() where id = ${id} and status in ('queued', 'running')`
  await log(a, 'import.cancel', id, {}, ip(c))
  return c.body(null, 204)
})
