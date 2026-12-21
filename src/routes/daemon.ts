import { timingSafeEqual } from 'node:crypto'
import { Hono, type MiddlewareHandler } from 'hono'
import { allPermissions } from '../../contract/permissions'
import { hash, open, seal, token } from '../lib/crypto'
import { sql, type Sql } from '../lib/db'
import { ApiError, bad, body, forbidden, notFound, str } from '../lib/http'
import { limit } from '../lib/ratelimit'
import { pushSpec, specs } from '../lib/spec'
import { daemonFor } from '../daemon/client'
import { clientIp, httpUrl, panelUrl } from '../lib/settings'
import { emit } from '../plugins/events'
import { settleWork } from '../lib/work'

type LinkedNode = { id: string; uuid: string; name: string }
type Env = { Variables: { node: LinkedNode } }

const link = new Hono<Env>()

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const unauthorised = () => new ApiError(401, 'unauthenticated', 'This node is not linked to the panel. Enrol it again.')

function same(a: string, b: string) {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  if (x.length !== y.length) {
    timingSafeEqual(x, x)
    return false
  }
  return timingSafeEqual(x, y)
}

const linked: MiddlewareHandler<Env> = async (c, next) => {
  const header = c.req.header('authorization') ?? ''
  if (!header.startsWith('Bearer ')) throw unauthorised()
  const given = header.slice(7).trim()
  const dot = given.indexOf('.')
  const uuid = given.slice(0, dot)
  const secret = given.slice(dot + 1)
  if (dot < 1 || !UUID.test(uuid) || !secret) throw unauthorised()
  const [n] = await sql`select id::text, uuid::text, name, token_enc from nodes where uuid = ${uuid}::uuid`
  if (!n?.token_enc) throw unauthorised()
  let real: string
  try {
    real = await open(new Uint8Array(n.token_enc))
  } catch {
    throw unauthorised()
  }
  if (!same(secret, real)) throw unauthorised()
  await sql`update nodes set last_seen_at = now() where id = ${n.id}`
  c.set('node', { id: n.id, uuid: n.uuid, name: n.name })
  await next()
}

link.use('/daemon/*', async (c, next) => {
  if (c.req.path === '/api/daemon/enrol' || c.req.path === '/daemon/enrol') return next()
  return linked(c, next)
})

const pick = (o: Record<string, any>, ...keys: string[]) => {
  for (const k of keys) if (o[k] !== undefined) return o[k]
  return undefined
}
const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const whole = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null)

