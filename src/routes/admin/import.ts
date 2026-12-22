import { Hono, type Context, type MiddlewareHandler } from 'hono'
import { isDemo, readOnlyMessage } from '../../demo/mode'
import { admin as requireAdmin } from '../../lib/auth'
import { seal } from '../../lib/crypto'
import { validTimezone } from '../../lib/cron'
import { sql } from '../../lib/db'
import { ApiError, bad, body, bool, conflict, forbidden, int, notFound, str } from '../../lib/http'
import { authenticationOptions, verifyAuthentication } from '../../lib/passkeys'
import { Calls, MAC_HEADER, readTakeover, takeoverAnswerMac, takeoverFits } from '../../lib/node-sign'
import { clientIp, limit } from '../../lib/ratelimit'
import { panelUrl } from '../../lib/settings'
import { destination } from '../../lib/storage'
import { oldKeys } from '../../lib/ptero/crypt'
import { DUMP_MAX, move, reach, start, takeDump } from '../../lib/ptero/flow'
import { byCommand, byToken, machines, makeTakeover, pair, putBack, reached, refuseReadable, report, sendServer, stillOnWings, takeoverPlan, type Takeover } from '../../lib/ptero/machines'
import { planFor } from '../../lib/ptero/run'
import { choiceOf, forget, importById, j, LEASE, needOpen, openImport, pastImports, type ImportRow } from '../../lib/ptero/store'
import type { Choice, ImportView, SourceKind } from '../../lib/ptero/types'
import { undoBlocker } from '../../lib/ptero/undo'
import { browser, checkPassword } from '../account'
import { readBody, readable } from '../daemon-common'
import { audit, idParam, iso, isObj, optId } from './common'

export const importer = new Hono()

const MINUTES = 15

const here: MiddlewareHandler = async (c, next) => {
  if (requireAdmin(c).plugin) throw forbidden('Plugins can not see or run imports.')
  if (c.req.method !== 'GET' && isDemo()) throw new ApiError(403, 'demo_read_only', readOnlyMessage)
  await next()
}

importer.use('/admin/import', here)
importer.use('/admin/import/*', here)

const challenge = (sessionId: string) => `import:${sessionId}`

async function unlocked(c: Context) {
  const { user, sessionId } = browser(c)
  if (!user.admin) throw forbidden('Only full admins can do that.')
  const [ok] = await sql`select 1 as ok from ptero_unlocks where session_id = ${sessionId} and until > now()`
  if (!ok) throw new ApiError(403, 'confirm_needed', 'Confirm that it is you first.')
  return user
}

async function view(r: ImportRow): Promise<ImportView> {
  return {
    id: r.id,
    state: r.state,
    failedAt: r.failed_at,
    kind: r.kind,
    label: r.label,
    canReread: r.kind !== 'dump' && !!r.source_enc,
    hasKey: !!r.key_enc,
    choice: choiceOf(r.choice),
    preview: r.preview,
    progress: r.progress,
    report: r.report,
    error: r.error,
    readAt: iso(r.read_at),
    importedAt: iso(r.imported_at),
    finishedAt: iso(r.finished_at),
    machines: r.finished_at || !r.imported_at ? [] : await machines(r),
  }
}

async function overview(c: Context) {
  const user = requireAdmin(c)
  const session = c.get('auth')?.sessionId ?? ''
  const [open, past, [u], [lock], storages, nodes] = await Promise.all([
    openImport(),
    pastImports(),
    sql`select password_hash is not null as password, exists (select 1 from passkeys where user_id = users.id) as passkey from users where id = ${user.id}`,
    sql`select until from ptero_unlocks where session_id = ${session} and until > now()`,
    sql`select id::text, name from backup_destinations where kind <> 'local' order by name`,
    sql`select id::text, name from nodes where token_enc is not null and api_url is not null order by name`,
  ])
  return {
    open: open && (await view(open)),
    past: await Promise.all(past.map(view)),
    confirm: { password: !!u?.password, passkey: !!u?.passkey, until: iso(lock?.until) },
    undoBlocked: open?.imported_at ? await undoBlocker(open.id) : null,
    storages: storages.map((s: any) => ({ id: s.id, name: s.name })),
    targets: nodes.map((n: any) => ({ id: n.id, name: n.name })),
  }
}

