import type { Backup } from '../../contract/types'
import { daemonFor, type Daemon } from '../daemon/client'
import { followTask, readTask, taskError } from '../daemon/tasks'
import { emit } from '../plugins/events'
import { sql, type Sql } from './db'
import { ApiError, conflict, notFound } from './http'
import { holdFor } from './limits'
import { abandon, begin, complete, explain, look, missing, partSize, passing, presign, remove, sentParts, StorageError, versionOf, whole, type Bucket, type Fault } from './s3'
import { offWings } from './on-wings'
import { log, type Access } from './servers'
import { destination, destinationFor, type Destination, type Keep } from './storage'
import { claim, ensureFree, settleWork } from './work'

type Stored = { key: string; bucket: string; endpoint: string; etag?: string; version?: string | null }

export type Row = {
  id: string
  uuid: string
  server_id: string
  server_uuid: string
  server_node: string
  destination_id: string | null
  daemon_id: string | null
  name: string
  bytes: string | number | null
  checksum: string | null
  ok: boolean | null
  locked: boolean
  error: string | null
  created_at: Date
  completed_at: Date | null
  ignored: string[]
  node_id: string | null
  source: 'manual' | 'schedule'
  via: 'node' | 'panel'
  on_node: boolean
  task: string | null
  object: Stored | null
  upload_state: 'waiting' | 'sending' | 'stored' | 'failed' | null
  upload_id: string | null
  part_size: string | null
  uploaded: string | number
  upload_error: string | null
  upload_tries: number
  upload_next_at: Date | null
  restore_state: 'running' | 'done' | 'failed' | null
  restore_error: string | null
  restore_task: string | null
  storage: string | null
}

export type DaemonBackup = { id: string; bytes?: number; total_bytes?: number; sha256?: string; adapter?: string; task?: string; server?: string; schedule?: string; created_at?: number; ignored?: string }
type Upload = { state?: string; sent?: number; md5?: string[]; parts?: { number: number; etag: string }[]; fault?: Fault | null }

const HOUR = 3_600_000
const DAY = 86_400_000
const LINK_SECONDS = 24 * 3600
const RETRY_MINUTES = [1, 5, 15, 60, 180]
const OLD_NODE = "This node runs an older Imperium that can't send backups to the panel's storage. Update the node, then try again."

export const pace = { poll: 1500, offline: 10 * 60_000, beat: 20_000 }
export const backupHold = { ms: 20_000 }

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const columns = () => sql`b.id::text, b.uuid::text, b.server_id::text, s.uuid::text as server_uuid, s.node_id::text as server_node, b.destination_id::text, b.daemon_id, b.name, b.bytes, b.checksum, b.ok, b.locked, b.error, b.created_at, b.completed_at, b.ignored,
  b.node_id::text, b.source, b.via, b.on_node, b.task, b.object, b.upload_state, b.upload_id, b.part_size, b.uploaded, b.upload_error, b.upload_tries, b.upload_next_at, b.restore_state, b.restore_error, b.restore_task, d.name as storage`

export async function load(id: string): Promise<Row | null> {
  const [r] = await sql`select ${columns()} from backups b join servers s on s.id = b.server_id left join backup_destinations d on d.id = b.destination_id where b.id = ${id}`
  return (r as Row | undefined) ?? null
}

export async function loadAll(serverId: string): Promise<Row[]> {
  return (await sql`select ${columns()} from backups b join servers s on s.id = b.server_id left join backup_destinations d on d.id = b.destination_id where b.server_id = ${serverId} order by b.created_at desc, b.id desc`) as Row[]
}

export async function howFar(r: Row): Promise<number | null> {
  if (!r.task || r.completed_at) return null
  try {
    const t = await readTask(await daemonFor(r.node_id ?? r.server_node), r.server_uuid, r.task)
    const done = Number(t.progress?.bytes_done)
    const total = Number(t.progress?.bytes_total)
    return total > 0 && done >= 0 ? Math.min(99, Math.floor((done / total) * 100)) : null
  } catch {
    return null
  }
}

export function view(r: Row, live?: DaemonBackup, pct: number | null = null): Backup {
  const bytes = r.bytes !== null ? Number(r.bytes) : live ? Number(live.bytes ?? live.total_bytes ?? 0) : null
  return {
    id: r.id,
    name: r.name,
    bytes,
    ok: r.ok ?? (live ? true : null),
    locked: r.locked,
    error: r.error,
    createdAt: new Date(r.created_at).toISOString(),
    completedAt: iso(r.completed_at),
    making: r.completed_at || r.ok !== null ? null : { pct },
    source: r.source,
    offsite: r.upload_state === 'stored' || live?.adapter === 's3' || live?.adapter === 'restic',
    upload: r.upload_state
      ? {
          state: r.upload_state,
          storage: r.storage ?? '',
          pct: r.upload_state === 'stored' ? 100 : bytes ? Math.min(99, Math.floor((Number(r.uploaded) / bytes) * 100)) : 0,
          error: r.upload_error,
          retryAt: r.upload_state === 'waiting' && r.upload_tries > 0 ? iso(r.upload_next_at) : null,
        }
      : null,
    restore: r.restore_state ? { state: r.restore_state, error: r.restore_error } : null,
  }
}

const at = (r: Pick<Row, 'server_uuid'>, path: string) => `/api/servers/${r.server_uuid}/${path}`
const gone = (e: unknown) => e instanceof ApiError && (e.status === 404 || /not found|no backup/i.test(e.message))
const lost = (e: unknown) => e instanceof ApiError && e.code === 'job_lost'
const offline = (e: unknown) => e instanceof ApiError && (e.code === 'node_offline' || e.code === 'node_maintenance')