link.post('/daemon/enrol', async (c) => {
  const b = await body(c)
  const given = str(b.token, 'token', { max: 512 })
  const apiUrl = str(b.apiUrl ?? b.api_url, 'apiUrl', { max: 255 }).replace(/\/+$/, '')
  if (!httpUrl(apiUrl)) throw bad('apiUrl must be a full http or https address.', 'apiUrl')
  const version = typeof b.version === 'string' ? b.version.slice(0, 64) : null
  const memory = whole(pick(b, 'memoryMiB', 'memory_mib'))
  const disk = whole(pick(b, 'diskMiB', 'disk_mib'))
  const threads = whole(pick(b, 'cpuThreads', 'cpu_threads'))
  const facts = isObj(b.facts) ? b.facts : {}
  const host = new URL(apiUrl).hostname
  const secret = token()
  const sealed = await seal(secret)
  const result = await sql.begin(async (tx) => {
    const [t] = await tx`update node_enrol_tokens set used_at = now() where token_hash = ${hash(given)} and used_at is null and expires_at > now() returning node_id::text, created_by::text`
    if (!t) throw new ApiError(401, 'enrol_token_invalid', 'That enrol token is wrong, used or expired. Make a new one in the panel.')
    let node: { id: string; uuid: string; name: string }
    if (t.node_id) {
      const [n] = await tx`update nodes set api_url = ${apiUrl}, token_enc = ${sealed}, daemon_version = coalesce(${version}, daemon_version), cpu_threads = coalesce(${threads}::int, cpu_threads), facts = facts || ${facts}, last_seen_at = now() where id = ${t.node_id} returning id::text, uuid::text, name`
      if (!n) throw new ApiError(401, 'enrol_token_invalid', 'The node this token was made for is gone. Make a new token.')
      node = n
    } else {
      const base = (typeof b.name === 'string' && b.name.trim() ? b.name.trim() : host).slice(0, 56)
      const taken = await tx`select name from nodes where name = ${base} or name like ${base.replace(/[\\%_]/g, (m) => `\\${m}`) + ' (%)'}`
      let name = base
      for (let i = 2; taken.some((r: { name: string }) => r.name === name); i++) name = `${base} (${i})`
      const [n] = await tx`insert into nodes (name, fqdn, memory_mib, disk_mib, cpu_threads, daemon_version, api_url, token_enc, facts, last_seen_at)
        values (${name}, ${host}, ${memory ?? 0}, ${disk ?? 0}, ${threads}, ${version}, ${apiUrl}, ${sealed}, ${facts}, now()) returning id::text, uuid::text, name`
      node = n
    }
    await tx`insert into audit_log (actor_id, action, target, before, after, ip) values (${t.created_by}, 'nodes.enrol', ${node.name}, null, ${{ apiUrl, version, node: node.id }}, ${clientIp(c.req.header('x-forwarded-for'))})`
    return node
  })
  return c.json({ nodeUuid: result.uuid, token: secret, panelUrl: await panelUrl(new URL(c.req.url).origin) }, 201)
})

link.get('/daemon/servers', async (c) => c.json(await specs(c.get('node').id)))

link.get('/daemon/servers/:uuid', async (c) => {
  const uuid = c.req.param('uuid')
  if (!UUID.test(uuid)) throw notFound('Server')
  const [s] = await specs(c.get('node').id, { uuid: uuid.toLowerCase() })
  if (!s) throw notFound('Server')
  return c.json(s)
})

async function mine(nodeId: string, uuid: string) {
  if (!UUID.test(uuid)) throw notFound('Server')
  const [s] = await sql`select id::text, uuid::text, short_id, name, owner_id::text, status, installed_at from servers where uuid = ${uuid}::uuid and node_id = ${nodeId}`
  if (!s) throw notFound('Server')
  return s
}

async function startAfterInstall(nodeId: string, serverId: string, uuid: string) {
  await (await daemonFor(nodeId)).call('POST', `/api/servers/${uuid}/power`, { action: 'start' })
  await sql`insert into activity (server_id, actor_kind, event, properties) values (${serverId}, 'system', 'server.power.start', ${{ after: 'install' }})`
}

link.post('/daemon/servers/:uuid/install', async (c) => {
  const s = await mine(c.get('node').id, c.req.param('uuid'))
  const b = await body(c)
  if (typeof b.ok !== 'boolean') throw bad('ok must be true or false.', 'ok')
  const error = typeof b.error === 'string' ? b.error.slice(0, 2000) : null
  await finishInstall(c.get('node').id, s, b.ok, error)
  return c.json({ ok: true })
})

export type InstallTarget = { id: string; uuid: string; name: string; owner_id: string; status: string | null; installed_at: Date | null; short_id?: string }