importer.get('/admin/import', async (c) => c.json(await overview(c)))

importer.post('/admin/import/confirm', async (c) => {
  const { user, sessionId } = browser(c)
  const keys = await sql`select credential_id, transports from passkeys where user_id = ${user.id}`
  if (!keys.length) throw bad('There is no passkey on your account.')
  return c.json(await authenticationOptions(challenge(sessionId), keys))
})

importer.post('/admin/import/unlock', async (c) => {
  const { user, sessionId } = browser(c)
  if (!user.admin) throw forbidden('Only full admins can do that.')
  const b = await body(c)
  limit(`import:confirm:${user.id}`, 10, 15 * 60_000)
  if (b.passkey !== undefined) {
    const { userId } = await verifyAuthentication(challenge(sessionId), b.passkey)
    if (userId !== user.id) throw bad('That passkey belongs to another account.', 'passkey')
  } else await checkPassword(user.id, b.password)
  await sql`insert into ptero_unlocks (session_id, until) values (${sessionId}, now() + make_interval(mins => ${MINUTES})) on conflict (session_id) do update set until = excluded.until`
  await audit(c, 'import.unlock', '', null, { minutes: MINUTES })
  return c.json(await overview(c))
})

const acceptOf = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => x === 'private' || x === 'plain') : [])

function keyText(v: unknown) {
  if (v === undefined || v === null || v === '') return null
  const text = str(v, 'appKey', { max: 1000 })
  if (!oldKeys(text)) throw bad('That is not an APP_KEY. It looks like base64: followed by 44 characters.', 'appKey')
  return text
}

async function take(kind: SourceKind, label: string, actor: string, source: Uint8Array | null, key: Uint8Array | null) {
  const open = await openImport()
  if (open && !['ready', 'imported', 'failed'].includes(open.state)) throw conflict('An import is busy. Wait for it to finish first.')
  if (open) {
    const [r] = await sql`update ptero_imports set state = 'reading', failed_at = null, error = null, progress = null, kind = ${kind}, label = ${label}, source_enc = ${source}, key_enc = coalesce(${key}::bytea, key_enc), actor_id = ${actor}, lease_until = now() + make_interval(secs => ${LEASE}), changed_at = now()
      where id = ${open.id}::uuid and state = ${open.state} returning id::text`
    if (!r) throw conflict('Something else started on this import. Look at the page again.')
    return r.id as string
  }
  try {
    const [r] = await sql`insert into ptero_imports (kind, label, source_enc, key_enc, actor_id, lease_until) values (${kind}, ${label}, ${source}, ${key}, ${actor}, now() + make_interval(secs => ${LEASE})) returning id::text`
    return r.id as string
  } catch (e) {
    if (e instanceof Bun.SQL.PostgresError && (await openImport())) throw conflict('Another import was just started.')
    throw e
  }
}

importer.post('/admin/import/source', async (c) => {
  const user = await unlocked(c)
  const b = await body(c)
  limit(`import:source:${user.id}`, 20, 10 * 60_000)
  const accept = acceptOf(b.accept)
  const key = keyText(b.appKey)
  let source: Record<string, unknown>
  let label: string
  if (b.kind === 'mysql') {
    const host = str(b.host, 'host', { max: 253 }).replace(/^\[|\]$/g, '')
    if (!/^[a-zA-Z0-9.:_-]+$/.test(host)) throw bad('Enter only the host name or IP address.', 'host')
    const tls = b.tls === undefined ? true : bool(b.tls, 'tls')
    await reach(host, accept, 'host')
    if (!tls && !accept.includes('plain')) throw new ApiError(409, 'not_encrypted', 'Without encryption, passwords travel in the open. Only go on inside your own network.', 'tls')
    source = { host, port: b.port === undefined || b.port === '' ? 3306 : int(b.port, 'port', { min: 1, max: 65535 }), database: str(b.database, 'database', { max: 64 }), username: str(b.username, 'username', { max: 80 }), password: typeof b.password === 'string' ? b.password.slice(0, 1000) : '', tls, accept }
    label = `${source.database} on ${host}`
  } else if (b.kind === 'api') {
    const given = str(b.url, 'url', { max: 255 })
    let u: URL
    try {
      u = new URL(given)
    } catch {
      throw bad('Enter the full address of the old panel, like https://panel.example.com.', 'url')
    }
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password) throw bad('Enter the full address of the old panel, like https://panel.example.com.', 'url')
    await reach(u.hostname, accept, 'url')
    if (u.protocol === 'http:' && !accept.includes('plain')) throw new ApiError(409, 'not_encrypted', 'With http, the key travels in the open. Use https, or only go on inside your own network.', 'url')
    source = { url: `${u.origin}${u.pathname.replace(/\/+$/, '')}`, key: str(b.key, 'key', { max: 500 }), accept }
    label = u.host
  } else throw bad('kind must be mysql or api.', 'kind')
  const id = await take(b.kind as SourceKind, label, user.id, await seal(JSON.stringify(source)), key ? await seal(key) : null)
  await audit(c, 'import.connect', label, null, { kind: b.kind, private: accept.includes('private'), withKey: !!key })
  start(id)
  return c.json(await overview(c), 202)
})