async function features(d: Daemon): Promise<string[]> {
  const s = await d.call<{ features?: unknown }>('GET', '/api/system')
  return Array.isArray(s?.features) ? s.features.map(String) : []
}

async function hold(id: string) {
  const claim = () => sql`update backups set busy_until = now() + interval '60 seconds' where id = ${id}`
  const [mine] = await sql`update backups set busy_until = now() + interval '60 seconds' where id = ${id} and (busy_until is null or busy_until < now()) returning id`
  if (!mine) return null
  const timer = setInterval(() => void claim().catch(() => {}), pace.beat)
  return async () => {
    clearInterval(timer)
    await sql`update backups set busy_until = null where id = ${id}`.catch(() => {})
  }
}

const running = new Set<Promise<unknown>>()
const restoring = new Set<string>()

function background(work: () => Promise<unknown>) {
  const p = work().catch((e) => console.error(`backup work failed: ${e instanceof Error ? e.message : 'unknown error'}`))
  running.add(p)
  void p.finally(() => running.delete(p))
}

export async function settled() {
  while (running.size) await Promise.allSettled([...running])
}

async function patient<T>(ask: () => Promise<T>): Promise<T> {
  const until = Date.now() + pace.offline
  for (;;) {
    try {
      return await ask()
    } catch (e) {
      if (!offline(e) || Date.now() > until) throw e
      await sleep(pace.poll * 4)
    }
  }
}

async function follow(d: Daemon, r: Pick<Row, 'server_uuid'>, task: string): Promise<unknown> {
  const t = await followTask<unknown>(d, r.server_uuid, task, DAY)
  if (t.state === 'running') throw new ApiError(502, 'too_slow', 'The node was still working on it after a day.')
  if (t.state === 'failed') throw taskError(t)
  return t.result
}

async function tell(r: Row, body: string) {
  await sql`insert into notifications (user_id, server_id, kind, title, body) select owner_id, id, 'backup', 'A backup of ' || name || ' is only on its node', ${body}::text from servers where id = ${r.server_id}`
}

async function announce(r: Row, ok: boolean, error: string | null) {
  const [s] = await sql`select short_id, uuid::text, name from servers where id = ${r.server_id}`
  if (s) emit('backup.finished', { server: s.short_id, uuid: s.uuid, name: s.name, backup: r.id, backupName: r.name, ok, bytes: r.bytes === null ? null : Number(r.bytes), error })
}

async function packed(r: Row, made: DaemonBackup | null | undefined, d: Daemon): Promise<DaemonBackup | null | undefined> {
  if (!made?.task) return made
  await sql`update backups set task = ${made.task} where id = ${r.id}`
  return finishPack(r, d, made.task)
}

async function finishPack(r: Row, d: Daemon, task: string) {
  try {
    return (await follow(d, r, task)) as DaemonBackup
  } catch (e) {
    if (!lost(e)) throw e
    const list = await patient(() => d.call<DaemonBackup[]>('GET', at(r, 'backups')))
    const found = Array.isArray(list) ? list.find((b) => b?.id === r.uuid) : undefined
    if (!found) throw new ApiError(502, 'daemon_error', 'The node restarted before the backup was finished.')
    return found
  }
}

type Outcome = { stored: boolean; refused?: string }

async function settlePack(r: Row, made: DaemonBackup | null | undefined, dest: Destination | null, how: Outcome) {
  const cloud = !!dest && dest.kind !== 'local'
  const state = !cloud ? null : how.stored ? 'stored' : how.refused ? 'failed' : 'waiting'
  await sql`
    update backups set daemon_id = ${made?.id ? String(made.id) : null}, bytes = ${made?.bytes ?? made?.total_bytes ?? null}, checksum = ${made?.sha256 || null}, ok = true, error = null, completed_at = now(), task = null,
      via = ${cloud && !how.stored && !how.refused && dest?.bucket ? 'panel' : 'node'}, upload_state = ${state}, upload_error = ${how.refused ?? null}, upload_next_at = ${state === 'waiting' ? sql`now()` : null}, stored_at = ${how.stored ? sql`now()` : null}
    where id = ${r.id} and completed_at is null`
  const now = await load(r.id)
  if (!now) return null
  if (state === 'waiting') kick(r.id)
  else await announce(now, state !== 'failed', how.refused ?? null)
  return now
}

type Quiet = () => boolean

async function failPack(r: Row, e: unknown, quiet: Quiet = () => false) {
  const message = e instanceof ApiError ? e.message : 'The node could not make the backup.'
  const [failed] = await sql`update backups set ok = false, error = ${message}, completed_at = now(), task = null where id = ${r.id} and completed_at is null returning id`
  if (!failed) return
  if (!quiet()) await sql`insert into notifications (user_id, server_id, kind, title, body) select owner_id, id, 'backup', 'Backup of ' || name || ' failed', ${`${r.name}: ${message}`}::text from servers where id = ${r.server_id}`
  await announce(r, false, message)
}