export async function finishInstall(nodeId: string, s: InstallTarget, ok: boolean, error: string | null) {
  const reinstall = !!s.installed_at
  const boot = await sql.begin(async (tx) => {
    const [flag] = await tx`update servers set start_on_install = false where id = ${s.id} and start_on_install returning id`
    const starting = !!flag && ok && !reinstall && s.status !== 'suspended'
    if (ok) await tx`update servers set status = case when status in ('installing', 'install_failed', 'reinstall_failed') then null else status end, installed_at = now(), updated_at = now() where id = ${s.id}`
    else await tx`update servers set status = case when status in ('installing', 'install_failed', 'reinstall_failed') or status is null then ${reinstall ? 'reinstall_failed' : 'install_failed'} else status end, updated_at = now() where id = ${s.id}`
    await settleWork(tx as unknown as Sql, s.id, 'installing', ok, error ?? 'The install script failed. Check the console for details.')
    await tx`insert into activity (server_id, actor_kind, event, properties) values (${s.id}, 'daemon', ${ok ? 'server.installed' : 'server.install_failed'}, ${error ? { error } : {}})`
    await tx`insert into notifications (user_id, server_id, kind, title, body) values (${s.owner_id}, ${s.id}, 'update',
      ${ok ? `${s.name} is ready` : `${s.name} could not ${reinstall ? 'reinstall' : 'install'}`},
      ${ok ? (reinstall ? 'The reinstall finished. You can start it now.' : starting ? 'The install finished. It is starting now.' : 'The install finished. You can start it now.') : `The install script failed${error ? `: ${error}` : '.'} Check the console for details.`})`
    return starting
  })
  const [ref] = s.short_id ? [{ short_id: s.short_id }] : await sql`select short_id from servers where id = ${s.id}`
  if (ref) emit('server.installed', { server: ref.short_id, uuid: s.uuid, name: s.name, ok, reinstall, error })
  if (boot) startAfterInstall(nodeId, s.id, s.uuid).catch(() => {})
}

link.post('/daemon/servers/:uuid/backups/:backup', async (c) => {
  const s = await mine(c.get('node').id, c.req.param('uuid'))
  const ref = c.req.param('backup')
  const b = await body(c)
  if (typeof b.ok !== 'boolean') throw bad('ok must be true or false.', 'ok')
  const bytes = whole(b.bytes)
  const checksum = typeof b.checksum === 'string' ? b.checksum.slice(0, 256) : null
  const error = b.ok ? null : typeof b.error === 'string' ? b.error.slice(0, 2000) : 'The backup failed.'
  const done = await sql.begin(async (tx) => {
    const [bk] = await tx`update backups set ok = ${b.ok}, bytes = ${bytes}, checksum = ${checksum}, error = ${error}, completed_at = now()
      where server_id = ${s.id} and completed_at is null and (uuid::text = ${ref.toLowerCase()} or daemon_id = ${ref} or (${/^\d{1,18}$/.test(ref)} and id::text = ${ref}))
      returning id::text, name`
    if (!bk) return null
    await tx`insert into activity (server_id, actor_kind, event, subject, properties) values (${s.id}, 'daemon', ${b.ok ? 'backup.completed' : 'backup.failed'}, ${bk.name}, ${b.ok ? { bytes } : { error }})`
    if (!b.ok) await tx`insert into notifications (user_id, server_id, kind, title, body) values (${s.owner_id}, ${s.id}, 'backup', ${`Backup of ${s.name} failed`}, ${`${bk.name}: ${error}`})`
    return bk
  })
  if (!done) throw notFound('Backup')
  emit('backup.finished', { server: s.short_id, uuid: s.uuid, name: s.name, backup: done.id, backupName: done.name, ok: b.ok, bytes, error })
  return c.json({ ok: true })
})

link.post('/daemon/servers/:uuid/transfer', async (c) => {
  const node = c.get('node')
  const uuid = c.req.param('uuid')
  if (!UUID.test(uuid)) throw notFound('Server')
  const b = await body(c)
  if (typeof b.ok !== 'boolean') throw bad('ok must be true or false.', 'ok')
  const error = b.ok ? null : typeof b.error === 'string' && b.error.trim() ? b.error.trim().slice(0, 2000) : 'The transfer failed.'
  const done = await finishTransfer(node.id, uuid.toLowerCase(), b.ok, error)
  if (!done) throw notFound('Transfer')
  return c.json({ ok: true, ...('synced' in done ? { synced: done.synced } : {}) })
})