importer.post('/admin/import/dump', async (c) => {
  const user = await unlocked(c)
  limit(`import:source:${user.id}`, 20, 10 * 60_000)
  const size = Number(c.req.header('content-length') ?? 0)
  if (size > DUMP_MAX) throw bad('The file is over 4 GB. Compress it with gzip, or leave out the activity_logs table.')
  const stream = c.req.raw.body
  if (!stream) throw bad('Choose a .sql or .sql.gz file.')
  const label = (c.req.query('name') ?? 'dump.sql').replace(/[^\w. -]+/g, '_').slice(0, 120)
  const id = await take('dump', label, user.id, null, null)
  await audit(c, 'import.upload', label, null, { bytes: size || null })
  await takeDump(id, stream as ReadableStream<Uint8Array>)
  return c.json(await overview(c))
})

importer.post('/admin/import/key', async (c) => {
  await unlocked(c)
  const key = keyText((await body(c)).appKey)
  if (!key) throw bad('Paste the APP_KEY.', 'appKey')
  const r = await needOpen(['ready', 'imported', 'failed'])
  const sealed = await seal(key)
  await sql`update ptero_imports set key_enc = ${sealed}, changed_at = now() where id = ${r.id}::uuid`
  await audit(c, 'import.key', r.label, null, { set: true })
  await preview(r.id)
  return c.json(await overview(c))
})

async function preview(id: string) {
  const r = await importById(id)
  if (!r?.read_at) return
  const { plan } = await planFor(r)
  await sql`update ptero_imports set preview = ${j(plan.preview)}::text::jsonb, changed_at = now() where id = ${id}::uuid`
}

importer.post('/admin/import/refresh', async (c) => {
  const user = await unlocked(c)
  const r = await needOpen(['ready', 'imported', 'failed'])
  if (r.kind === 'dump') throw conflict('Upload a new dump to sync again.')
  if (!r.source_enc) throw conflict('Enter the details of the old panel again.')
  await move(['ready', 'imported', 'failed'], 'reading', user.id)
  await audit(c, 'import.refresh', r.label, null, null)
  return c.json(await overview(c), 202)
})

async function choiceFrom(b: Record<string, unknown>, was: Choice): Promise<Choice> {
  const flag = (k: 'servers' | 'admins' | 'schedules' | 'databases' | 'mounts' | 'backups' | 'activity') => (b[k] === undefined ? was[k] : bool(b[k], k))
  const pick = <T extends string>(k: string, list: readonly T[], old: T) => {
    if (b[k] === undefined) return old
    if (!list.includes(b[k] as T)) throw bad(`${k} must be one of ${list.join(', ')}.`, k)
    return b[k] as T
  }
  let nodes = was.nodes
  if (b.nodes === null) nodes = null
  else if (b.nodes !== undefined) {
    if (!Array.isArray(b.nodes) || b.nodes.length > 10_000 || !b.nodes.every((n): n is string => typeof n === 'string' && /^\d{1,18}$/.test(n))) throw bad('nodes must be a list of node ids.', 'nodes')
    nodes = [...new Set(b.nodes)]
  }
  const storage = b.backupStorage === undefined ? was.backupStorage : optId(b.backupStorage, 'backupStorage')
  if (storage && !(await destination(storage))?.bucket) throw bad('That storage has no bucket, or its key is missing.', 'backupStorage')
  const timezone = b.timezone === undefined ? was.timezone : str(b.timezone, 'timezone', { max: 64 })
  if (!validTimezone(timezone)) throw bad('Pick a time zone like Europe/Berlin or UTC.', 'timezone')
  return { nodes, servers: flag('servers'), users: pick('users', ['all', 'needed'] as const, was.users), admins: flag('admins'), templates: pick('templates', ['all', 'used'] as const, was.templates), schedules: flag('schedules'), databases: flag('databases'), mounts: flag('mounts'), backups: flag('backups'), backupStorage: storage, activity: flag('activity'), timezone }
}