async function pack(r: Row, quiet: Quiet): Promise<Row> {
  const release = await hold(r.id)
  try {
    const dest = await destination(r.destination_id)
    const d = await daemonFor(r.server_node)
    const ask = (adapter: string) => d.call<DaemonBackup>('POST', at(r, 'backup'), { adapter, ignore: r.ignored.join('\n'), id: r.uuid }, { background: 'true' }, HOUR)
    const how: Outcome = { stored: false }
    let made: DaemonBackup | null | undefined
    if (dest && dest.kind !== 'local' && !(await features(d)).includes('backup-upload')) {
      try {
        made = await packed(r, await ask('s3'), d)
        how.stored = true
      } catch (e) {
        if (!(e instanceof ApiError) || !/no s3 bucket/i.test(e.message)) throw e
        how.refused = OLD_NODE
      }
    }
    if (!how.stored) made = await packed(r, await ask('local'), d)
    const done = await settlePack(r, made, dest, how)
    if (!done) throw conflict('This backup was deleted while it was being made.')
    return done
  } catch (e) {
    if (!offline(e) || !(await load(r.id))?.task) await failPack(r, e, quiet)
    throw e
  } finally {
    await release?.()
  }
}

type Options = { name: string; ignored?: string[]; locked?: boolean; wait?: boolean; holdMs?: number; anyLimit?: boolean; work?: string }

export async function inTime<T>(work: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([work, new Promise<null>((r) => (timer = setTimeout(() => r(null), ms)))])
  } finally {
    clearTimeout(timer)
  }
}

export async function slotsUsed(serverId: string, db: Sql = sql) {
  const [{ n }] = await db`select count(*)::int as n from backups where server_id = ${serverId} and ok is distinct from false and (source = 'manual' or locked)`
  return n as number
}

async function checkSlots(serverId: string, limit: number, db: Sql) {
  if (limit <= 0) throw conflict('This server is not allowed any backups. Ask an admin to raise the limit.')
  if ((await slotsUsed(serverId, db)) >= limit) throw conflict(`This server already has ${limit} backup${limit === 1 ? '' : 's'}, which is its limit. Delete one first.`)
}

export async function roomForBackup(a: Pick<Access, 'server'>) {
  const [s] = await sql`select backup_limit from servers where id = ${a.server.id}`
  await checkSlots(a.server.id, Number(s?.backup_limit ?? 0), sql)
}

export async function createBackup(a: Pick<Access, 'server' | 'user'>, opts: Options): Promise<Backup> {
  const { name, ignored = [], locked = false } = opts
  const id = await sql.begin(async (tx) => {
    const [s] = await tx`select backup_limit, node_id::text from servers where id = ${a.server.id} for update`
    await ensureFree(a.server.id, { except: opts.work }, tx as unknown as Sql)
    const limit = Number(s.backup_limit)
    if (!opts.anyLimit) {
      await checkSlots(a.server.id, limit, tx as unknown as Sql)
      await holdFor(tx as unknown as Sql, a.server.id, { backups: 1 })
    }
    const [busy] = await tx`select 1 from backups where server_id = ${a.server.id} and ok is null and completed_at is null and (task is not null or created_at > now() - interval '2 hours')`
    if (busy) throw conflict('A backup is already being made. Wait for it to finish.')
    const dest = await destinationFor(s.node_id, tx)
    const [r] = await tx`insert into backups (server_id, destination_id, node_id, name, ignored, locked) values (${a.server.id}, ${dest?.id ?? null}, ${s.node_id}, ${name}, ${sql.array(ignored, 'TEXT')}, ${locked}) returning id::text`
    return r.id as string
  })
  await log(a, 'backup.create', name, { backup: id })
  const row = (await load(id))!
  let watched = true
  const done = pack(row, () => watched)
  done.catch(() => {})
  const made = opts.wait ? await done : await inTime(done, opts.holdMs ?? backupHold.ms)
  if (!made) watched = false
  const now = made ?? (await load(id))
  if (!now) throw notFound('Backup')
  return view(now)
}

const same = (r: Row, there: DaemonBackup | undefined) => !!there && (r.bytes === null || Number(there.bytes ?? there.total_bytes ?? -1) === Number(r.bytes))

export async function confirmBackup(id: string) {
  const r = await load(id)
  if (r?.ok === true && r.completed_at && r.daemon_id) {
    if (r.upload_state === 'stored') return
    const d = await daemonFor(r.node_id ?? r.server_node)
    const list = await patient(() => d.call<DaemonBackup[]>('GET', at(r, 'backups')))
    if (same(r, Array.isArray(list) ? list.find((b) => b?.id === r.daemon_id) : undefined)) return
    if ((await load(id))?.upload_state === 'stored') return
  }
  throw new ApiError(502, 'backup_failed', 'The backup could not be found again on the node, so nothing was changed.')
}

const objectKey = (b: Bucket, r: Row) => [b.prefix, r.server_uuid, `${r.uuid}.tar.zst`].filter(Boolean).join('/')

class Refused extends Error {}

async function followUpload(d: Daemon, r: Row): Promise<Upload | null> {
  for (;;) {
    let u: Upload
    try {
      u = await patient(() => d.call<Upload>('GET', at(r, `backups/${encodeURIComponent(r.daemon_id!)}/upload`)))
    } catch (e) {
      if (gone(e)) return null
      throw e
    }
    if (u?.state !== 'running') return u?.state ? u : null
    const [still] = await sql`update backups set uploaded = ${Math.round(u.sent ?? 0)} where id = ${r.id} returning id`
    if (!still) throw new Refused('gone')
    await sleep(pace.poll)
  }
}