export async function finishTransfer(toNode: string, uuid: string, ok: boolean, error: string | null) {
  const done = await sql.begin(async (tx) => {
    const [t] = await tx`
      select t.id::text, t.from_node::text, t.allocation_id::text, t.started_by::text, s.id::text as server_id, s.name, s.owner_id::text, s.allocation_id::text as old_allocation, n.name as node_name
      from server_transfers t join servers s on s.id = t.server_id join nodes n on n.id = t.to_node
      where s.uuid = ${uuid}::uuid and t.to_node = ${toNode} and t.finished_at is null
      for update of t, s`
    if (!t) return null
    if (!ok) {
      await tx`update server_transfers set finished_at = now(), ok = false, error = ${error} where id = ${t.id}`
      await tx`update servers set status = case when status = 'transferring' then null else status end, updated_at = now() where id = ${t.server_id}`
      await tx`insert into activity (server_id, actor_kind, event, subject, properties) values (${t.server_id}, 'daemon', 'server.transfer_failed', ${t.node_name}, ${{ error }})`
      for (const who of new Set([t.owner_id, t.started_by].filter(Boolean))) {
        await tx`insert into notifications (user_id, server_id, kind, title, body) values (${who}, ${t.server_id}, 'node', ${`${t.name} could not move to ${t.node_name}`}, ${`It is still on its old node. ${error}`})`
      }
      await settleWork(tx as unknown as Sql, t.server_id, 'transferring', false, error)
      return { ok: false as const, serverId: t.server_id as string }
    }
    let target = t.allocation_id as string | null
    if (target) {
      const [free] = await tx`select id from allocations where id = ${target} and node_id = ${toNode} and server_id is null for update`
      if (!free) target = null
    }
    if (!target) {
      const [any] = await tx`select id::text from allocations where node_id = ${toNode} and server_id is null and not dedicated order by port, id limit 1 for update skip locked`
      target = any?.id ?? null
    }
    const extras = await tx`select e.variable, a.port from extra_ports e join allocations a on a.id = e.allocation_id where e.server_id = ${t.server_id}`
    await tx`delete from extra_ports where server_id = ${t.server_id}`
    await tx`update allocations set server_id = null, note = '' where server_id = ${t.server_id} and node_id = ${t.from_node}`
    if (target) await tx`update allocations set server_id = ${t.server_id} where id = ${target}`
    const [primary] = target ? await tx`select host(ip) as ip from allocations where id = ${target}` : []
    const dropped: string[] = []
    for (const e of extras) {
      const [same] = await tx`select id::text from allocations where node_id = ${toNode} and server_id is null and port = ${e.port}
        order by (host(ip) = ${primary?.ip ?? null}) desc nulls last, id limit 1 for update skip locked`
      if (!same) {
        dropped.push(e.variable)
        continue
      }
      await tx`update allocations set server_id = ${t.server_id} where id = ${same.id}`
      await tx`insert into extra_ports (server_id, variable, allocation_id) values (${t.server_id}, ${e.variable}, ${same.id})`
    }
    await tx`update servers set node_id = ${toNode}, allocation_id = ${target}, status = case when status = 'transferring' then null else status end, updated_at = now() where id = ${t.server_id}`
    await tx`update server_transfers set finished_at = now(), ok = true, error = null where id = ${t.id}`
    await tx`insert into activity (server_id, actor_kind, event, subject, properties) values (${t.server_id}, 'daemon', 'server.transferred', ${t.node_name}, ${dropped.length ? { droppedPorts: dropped } : {}})`
    await tx`insert into notifications (user_id, server_id, kind, title, body) values (${t.owner_id}, ${t.server_id}, 'node', ${`${t.name} moved to ${t.node_name}`},
      ${target ? `The move finished. You can start it again now.${dropped.length ? ` These extra ports were not free on the new node and were removed: ${dropped.join(', ')}.` : ''}` : 'The move finished, but the new node had no free port for it. Ask an admin to give it one.'})`
    await settleWork(tx as unknown as Sql, t.server_id, 'transferring', true, null)
    return { ok: true as const, serverId: t.server_id as string }
  })
  if (!done?.ok) return done
  let synced = true
  try {
    await pushSpec(done.serverId)
  } catch (e) {
    if (!(e instanceof ApiError)) throw e
    synced = false
  }
  return { ...done, synced }
}