importer.put('/admin/import/choice', async (c) => {
  await unlocked(c)
  const b = await body(c)
  const r = await needOpen(['ready', 'imported'])
  const next = await choiceFrom(b, choiceOf(r.choice))
  await sql`update ptero_imports set choice = ${j(next)}::text::jsonb, changed_at = now() where id = ${r.id}::uuid`
  await audit(c, 'import.choice', r.label, choiceOf(r.choice), next)
  await preview(r.id)
  return c.json(await overview(c))
})

importer.post('/admin/import/run', async (c) => {
  const user = await unlocked(c)
  const r = await needOpen(['ready', 'imported', 'failed'])
  if (!r.read_at) throw conflict('Read the old panel first.')
  if (r.preview?.blocked) throw conflict('Something has to be fixed before the import can start. The list says what.')
  await move(['ready', 'imported', 'failed'], 'importing', user.id)
  await audit(c, 'import.run', r.label, null, { choice: choiceOf(r.choice), again: r.runs > 0 })
  return c.json(await overview(c), 202)
})

importer.post('/admin/import/undo', async (c) => {
  const user = await unlocked(c)
  const r = await needOpen(['imported', 'failed', 'ready'])
  const why = await undoBlocker(r.id)
  if (why) throw conflict(why)
  const [busy] = await sql`select 1 from ptero_moves where import_id = ${r.id}::uuid and state = 'sending' limit 1`
  if (busy) throw conflict('A server is moving right now. Wait for it to finish.')
  await move(['imported', 'failed', 'ready'], 'undoing', user.id)
  await audit(c, 'import.undo', r.label, null, null)
  return c.json(await overview(c), 202)
})

importer.post('/admin/import/finish', async (c) => {
  await unlocked(c)
  const r = await needOpen(['imported'])
  const force = c.req.query('force') === '1'
  const left = await stillOnWings(r.id)
  if (left && !force) throw new ApiError(409, 'still_on_wings', `${left} server${left === 1 ? ' still runs' : 's still run'} on Wings. If you finish now, the next sync starts from the beginning.`)
  const [busy] = await sql`select 1 from ptero_takeovers where import_id = ${r.id}::uuid and state in ('paired', 'moving', 'rolling_back') limit 1`
  const [sending] = await sql`select 1 from ptero_moves where import_id = ${r.id}::uuid and state = 'sending' limit 1`
  if (busy || sending) throw conflict('A machine or server is moving right now. Wait for it to finish.')
  await sql.begin(async (tx) => {
    await forget(r.id, tx as unknown as typeof sql)
    await tx`update ptero_imports set state = 'finished', finished_at = now(), changed_at = now() where id = ${r.id}::uuid`
    await audit(c, 'import.finish', r.label, null, { stillOnWings: left }, tx)
  })
  return c.json(await overview(c))
})

importer.delete('/admin/import', async (c) => {
  await unlocked(c)
  const r = await needOpen(['reading', 'ready', 'failed'])
  const [made] = await sql`select 1 from ptero_links where import_id = ${r.id}::uuid and created limit 1`
  if (made) throw conflict('This import made things in Imperium already. Undo it instead.')
  await sql.begin(async (tx) => {
    await tx`delete from ptero_imports where id = ${r.id}::uuid`
    await audit(c, 'import.discard', r.label, null, null, tx)
  })
  return c.json(await overview(c))
})