async function sendOwn(d: Daemon, r: Row) {
  await d.call('POST', at(r, `backups/${encodeURIComponent(r.daemon_id!)}/upload`), { own: true })
  const u = await followUpload(d, r)
  if (!u) throw new ApiError(503, 'node_offline', 'The node restarted while it was sending the backup.')
  if (u.state !== 'done') throw new Refused(`The node could not send it to its own storage. ${u.fault?.message ?? ''}`.trim())
  await stored(r, null)
}

const outdated = (f: Fault) => f.code === 'NoSuchUpload' ? false : /expired/i.test(`${f.code} ${f.message}`)

async function sendParts(d: Daemon, r: Row, b: Bucket) {
  const bytes = Number(r.bytes)
  const size = Number(r.part_size ?? 0) || partSize(bytes)
  const total = Math.max(1, Math.ceil(bytes / size))
  const key = r.object?.key ?? objectKey(b, r)
  let uploadId = r.upload_id
  let listed: Awaited<ReturnType<typeof sentParts>> = []
  if (uploadId) {
    try {
      listed = await sentParts(b, key, uploadId)
    } catch (e) {
      if (!missing(e)) throw e
      uploadId = null
    }
  }
  if (!uploadId) {
    uploadId = await begin(b, key)
    const object: Stored = { key, bucket: b.bucket, endpoint: b.endpoint }
    const [kept] = await sql`update backups set object = ${object}, upload_id = ${uploadId}, part_size = ${size} where id = ${r.id} returning id`
    if (!kept) {
      await abandon(b, key, uploadId)
      throw new Refused('gone')
    }
  }
  const expected = (n: number) => (n === total ? bytes - size * (total - 1) : size)
  const fresh = new Set<number>()
  let md5: string[] | null = null
  for (let round = 0; ; round++) {
    const good = new Set(listed.filter((p) => p.bytes === expected(p.number) && (!md5 || p.etag === md5[p.number - 1] || fresh.has(p.number))).map((p) => p.number))
    const left = Array.from({ length: total }, (_, i) => i + 1).filter((n) => !good.has(n))
    if (md5 && !left.length) break
    if (round >= 4) throw new StorageError({ kind: 'network' })
    const parts = left.map((number) => ({ number, url: presign(b, 'PUT', key, { partNumber: String(number), uploadId: uploadId! }, LINK_SECONDS) }))
    await patient(() => d.call('POST', at(r, `backups/${encodeURIComponent(r.daemon_id!)}/upload`), { part_size: size, parts, private: b.allowPrivate === true }))
    const u = await followUpload(d, r)
    if (u?.fault && !(u.parts?.length && outdated(u.fault))) throw new StorageError(u.fault, 'The node')
    if (u?.parts?.length) round = 0
    if (u?.md5?.length === total) md5 = u.md5
    for (const p of u?.parts ?? []) fresh.add(p.number)
    listed = await sentParts(b, key, uploadId)
  }
  try {
    await complete(b, key, uploadId, listed.filter((p) => p.number <= total))
  } catch (e) {
    if (!missing(e)) throw e
  }
  const there = await look(b, key)
  if (!there) throw new StorageError({ kind: 'network' })
  if (!whole(there, bytes, total)) {
    await remove(b, key, there.version)
    await sql`update backups set upload_id = null, uploaded = 0 where id = ${r.id}`
    throw new Refused('The storage kept something other than what was sent, so the copy there was removed. Try again.')
  }
  const object: Stored = { key, bucket: b.bucket, endpoint: b.endpoint, etag: there.etag, version: there.version }
  if (!(await stored(r, object))) await remove(b, key, there.version)
}

async function stored(r: Row, object: Stored | null) {
  const [kept] = await sql`
    update backups set upload_state = 'stored', upload_id = null, upload_error = null, upload_tries = 0, upload_next_at = null, stored_at = now(), uploaded = coalesce(bytes, 0), object = ${object}
    where id = ${r.id} returning id`
  if (!kept) return false
  if (r.destination_id) await sql`update backup_destinations set failing_since = null, failing_error = null, told_at = null where id = ${r.destination_id} and failing_since is not null`
  await sql`insert into activity (server_id, actor_kind, event, subject, properties) values (${r.server_id}, 'system', 'backup.stored', ${r.name}, ${{ backup: r.id, storage: r.storage }})`
  await announce(r, true, null)
  return true
}