async function serversOn(nodeId: string, uuids: string[]) {
  const valid = [...new Set(uuids.filter((u) => UUID.test(u)).map((u) => u.toLowerCase()))]
  if (!valid.length) return new Map<string, { id: string; owner_id: string; name: string; short_id: string }>()
  const rows = await sql`select id::text, uuid::text, owner_id::text, name, short_id from servers where node_id = ${nodeId} and uuid::text = any(${valid})`
  return new Map<string, { id: string; owner_id: string; name: string; short_id: string }>(rows.map((r: any) => [r.uuid, r]))
}

const batch = (b: Record<string, unknown>, key: string, max: number) => {
  const v = Array.isArray(b) ? b : b[key]
  if (!Array.isArray(v)) throw bad(`${key} must be a list.`, key)
  if (v.length > max) throw bad(`Send at most ${max} ${key} at a time.`, key)
  return v.filter(isObj)
}

const when = (v: unknown) => {
  const t = typeof v === 'number' ? new Date(v < 1e12 ? v * 1000 : v) : typeof v === 'string' ? new Date(v) : new Date()
  return Number.isNaN(t.getTime()) ? new Date() : t
}

link.post('/daemon/activity', async (c) => {
  const node = c.get('node')
  const events = batch(await body(c), 'events', 500)
  const known = await serversOn(node.id, events.map((e) => String(pick(e, 'server', 'serverUuid', 'server_uuid') ?? '')))
  const users = [...new Set(events.map((e) => pick(e, 'user', 'userUuid', 'user_uuid')).filter((u): u is string => typeof u === 'string' && UUID.test(u)))]
  const ids = users.length ? new Map<string, string>((await sql`select uuid::text, id::text from users where uuid = any(${users.map((u) => u.toLowerCase())}::uuid[])`).map((r: any) => [r.uuid, r.id])) : new Map<string, string>()
  let stored = 0
  const rejected: string[] = []
  await sql.begin(async (tx) => {
    for (const e of events) {
      const uuid = String(pick(e, 'server', 'serverUuid', 'server_uuid') ?? '').toLowerCase()
      const s = known.get(uuid)
      const event = typeof e.event === 'string' ? e.event.slice(0, 100) : ''
      if (!s || !/^[a-z0-9_.:-]+$/i.test(event)) {
        rejected.push(uuid)
        continue
      }
      const user = pick(e, 'user', 'userUuid', 'user_uuid')
      const actor = typeof user === 'string' ? (ids.get(user.toLowerCase()) ?? null) : null
      const ip = typeof e.ip === 'string' ? clientIp(e.ip) : null
      await tx`insert into activity (server_id, actor_id, actor_kind, event, subject, properties, ip, created_at)
        values (${s.id}, ${actor}, 'daemon', ${event}, ${typeof e.subject === 'string' ? e.subject.slice(0, 500) : ''}, ${isObj(e.properties) ? e.properties : {}}, ${ip}, ${when(pick(e, 'at', 'timestamp'))})`
      stored++
    }
  })
  return c.json({ stored, rejected: [...new Set(rejected)] })
})