importer.post('/admin/import/machines/:node/takeover', async (c) => {
  const user = await unlocked(c)
  const t = await makeTakeover(idParam(c, 'node', 'Machine'), user.id)
  await audit(c, 'import.takeover_command', t.name, null, null)
  const panel = await panelUrl(new URL(c.req.url).origin)
  const get = 'curl -fsSL https://raw.githubusercontent.com/imperiumhq/daemon/main/scripts/wings.sh | sudo bash -s --'
  const who = `--panel=${panel} --token=${t.token}`
  return c.json({ name: t.name, check: `${get} check ${who}`, takeover: `${get} takeover ${who}`, rollback: 'sudo imperiumd wings rollback' }, 201)
})

importer.post('/admin/import/servers/:id/move', async (c) => {
  const user = await unlocked(c)
  const b = await body(c)
  const target = optId(b.node, 'node')
  if (!target) throw bad('Pick a node to move the server to.', 'node')
  const done = await sendServer(c.req.param('id'), target, user.id, acceptOf(b.accept))
  await audit(c, 'import.server_move', done.name, null, { node: done.node })
  return c.json(await overview(c), 202)
})

importer.post('/admin/import/servers/:id/back', async (c) => {
  await unlocked(c)
  if ((await body(c)).discard !== true) throw bad('Confirm that the copy on the new node may be deleted.', 'discard')
  const name = await putBack(c.req.param('id'))
  await audit(c, 'import.server_back', name, null, null)
  return c.json(await overview(c))
})

type CommandEnv = { Variables: { command: { takeover: Takeover; token: string } | undefined } }

const machine = new Hono<CommandEnv>()

const SAID_MAX = 4 * 1024 * 1024
const LATE = /\/takeover\/(reach|report)$/
const calls = new Calls(Date.now())

machine.use('/import/takeover/*', async (c, next) => {
  if (isDemo()) throw new ApiError(403, 'demo_read_only', readOnlyMessage)
  limit(`takeover:${clientIp(c) ?? 'unknown'}`, 600, 5 * 60_000)
  const header = c.req.header('authorization')
  const call = readTakeover(header ?? '')
  if (!call) {
    if (await readable(c)) await refuseReadable(header)
    return next()
  }
  const command = await byCommand(call.id, LATE.test(c.req.path))
  const path = c.req.path.slice(c.req.path.indexOf('/import/'))
  const unknown = () => new ApiError(401, 'takeover_token', 'That call was not made with this command.')
  if (!takeoverFits(command.token, call, c.req.method, path, await readBody(c, SAID_MAX))) throw unknown()
  const now = Date.now()
  const state = calls.take({ node: call.id, at: call.at, nonce: call.nonce }, now)
  if (state === 'replayed') throw unknown()
  if (state === 'clock') c.res = Response.json({ error: { code: 'clock', message: 'The clock of this machine is off.' }, now }, { status: 401 })
  else {
    c.set('command', command)
    await next()
  }
  c.header(MAC_HEADER, takeoverAnswerMac(command.token, call.nonce, c.res.status, new Uint8Array(await c.res.clone().arrayBuffer())))
})

const who = async (c: Context<CommandEnv>, late = false) => c.get('command')?.takeover ?? byToken(c.req.header('authorization'), { late })

async function said(c: Context<CommandEnv>) {
  if (!c.get('command')) await readBody(c, SAID_MAX)
  return body(c)
}

const openFor = async (nodeId: string) => {
  const [r] = await sql`select i.id from ptero_takeovers t join ptero_imports i on i.id = t.import_id where t.node_id = ${nodeId} and i.finished_at is null`
  if (!r) throw notFound('An open import')
}

machine.post('/import/takeover/plan', async (c) => {
  const t = await who(c)
  await openFor(t.node_id)
  const b = await said(c)
  return c.json(await takeoverPlan(t, b.wingsUuid, isObj(b.facts) ? b.facts : null))
})

machine.post('/import/takeover/pair', async (c) => {
  const t = await who(c)
  await openFor(t.node_id)
  return c.json(await pair(t, await said(c), c.get('command')?.token ?? null), 201)
})

machine.post('/import/takeover/reach', async (c) => c.json(await reached(await who(c, true))))

machine.post('/import/takeover/report', async (c) => {
  const t = await who(c, true)
  await report(t, await said(c))
  return c.json({ ok: true })
})

export const takeover = new Hono().route('/', machine)