async function reportFailing(destinationId: string, why: string) {
  const [d] = await sql`
    update backup_destinations set failing_since = coalesce(failing_since, now()), failing_error = ${why.slice(0, 500)}, told_at = case when told_at is null or told_at < now() - interval '1 day' then now() else told_at end
    where id = ${destinationId} returning name, told_at = now() as tell`
  if (!d?.tell) return
  await sql`
    insert into notifications (user_id, kind, title, body)
    select id, 'backup', ${`Backups can't be sent to ${d.name}`}::text, ${`${why} Until this works again they stay on the nodes, and each server keeps only its newest ${FAILED_KEPT} unsent scheduled backups there.`}::text
    from users where admin and suspended_at is null`
}

function reason(e: unknown, dest: Destination | null): { text: string; again: boolean; storage?: boolean } {
  if (e instanceof StorageError && dest?.bucket) return { text: explain(e.fault, dest.bucket, e.who), again: passing(e.fault) || e.fault.code === 'NoSuchUpload', storage: e.fault.kind !== 'file' && e.fault.code !== 'Damaged' }
  if (e instanceof Refused) return { text: e.message, again: false }
  if (e instanceof ApiError) {
    if (/no s3 bucket/i.test(e.message)) return { text: 'This storage has no access key, and the node has no storage of its own. Add a key under Admin, Backup storage.', again: false, storage: true }
    if (e.status === 404 && !/not found/i.test(e.message)) return { text: OLD_NODE, again: false }
    if (gone(e)) return { text: 'The node no longer has its copy of this backup.', again: false }
    return { text: e.message, again: true }
  }
  return { text: 'Something went wrong while sending it.', again: true }
}

export async function send(id: string) {
  const release = await hold(id)
  if (!release) return
  let r: Row | null = null
  let dest: Destination | null = null
  try {
    r = await load(id)
    if (!r || r.ok !== true || !r.daemon_id || (r.upload_state !== 'waiting' && r.upload_state !== 'sending')) return
    dest = await destination(r.destination_id)
    if (!dest || dest.kind === 'local') throw new Refused('The storage this backup was meant for was removed.')
    if (!r.on_node) throw new Refused('The node no longer has its copy of this backup.')
    await sql`update backups set upload_state = 'sending', via = ${dest.bucket ? 'panel' : 'node'} where id = ${id}`
    const d = await daemonFor(r.node_id ?? r.server_node)
    if (dest.bucket) await sendParts(d, r, dest.bucket)
    else await sendOwn(d, r)
  } catch (e) {
    if (!r) throw e
    const why = reason(e, dest)
    const wait = why.again ? RETRY_MINUTES[r.upload_tries] : undefined
    const [kept] = await sql`
      update backups set upload_state = ${wait ? 'waiting' : 'failed'}, upload_error = ${why.text}, upload_tries = upload_tries + 1, upload_next_at = now() + make_interval(mins => ${wait ?? 0})
      where id = ${id} and upload_state <> 'stored' returning id`
    if (kept && !wait) {
      await sql`insert into activity (server_id, actor_kind, event, subject, properties) values (${r.server_id}, 'system', 'backup.upload_failed', ${r.name}, ${{ backup: id, storage: r.storage, error: why.text }})`
      await tell(r, `${r.name} was not sent to ${r.storage ?? 'the storage'}. ${why.text}`)
      await announce(r, false, why.text)
      if (why.storage && r.destination_id) await reportFailing(r.destination_id, why.text)
    }
  } finally {
    await release()
  }
  await tidy(id)
}

async function tidy(id: string) {
  const [mine] = await sql`update backups set on_node = false where id = ${id} and via = 'panel' and upload_state = 'stored' and on_node and restore_state is distinct from 'running' returning id`
  const r = mine ? await load(id) : null
  if (!r?.daemon_id) return
  try {
    await (await daemonFor(r.node_id ?? r.server_node)).call('DELETE', at(r, `backups/${encodeURIComponent(r.daemon_id)}`))
  } catch (e) {
    if (!gone(e)) await sql`update backups set on_node = true where id = ${id}`
  }
}

export function kick(id: string) {
  background(async () => {
    for (let i = 0; i < 40; i++) {
      const [r] = await sql`select busy_until > now() as busy from backups where id = ${id}`
      if (!r?.busy) break
      await sleep(250)
    }
    await send(id)
  })
}

export async function retryUpload(a: Access, r: Row) {
  if (r.ok !== true || !r.daemon_id) throw conflict('This backup did not finish, so there is nothing to send.')
  if (r.upload_state === 'stored') throw conflict('This backup is already in the storage.')
  if (r.upload_state === 'sending') throw conflict('This backup is being sent already.')
  if (!r.on_node) throw conflict('The node no longer has its copy of this backup.')
  const dest = r.object ? await destination(r.destination_id) : await destinationFor(r.node_id ?? r.server_node)
  if (!dest || dest.kind === 'local') throw conflict('There is no backup storage to send it to. An admin can add one under Admin, Backup storage.')
  await sql`update backups set destination_id = ${dest.id}, upload_state = 'waiting', upload_tries = 0, upload_error = null, upload_next_at = now() where id = ${r.id} and upload_state is distinct from 'stored'`
  await log(a, 'backup.retry', r.name, { backup: r.id })
  kick(r.id)
  return (await load(r.id))!
}

export async function bucketFor(r: Row): Promise<Bucket> {
  const dest = await destination(r.destination_id)
  if (!dest?.bucket) throw conflict('The storage that holds this backup has no access key any more. An admin has to add it back.')
  return dest.bucket
}

async function fromStorage<T>(b: Bucket, work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (e) {
    if (e instanceof StorageError) throw new ApiError(502, passing(e.fault) ? 'storage_offline' : 'storage_error', explain(e.fault, b))
    throw e
  }
}

export async function link(r: Row, seconds: number) {
  const b = await bucketFor(r)
  const kept = r.object!.version ?? null
  const there = await fromStorage(b, () => look(b, r.object!.key, kept))
  if (!there) throw conflict('This backup is no longer in the storage. Someone may have deleted it there.')
  if (r.bytes !== null && there.bytes !== Number(r.bytes)) throw conflict('The copy in the storage is not the size it should be, so it was not used.')
  return presign(b, 'GET', r.object!.key, versionOf(b, there.version && kept), seconds)
}

export const inStorage = (r: Row) => r.via === 'panel' && r.upload_state === 'stored' && !!r.object

export async function onItsNode(r: Row) {
  if (!r.node_id || r.node_id === r.server_node) return
  const [n] = await sql`select name from nodes where id = ${r.node_id}`
  throw conflict(n ? `This backup is only on ${n.name}, and the server has moved to another node. Send it to backup storage first.` : 'This backup was on a node that has been removed.')
}

export async function startRestore(a: Access, r: Row, truncate: boolean): Promise<{ done: Promise<void> }> {
  if (r.ok !== true || !r.daemon_id) throw conflict('This backup did not finish, so it cannot be restored.')
  if (!inStorage(r)) await onItsNode(r)
  await claim(a, { kind: 'restore', subject: r.name, steps: ['restore'], status: 'restoring' })
  restoring.add(r.id)
  try {
    await sql`update backups set restore_state = 'running', restore_error = null, restore_task = null, restore_at = now() where id = ${r.id}`
    r = (await load(r.id)) ?? r
    if (!inStorage(r)) await onItsNode(r)
  } catch (e) {
    restoring.delete(r.id)
    await settleRestore(r, restoreError(e))
    throw e
  }
  const work = async () => {
    try {
      const d = await daemonFor(r.server_node)
      let source: { url: string; sha256: string; bytes: number; private: boolean } | undefined
      if (inStorage(r)) {
        if (!(await features(d)).includes('backup-upload')) throw conflict("This node runs an older Imperium that can't restore from the panel's storage. Update the node, then try again.")
        source = { url: await link(r, LINK_SECONDS), sha256: r.checksum ?? '', bytes: Number(r.bytes), private: (await bucketFor(r)).allowPrivate === true }
      }
      const id = source ? r.uuid : r.daemon_id!
      const res = await d.call<{ task?: string }>('POST', at(r, `backups/${encodeURIComponent(id)}/restore`), { truncate_directory: truncate, ...(source ? { source } : {}) }, { background: 'true' }, HOUR)
      if (res?.task) {
        await sql`update backups set restore_task = ${res.task} where id = ${r.id}`
        await follow(d, r, res.task)
      }
      await settleRestore(r, null)
    } catch (e) {
      if (!offline(e) || !(await load(r.id))?.restore_task) await settleRestore(r, restoreError(e))
      throw e
    } finally {
      restoring.delete(r.id)
    }
    await log(a, 'backup.restore', r.name, { backup: r.id, truncate })
  }
  const done = work()
  done.catch(() => {})
  return { done }
}

const restoreError = (e: unknown) => (e instanceof ApiError ? e.message : 'The restore stopped unexpectedly.')

async function settleRestore(r: Row, error: string | null) {
  await sql`update backups set restore_state = ${error ? 'failed' : 'done'}, restore_error = ${error}, restore_task = null where id = ${r.id} and restore_state = 'running'`
  await sql.begin(async (tx) => {
    await tx`update servers set status = null where id = ${r.server_id} and status = 'restoring'`
    await settleWork(tx as unknown as Sql, r.server_id, 'restoring', !error, error)
  })
}

export async function removeBackup(r: Row) {
  if (r.object) await offWings(r.server_id, 'Deleting the backup')
  if (r.object && r.upload_state !== 'failed') {
    const b = await bucketFor(r)
    await fromStorage(b, async () => {
      if (r.upload_id) await abandon(b, r.object!.key, r.upload_id)
      await remove(b, r.object!.key, r.object!.version ?? null)
    })
    await sql`update backups set object = null, upload_id = null, upload_state = null where id = ${r.id}`
  }
  if (r.daemon_id && r.on_node) {
    try {
      await (await daemonFor(r.node_id ?? r.server_node)).call('DELETE', at(r, `backups/${encodeURIComponent(r.daemon_id)}`))
    } catch (e) {
      if (!gone(e)) throw e
    }
  }
  await sql`delete from backups where id = ${r.id}`
}

async function resumePack(r: Row) {
  const release = await hold(r.id)
  if (!release) return
  try {
    const d = await daemonFor(r.node_id ?? r.server_node)
    const made = await finishPack(r, d, r.task!)
    await settlePack(r, made, await destination(r.destination_id), { stored: made?.adapter === 's3' })
  } catch (e) {
    if (!offline(e) || Date.now() - new Date(r.created_at).getTime() > DAY) await failPack(r, e)
  } finally {
    await release()
  }
}

async function resumeRestore(r: Row) {
  const [s] = await sql`select 1 from backups where id = ${r.id} and restore_state = 'running' and (busy_until is null or busy_until < now())`
  if (!s) return
  const release = await hold(r.id)
  if (!release) return
  try {
    await follow(await daemonFor(r.server_node), r, r.restore_task!)
    await settleRestore(r, null)
  } catch (e) {
    if (!offline(e)) await settleRestore(r, lost(e) ? 'The node restarted before the restore was finished. Restore it again.' : restoreError(e))
  } finally {
    await release()
  }
}

const mine = new Map<string, string>()
const PER_NODE = 5

function once(key: string, node: string, work: () => Promise<unknown>) {
  if (mine.has(key) || mine.size >= 100 || [...mine.values()].filter((n) => n === node).length >= PER_NODE) return
  mine.set(key, node)
  background(() => work().finally(() => mine.delete(key)))
}

export async function resumeBackups() {
  await sql`update backups set ok = false, error = 'The panel stopped while this backup was being made.', completed_at = now()
    where ok is null and completed_at is null and task is null and daemon_id is null and created_at < now() - interval '2 hours' and (busy_until is null or busy_until < now())`
  const lost = (await sql`select id::text from backups where restore_state = 'running' and restore_task is null and restore_at < now() - interval '2 hours'`) as { id: string }[]
  for (const x of lost) {
    const r = restoring.has(x.id) ? null : await load(x.id)
    if (r) await settleRestore(r, 'The panel stopped while this backup was being restored. Restore it again.')
  }
  const rows = (await sql`
    select id::text, node, task, completed_at, upload_state, restore_state, restore_task from (
    select b.id, coalesce(b.node_id, s.node_id)::text as node, b.task, b.completed_at, b.upload_state, b.restore_state, b.restore_task,
      row_number() over (partition by coalesce(b.node_id, s.node_id) order by (b.restore_state is not distinct from 'running') desc, b.id) as turn
    from backups b join servers s on s.id = b.server_id
    where (b.busy_until is null or b.busy_until < now())
      and ((b.completed_at is null and b.task is not null) or (b.upload_state in ('waiting', 'sending') and coalesce(b.upload_next_at, now()) <= now()) or (b.restore_state = 'running' and b.restore_task is not null)
        or (b.via = 'panel' and b.upload_state = 'stored' and b.on_node))
    ) x where turn <= ${PER_NODE * 2} order by turn, id limit 200`) as { id: string; node: string }[]
  for (const x of rows) {
    if (restoring.has(x.id)) continue
    once(x.id, x.node, async () => {
      const r = await load(x.id)
      if (!r) return
      if (!r.completed_at && r.task) await resumePack(r)
      else if (r.restore_state === 'running' && r.restore_task) await resumeRestore(r)
      else if (r.upload_state === 'waiting' || r.upload_state === 'sending') await send(r.id)
      else await tidy(r.id)
    })
  }
  return rows.length
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const said = (v: unknown, max: number) => (typeof v === 'string' ? v.replaceAll('\0', '').slice(0, max) : '')

export function scheduledBackup(v: unknown) {
  const b = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
  const id = said(b.id, 40)
  const server = said(b.server, 40)
  if (!UUID.test(id) || !UUID.test(server)) return null
  const at = typeof b.created_at === 'number' && b.created_at > 0 && b.created_at * 1000 < Date.now() + 86_400_000 ? new Date(b.created_at * 1000) : new Date()
  const bytes = typeof b.bytes === 'number' && Number.isSafeInteger(b.bytes) && b.bytes >= 0 ? b.bytes : null
  return { id, server, adapter: said(b.adapter, 20), name: said(b.schedule, 100) || 'Scheduled backup', ignored: said(b.ignored, 20_000).split('\n').filter(Boolean), bytes, sha256: said(b.sha256, 128) || null, made: at }
}

export async function adoptScheduled() {
  const nodes = await sql`select id::text from nodes where token_enc is not null and api_url is not null and not maintenance and last_seen_at > now() - interval '5 minutes' order by id`
  let adopted = 0
  for (const n of nodes) {
    let list: DaemonBackup[]
    try {
      list = await (await daemonFor(n.id)).call<DaemonBackup[]>('GET', '/api/backups/scheduled')
    } catch {
      continue
    }
    if (!Array.isArray(list) || !list.length) continue
    const dest = await destinationFor(n.id)
    for (const raw of list) {
      try {
        if (await adopt(n.id, raw, dest)) adopted++
      } catch (e) {
        console.error(`could not take over a scheduled backup from node ${n.id}: ${(e as Error).message}`)
      }
    }
  }
  return adopted
}

async function adopt(node: string, raw: DaemonBackup, dest: Awaited<ReturnType<typeof destinationFor>>) {
  const b = scheduledBackup(raw)
  if (!b) return false
  const away = b.adapter === 's3' || b.adapter === 'restic'
  const state = away ? 'stored' : dest && dest.kind !== 'local' ? 'waiting' : null
  const [r] = await sql`
    insert into backups (uuid, server_id, destination_id, node_id, daemon_id, name, ignored, source, via, bytes, checksum, ok, created_at, completed_at, upload_state, upload_next_at, stored_at)
    select ${b.id}::uuid, s.id, ${away ? null : (dest?.id ?? null)}::bigint, s.node_id, ${b.id}::text, ${b.name}::text, ${sql.array(b.ignored, 'TEXT')}::text[], 'schedule', 'node',
      ${b.bytes}::bigint, ${b.sha256}::text, true, ${b.made}::timestamptz, now(), ${state}::text,
      case when ${state === 'waiting'}::boolean then now() end, case when ${away}::boolean then now() end
    from servers s where s.uuid = ${b.server}::uuid and s.node_id = ${node}
    on conflict (uuid) do nothing returning id::text`
  if (!r) return false
  if (state === 'waiting') kick(r.id)
  else {
    const row = await load(r.id)
    if (row) await announce(row, true, null)
  }
  return true
}

type Kept = { id: string; made: Date; offsite: boolean; locked: boolean; failed?: boolean }

const FAILED_KEPT = 3

const day = (d: Date) => d.toISOString().slice(0, 10)
const month = (d: Date) => d.toISOString().slice(0, 7)
const week = (d: Date) => {
  const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()))
  x.setUTCDate(x.getUTCDate() - ((x.getUTCDay() + 6) % 7))
  return day(x)
}

export function expired(rows: Kept[], keep: Keep, room: number): string[] {
  const newest = [...rows].sort((a, b) => b.made.getTime() - a.made.getTime())
  const good = newest.filter((r) => !r.failed)
  const unsent = newest.filter((r) => r.failed)
  const safe = new Set([newest[0]?.id, good[0]?.id, newest.find((r) => r.offsite)?.id, ...newest.filter((r) => r.locked).map((r) => r.id)].filter(Boolean) as string[])
  const out = new Set<string>()
  if (keep.daily || keep.weekly || keep.monthly) {
    const held = new Set<string>()
    for (const [n, bucket] of [[keep.daily, day], [keep.weekly, week], [keep.monthly, month]] as const) {
      const seen = new Set<string>()
      for (const r of good) {
        if (seen.size >= n) break
        if (seen.has(bucket(r.made))) continue
        seen.add(bucket(r.made))
        held.add(r.id)
      }
    }
    for (const r of good) if (!held.has(r.id) && !safe.has(r.id)) out.add(r.id)
  }
  for (const r of unsent.slice(FAILED_KEPT)) if (!safe.has(r.id)) out.add(r.id)
  const most = Math.min(keep.most || Infinity, Math.max(room, 1))
  let left = newest.filter((r) => !out.has(r.id) && !r.locked).length
  for (const r of [...unsent.reverse(), ...good.reverse()]) {
    if (left <= most) break
    if (out.has(r.id) || safe.has(r.id)) continue
    out.add(r.id)
    left--
  }
  return [...out]
}

export type Round = { down: Set<string>; until: number }

export const newRound = (ms = 5 * 60_000): Round => ({ down: new Set(), until: Date.now() + ms })

type Scheduled = Kept & { destination: string | null }

const NO_RULES: Keep = { daily: 0, weekly: 0, monthly: 0, most: 0 }

async function overdue(rows: Scheduled[], room: number, rules: Map<string, Keep>) {
  const out = new Set<string>()
  for (const id of new Set(rows.map((r) => r.destination))) {
    if (id && !rules.has(id)) rules.set(id, (await destination(id))?.keep ?? NO_RULES)
    for (const x of expired(rows.filter((r) => r.destination === id), id ? rules.get(id)! : NO_RULES, Infinity)) out.add(x)
  }
  for (const x of expired(rows.filter((r) => !out.has(r.id)), NO_RULES, room)) out.add(x)
  return rows.filter((r) => out.has(r.id)).sort((x, y) => x.made.getTime() - y.made.getTime()).map((r) => r.id)
}

export async function pruneBackups(round = newRound()) {
  const rows = await sql`
    select b.id::text, b.server_id::text, b.destination_id::text, b.created_at, b.locked, coalesce(b.upload_state = 'stored', false) as offsite, coalesce(b.upload_state = 'failed', false) as failed, s.backup_limit,
      (select count(*)::int from backups m where m.server_id = b.server_id and m.ok is distinct from false and (m.source = 'manual' or m.locked)) as pinned
    from backups b join servers s on s.id = b.server_id
    where b.source = 'schedule' and b.ok and (b.upload_state is null or b.upload_state in ('stored', 'failed')) and b.restore_state is distinct from 'running' and (b.busy_until is null or b.busy_until < now())
      and not exists (select 1 from server_work w where w.server_id = b.server_id and w.finished_at is null)
    order by b.id`
  const servers = new Map<string, { room: number; rows: Scheduled[] }>()
  for (const r of rows) {
    const g = servers.get(r.server_id) ?? { room: Number(r.backup_limit) - r.pinned, rows: [] }
    g.rows.push({ id: r.id, made: new Date(r.created_at), offsite: r.offsite, locked: r.locked, failed: r.failed, destination: r.destination_id })
    servers.set(r.server_id, g)
  }
  const rules = new Map<string, Keep>()
  let pruned = 0
  let turns: string[][] = []
  for (const g of servers.values()) turns.push(await overdue(g.rows, g.room, rules))
  while ((turns = turns.filter((t) => t.length)).length) {
    for (const mine of turns) {
      if (pruned >= 100 || Date.now() > round.until) return pruned
      const id = mine.shift()!
      const r = await load(id)
      if (!r || r.locked) continue
      const storage = `storage ${r.destination_id}`
      const node = `node ${r.node_id ?? r.server_node}`
      if ((r.object && r.upload_state !== 'failed' && round.down.has(storage)) || (r.on_node && round.down.has(node))) continue
      try {
        await removeBackup(r)
      } catch (e) {
        if (!(e instanceof ApiError)) throw e
        if (e.code === 'storage_offline') round.down.add(storage)
        else if (offline(e)) round.down.add(node)
        else mine.length = 0
        continue
      }
      await sql`insert into activity (server_id, actor_kind, event, subject, properties) values (${r.server_id}, 'system', 'backup.delete', ${r.name}, ${{ backup: r.id, retention: true }})`
      pruned++
    }
  }
  return pruned
}

export async function clearRemovals(round = newRound()) {
  const rows = await sql`select id::text, destination_id::text, object, upload_id, tries from backup_removals where next_at <= now() order by next_at limit 100`
  let done = 0
  for (const x of rows) {
    if (Date.now() > round.until) break
    const storage = `storage ${x.destination_id}`
    if (round.down.has(storage)) continue
    const b = (await destination(x.destination_id))?.bucket
    const object = x.object as Stored
    try {
      if (!b) throw new Error('no key')
      if (x.upload_id) await abandon(b, object.key, x.upload_id)
      await remove(b, object.key, object.version ?? null)
      await sql`delete from backup_removals where id = ${x.id}`
      done++
    } catch (e) {
      await sql`update backup_removals set tries = tries + 1, next_at = now() + make_interval(mins => ${Math.min(1440, 2 ** Math.min(x.tries, 11))}) where id = ${x.id}`
      if (!(e instanceof StorageError) || !passing(e.fault)) continue
      round.down.add(storage)
      await sql`update backup_removals set next_at = now() + interval '5 minutes' where destination_id = ${x.destination_id} and next_at <= now()`
    }
  }
  return done
}