link.post('/daemon/usage', async (c) => {
  const node = c.get('node')
  const samples = batch(await body(c), 'samples', 5000)
  const known = await serversOn(node.id, samples.map((s) => String(pick(s, 'server', 'serverUuid', 'server_uuid') ?? '')))
  let stored = 0
  const rejected = new Set<string>()
  const rows = new Map<string, { server_id: string; at: string; cpu_pct: number | null; cpu_peak: number | null; mem_mib: number | null; disk_mib: number | null; rx_bytes: number | null; tx_bytes: number | null; players: number | null }>()
  for (const x of samples) {
    const uuid = String(pick(x, 'server', 'serverUuid', 'server_uuid') ?? '').toLowerCase()
    const s = known.get(uuid)
    if (!s) {
      rejected.add(uuid)
      continue
    }
    const at = when(pick(x, 'at', 't', 'timestamp'))
    at.setUTCSeconds(0, 0)
    const key = `${s.id}:${at.getTime()}`
    const peaks = [rows.get(key)?.cpu_peak ?? null, num(pick(x, 'cpuPeak', 'cpu_peak'))].filter((v) => v !== null)
    rows.set(key, {
      server_id: s.id,
      at: at.toISOString(),
      cpu_pct: num(pick(x, 'cpuPct', 'cpu_pct', 'cpu')),
      cpu_peak: peaks.length ? Math.max(...peaks) : null,
      mem_mib: whole(pick(x, 'memMiB', 'mem_mib', 'mem')),
      disk_mib: whole(pick(x, 'diskMiB', 'disk_mib', 'disk')),
      rx_bytes: whole(pick(x, 'rxBytes', 'rx_bytes', 'rx')),
      tx_bytes: whole(pick(x, 'txBytes', 'tx_bytes', 'tx')),
      players: whole(x.players),
    })
    stored++
  }
  if (rows.size)
    await sql`insert into usage_samples (server_id, at, cpu_pct, cpu_peak, mem_mib, disk_mib, rx_bytes, tx_bytes, players)
      select server_id, at, cpu_pct, cpu_peak, mem_mib, disk_mib, rx_bytes, tx_bytes, players
      from jsonb_to_recordset(${JSON.stringify([...rows.values()])}::text::jsonb) as x (server_id bigint, at timestamptz, cpu_pct real, cpu_peak real, mem_mib int, disk_mib int, rx_bytes bigint, tx_bytes bigint, players int)
      on conflict (server_id, at) do update set cpu_pct = excluded.cpu_pct, cpu_peak = greatest(usage_samples.cpu_peak, excluded.cpu_peak), mem_mib = excluded.mem_mib,
        disk_mib = excluded.disk_mib, rx_bytes = excluded.rx_bytes, tx_bytes = excluded.tx_bytes, players = excluded.players`
  if (!stored && rejected.size) throw forbidden('None of those servers are on this node.')
  return c.json({ stored, rejected: [...rejected] })
})

link.post('/daemon/crashes', async (c) => {
  const node = c.get('node')
  const b = await body(c)
  const list = Array.isArray(b) || Array.isArray(b.crashes) ? batch(b, 'crashes', 100) : [b]
  const known = await serversOn(node.id, list.map((x) => String(pick(x, 'server', 'serverUuid', 'server_uuid') ?? '')))
  const ids: string[] = []
  const rejected: string[] = []
  const crashed: { server: string; uuid: string; name: string; report: string; file: string; reason: string | null; exitCode: number | null; oomKilled: boolean }[] = []
  await sql.begin(async (tx) => {
    for (const x of list) {
      const uuid = String(pick(x, 'server', 'serverUuid', 'server_uuid') ?? '').toLowerCase()
      const s = known.get(uuid)
      if (!s) {
        rejected.push(uuid)
        continue
      }
      const file = typeof x.file === 'string' && x.file ? x.file.slice(0, 500) : 'crash'
      const exception = typeof x.exception === 'string' ? x.exception.slice(0, 4000) : ''
      const diagnoses = Array.isArray(x.diagnoses) ? x.diagnoses.slice(0, 50) : []
      const log = typeof x.log === 'string' ? x.log.slice(-65536) : ''
      const reason = typeof x.reason === 'string' ? x.reason.slice(0, 500) : ''
      const exit = whole(pick(x, 'exitCode', 'exit_code'))
      const oom = pick(x, 'oomKilled', 'oom_killed') === true
      const [r] = await tx`insert into crash_reports (server_id, file, exception, diagnoses, log, reason, exit_code, oom_killed, created_at)
        values (${s.id}, ${file}, ${exception}, ${diagnoses}, ${log}, ${reason}, ${exit}, ${oom}, ${when(pick(x, 'at', 'timestamp'))})
        on conflict (server_id, file) do update set exception = excluded.exception, diagnoses = excluded.diagnoses, log = excluded.log, reason = excluded.reason, exit_code = excluded.exit_code, oom_killed = excluded.oom_killed
        returning id::text, (xmax = 0) as fresh`
      ids.push(r.id)
      if (!r.fresh) continue
      crashed.push({ server: s.short_id, uuid, name: s.name, report: r.id, file, reason: reason || null, exitCode: exit, oomKilled: oom })
      const first = diagnoses.find(isObj) as Record<string, unknown> | undefined
      const hint = first && typeof first.title === 'string' ? first.title : reason || exception.split('\n')[0]
      await tx`insert into activity (server_id, actor_kind, event, subject, properties) values (${s.id}, 'daemon', 'server.crashed', ${file}, ${{ report: r.id }})`
      await tx`insert into notifications (user_id, server_id, kind, title, body) values (${s.owner_id}, ${s.id}, 'crash', ${`${s.name} crashed`}, ${hint ? hint.slice(0, 300) : 'Open the crash report to see what happened.'})`
    }
  })
  for (const e of crashed) emit('server.crashed', e)
  if (!ids.length && rejected.length) throw notFound('Server')
  return c.json({ stored: ids.length, ids, rejected }, 201)
})

let dummy: Promise<string> | undefined

const keyParts = (k: string) => k.trim().split(/\s+/).slice(0, 2).join(' ')

link.post('/daemon/sftp/auth', async (c) => {
  const node = c.get('node')
  const b = await body(c)
  const deny = () => new ApiError(403, 'sftp_denied', 'Wrong username, password or key.')
  const username = typeof b.username === 'string' ? b.username.trim() : ''
  const dot = username.lastIndexOf('.')
  if (dot < 1 || dot === username.length - 1) throw deny()
  limit(`sftp:${node.id}:${username.toLowerCase()}`, 20, 5 * 60_000)
  const name = username.slice(0, dot)
  const short = username.slice(dot + 1)
  const password = typeof b.password === 'string' ? b.password : null
  const publicKey = typeof (b.publicKey ?? b.public_key) === 'string' ? String(b.publicKey ?? b.public_key) : null
  if (!password && !publicKey) throw deny()
  const [r] = await sql`
    select u.id::text as user_id, u.uuid::text as user_uuid, u.password_hash, u.admin, u.suspended_at, s.id::text as server_id, s.uuid::text as server_uuid, s.status, s.owner_id::text, m.permissions
    from users u join servers s on s.short_id = ${short} and s.node_id = ${node.id}
    left join server_members m on m.server_id = s.id and m.user_id = u.id
    where u.username = ${name}`
  let ok = false
  if (r && !r.suspended_at) {
    if (password && r.password_hash) ok = await Bun.password.verify(password, r.password_hash).catch(() => false)
    else if (publicKey) {
      const keys = await sql`select id::text, public_key from ssh_keys where user_id = ${r.user_id}`
      const want = keyParts(publicKey)
      const hit = keys.find((k: { public_key: string }) => keyParts(k.public_key) === want)
      if (hit) {
        ok = true
        await sql`update ssh_keys set used_at = now() where id = ${hit.id}`
      }
    }
  } else if (password) await Bun.password.verify(password, await (dummy ??= Bun.password.hash(token()))).catch(() => false)
  if (!ok) throw deny()
  const owner = r.owner_id === r.user_id
  const perms: string[] = owner || r.admin ? allPermissions : (r.permissions ?? [])
  if (!owner && !r.admin && !perms.includes('files.sftp')) throw deny()
  if (r.status === 'suspended') throw new ApiError(403, 'suspended', 'This server is suspended.')
  await sql`insert into activity (server_id, actor_id, actor_kind, event, properties) values (${r.server_id}, ${r.user_id}, 'daemon', 'sftp.login', ${{ method: password ? 'password' : 'key' }})`
  return c.json({ server: r.server_uuid, user: r.user_uuid, permissions: perms })
})

export const daemon = new Hono().route('/', link)
