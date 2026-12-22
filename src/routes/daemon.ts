import { timingSafeEqual } from 'node:crypto'
import { Hono, type MiddlewareHandler, type Next } from 'hono'
import { hash, open, seal, token } from '../lib/crypto'
import { Calls, MAC_HEADER, TOKEN_PREFIX, answerMac, callFits, goodNonce, newNonce, nodeKey, pairedMac, pairingFits, readCall, readPairing, type Call } from '../lib/node-sign'
import { fingerprintOf, readCertificate } from '../daemon/place'
import { forgetSecure, promote } from '../daemon/secure'
import { sql, type Sql } from '../lib/db'
import { ApiError, bad, body, notFound, str } from '../lib/http'
import { deliverSchedules, resendSchedules } from '../lib/schedules'
import { onNode, toldBefore } from '../lib/moves'
import { byNode, report } from '../lib/ptero/machines'
import { dropTokens, unreserved } from '../lib/nodes'
import { sendSpec, specs } from '../lib/spec'
import { tellAdmins } from '../lib/tell'
import { daemonFor } from '../daemon/client'
import { clientIp, httpUrl, panelUrl } from '../lib/settings'
import { emit } from '../plugins/events'
import { settleWork } from '../lib/work'
import { UUID, bodyLimit, isObj, pick, readBody, readable, whole, type LinkContext, type LinkEnv } from './daemon-common'
import { reports } from './daemon-reports'
import { sftp } from './daemon-sftp'

const link = new Hono<LinkEnv>()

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

const opened = async (blob: Uint8Array | null) => {
  if (!blob) return null
  try {
    return await open(new Uint8Array(blob))
  } catch {
    return null
  }
}

const calls = new Calls(Date.now())

async function signed(c: LinkContext, next: Next, call: Call) {
  const [n] = await sql`select id::text, uuid::text, name, token_enc, token_next_enc from nodes where uuid = ${call.node}::uuid`
  if (!n?.token_enc) throw unauthorised()
  const sent = await readBody(c, bodyLimit(c.req.path))
  const path = c.req.path.slice(c.req.path.indexOf('/daemon/'))
  const [now, later] = [await opened(n.token_enc), await opened(n.token_next_enc)]
  const key = [now, later].find((k) => k && callFits(k, call, c.req.method, path, sent))
  if (!key) throw unauthorised()
  const at = Date.now()
  const state = calls.take(call, at)
  if (state === 'replayed') throw unauthorised()
  if (state === 'clock') c.res = Response.json({ error: { code: 'clock', message: 'The clock of this node is off.' }, now: at }, { status: 401 })
  else {
    if (key === later) await promote(n.id, new Uint8Array(n.token_next_enc))
    await sql`update nodes set last_seen_at = now() where id = ${n.id}`
    c.set('node', { id: n.id, uuid: n.uuid, name: n.name })
    await next()
  }
  c.header(MAC_HEADER, answerMac(key, call.nonce, c.res.status, new Uint8Array(await c.res.clone().arrayBuffer())))
}

const linked: MiddlewareHandler<LinkEnv> = async (c, next) => {
  const header = c.req.header('authorization') ?? ''
  const call = readCall(header)
  if (call) return signed(c, next, call)
  if (!header.startsWith('Bearer ')) throw unauthorised()
  const given = header.slice(7).trim()
  const dot = given.indexOf('.')
  const uuid = given.slice(0, dot)
  const secret = given.slice(dot + 1)
  if (dot < 1 || !UUID.test(uuid) || !secret) throw unauthorised()
  const [n] = await sql`select id::text, uuid::text, name, token_enc, tls_cert is not null and (key_changed_at is not null or key_fixed) as closed from nodes where uuid = ${uuid}::uuid`
  if (!n?.token_enc) throw unauthorised()
  const real = await opened(n.token_enc)
  if (!real || !same(secret, real)) throw unauthorised()
  if (n.closed && (await readable(c))) throw new ApiError(401, 'unauthenticated', 'This node signs its calls. An older daemon has to be updated or connected again.')
  await readBody(c, bodyLimit(c.req.path))
  await sql`update nodes set last_seen_at = now() where id = ${n.id}`
  c.set('node', { id: n.id, uuid: n.uuid, name: n.name })
  await next()
}

link.use('/daemon/*', async (c, next) => (/^(\/api)?\/daemon\/(enrol|pair)$/.test(c.req.path) ? next() : linked(c, next)))

const spent = () => new ApiError(401, 'enrol_token_invalid', 'That enrol token is wrong, used or expired. Make a new one in the panel.')

async function enrol(tokenHash: string, b: Record<string, any>, apiUrl: string, secret: string, cert: string | null, ip: string | null) {
  const version = typeof b.version === 'string' ? b.version.slice(0, 64) : null
  const memory = whole(pick(b, 'memoryMiB', 'memory_mib'))
  const disk = whole(pick(b, 'diskMiB', 'disk_mib'))
  const threads = whole(pick(b, 'cpuThreads', 'cpu_threads'))
  const facts = { ...(isObj(b.facts) ? b.facts : {}), reported: { memoryMiB: memory, diskMiB: disk, cpuThreads: threads } }
  const host = new URL(apiUrl).hostname
  const sealed = await seal(secret)
  return sql.begin(async (tx) => {
    const [t] = await tx`update node_enrol_tokens set used_at = now(), token_enc = null where token_hash = ${tokenHash} and used_at is null and expires_at > now() returning node_id::text, created_by::text`
    if (!t) throw spent()
    let node: { id: string; uuid: string; name: string }
    if (t.node_id) {
      const [before] = await tx`select token_enc is not null as linked from nodes where id = ${t.node_id} for update`
      const [n] = await tx`update nodes set api_url = ${apiUrl}, token_enc = ${sealed}, daemon_version = coalesce(${version}, daemon_version), cpu_threads = coalesce(${threads}::int, cpu_threads), facts = facts || ${facts}, last_seen_at = now() where id = ${t.node_id} returning id::text, uuid::text, name`
      if (!n) throw new ApiError(401, 'enrol_token_invalid', 'The node this token was made for is gone. Make a new token.')
      node = n
      await dropTokens(n.id, tx)
      if (before?.linked) await tellAdmins(`${n.name} was connected again`, `A machine at ${host} used a new add-node command, and the panel only talks to that machine now. If no admin did that, remove the node and look at the audit log.`, tx as unknown as Sql)
    } else {
      const base = (typeof b.name === 'string' && b.name.trim() ? b.name.trim() : host).slice(0, 56)
      const taken = await tx`select name from nodes where name = ${base} or name like ${base.replace(/[\\%_]/g, (m) => `\\${m}`) + ' (%)'}`
      let name = base
      for (let i = 2; taken.some((r: { name: string }) => r.name === name); i++) name = `${base} (${i})`
      const [n] = await tx`insert into nodes (name, fqdn, memory_mib, disk_mib, cpu_threads, daemon_version, api_url, token_enc, facts, last_seen_at)
        values (${name}, ${host}, ${memory ?? 0}, ${disk ?? 0}, ${threads}, ${version}, ${apiUrl}, ${sealed}, ${facts}, now()) returning id::text, uuid::text, name`
      node = n
    }
    await tx`update nodes set tls_cert = ${cert}, encrypted_at = case when ${cert !== null} then now() end, paired_at = now(), token_next_enc = null, key_changed_at = null, key_fixed = false, plain_allowed = false, tls_offered = null, tls_offered_at = null, tls_seen_at = case when ${cert !== null} then now() end where id = ${node.id}`
    await tx`insert into audit_log (actor_id, action, target, before, after, ip) values (${t.created_by}, 'nodes.enrol', ${node.name}, null, ${{ apiUrl, version, node: node.id, ...(cert ? { fingerprint: fingerprintOf(cert) } : {}) }}, ${ip})`
    return node
  })
}

link.post('/daemon/enrol', async (c) => {
  await readBody(c, bodyLimit(c.req.path))
  const b = await body(c)
  const given = str(b.token, 'token', { max: 512 })
  if (given.startsWith(TOKEN_PREFIX) && (await readable(c))) {
    await sql`update node_enrol_tokens set used_at = now(), token_enc = null where token_hash = ${hash(given)} and used_at is null`
    throw new ApiError(422, 'update_daemon', 'This version of the daemon would get its key readable, because the panel only has http. That command no longer works. Make a new one and install the current version, or give the panel https.')
  }
  const apiUrl = str(b.apiUrl ?? b.api_url, 'apiUrl', { max: 255 }).replace(/\/+$/, '')
  if (!httpUrl(apiUrl)) throw bad('apiUrl must be a full http or https address.', 'apiUrl')
  const secret = token()
  const node = await enrol(hash(given), b, apiUrl, secret, null, clientIp(c.req.header('x-forwarded-for')))
  forgetSecure(node.id)
  return c.json({ nodeUuid: node.uuid, token: secret, panelUrl: await panelUrl(new URL(c.req.url).origin) }, 201)
})

link.post('/daemon/pair', async (c) => {
  const asked = readPairing(c.req.header('authorization') ?? '')
  if (!asked) throw spent()
  const [t] = await sql`select token_enc from node_enrol_tokens where token_hash = ${asked.id} and used_at is null and expires_at > now()`
  const given = await opened(t?.token_enc ?? null)
  if (!given) throw spent()
  const sent = await readBody(c, bodyLimit(c.req.path))
  if (!pairingFits(given, sent, asked.mac)) throw spent()
  const b = await body(c)
  if (!goodNonce(b.nonce)) throw bad('nonce must be 64 hexadecimal characters.', 'nonce')
  const cert = readCertificate(b.certificate)
  if (!cert) throw bad('certificate must be a certificate.', 'certificate')
  const apiUrl = str(b.apiUrl, 'apiUrl', { max: 255 }).replace(/\/+$/, '')
  if (!httpUrl(apiUrl) || !apiUrl.startsWith('https://')) throw bad('apiUrl must be a full https address.', 'apiUrl')
  const nonce = newNonce()
  const node = await enrol(asked.id, b, apiUrl, nodeKey(given, b.nonce, nonce), cert, clientIp(c.req.header('x-forwarded-for')))
  forgetSecure(node.id)
  const said = JSON.stringify({ nodeUuid: node.uuid, nonce, panelUrl: await panelUrl(new URL(c.req.url).origin) })
  return c.body(said, 201, { 'content-type': 'application/json', [MAC_HEADER]: pairedMac(given, b.nonce, said) })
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

async function startAfterInstall(nodeId: string, serverId: string, uuid: string, next: { eula: boolean; start: boolean }) {
  const d = await daemonFor(nodeId)
  if (next.eula) await d.raw('POST', `/api/servers/${uuid}/files/write`, 'eula=true\n', { file: 'eula.txt' })
  if (!next.start) return
  await d.call('POST', `/api/servers/${uuid}/power`, { action: 'start' })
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
    const [now] = await tx`select status, suspended_from, installed_at from servers where id = ${s.id} for update`
    if (!now || toldBefore(now as Parameters<typeof toldBefore>[0], ok)) return null
    const [flag] = await tx`with was as (select id, start_on_install, accept_eula, status from servers where id = ${s.id} for update)
      update servers set start_on_install = false, accept_eula = case when ${ok} then false else servers.accept_eula end from was where servers.id = was.id returning was.start_on_install as start, was.accept_eula as eula, was.status`
    const starting = !!flag?.start && ok && !reinstall && flag.status !== 'suspended'
    const eula = !!flag?.eula && ok
    if (ok) await tx`update servers set status = case when status in ('installing', 'install_failed', 'reinstall_failed') then null else status end, suspended_from = null, installed_at = now(), updated_at = now() where id = ${s.id}`
    else await tx`update servers set status = case when status in ('installing', 'install_failed', 'reinstall_failed') or status is null then ${reinstall ? 'reinstall_failed' : 'install_failed'} else status end, suspended_from = case when status = 'suspended' then ${reinstall ? 'reinstall_failed' : 'install_failed'} end, updated_at = now() where id = ${s.id}`
    await settleWork(tx as unknown as Sql, s.id, 'installing', ok, error ?? 'The install script failed. Check the console for details.')
    await tx`insert into activity (server_id, actor_kind, event, properties) values (${s.id}, 'daemon', ${ok ? 'server.installed' : 'server.install_failed'}, ${error ? { error } : {}})`
    await tx`insert into notifications (user_id, server_id, kind, title, body) values (${s.owner_id}, ${s.id}, 'update',
      ${ok ? `${s.name} is ready` : `${s.name} could not ${reinstall ? 'reinstall' : 'install'}`},
      ${ok ? (reinstall ? 'The reinstall finished. You can start it now.' : starting ? 'The install finished. It is starting now.' : 'The install finished. You can start it now.') : `The install script failed${error ? `: ${error}` : '.'} Check the console for details.`})`
    return { start: starting, eula }
  })
  if (!boot) return
  const [ref] = s.short_id ? [{ short_id: s.short_id }] : await sql`select short_id from servers where id = ${s.id}`
  if (ref) emit('server.installed', { server: ref.short_id, uuid: s.uuid, name: s.name, ok, reinstall, error })
  if (boot.start || boot.eula) startAfterInstall(nodeId, s.id, s.uuid, boot).catch(() => {})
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
  const done = (await finishTransfer(node.id, uuid.toLowerCase(), b.ok, error)) ?? (error === null ? null : await leftBehind(node.id, uuid.toLowerCase(), error))
  if (!done) throw notFound('Transfer')
  return c.json({ ok: true, ...('synced' in done ? { synced: done.synced } : {}), ...('waiting' in done ? { waiting: true } : {}) })
})

async function leftBehind(fromNode: string, uuid: string, error: string) {
  const [t] = await sql`
    select t.to_node::text from server_transfers t join servers s on s.id = t.server_id
    where s.uuid = ${uuid}::uuid and s.node_id = ${fromNode} and t.from_node = ${fromNode} and t.finished_at is null`
  if (!t) return null
  const arrived = await onNode(t.to_node, uuid)
  if (arrived === null) return { ok: false as const, waiting: true }
  return finishTransfer(t.to_node, uuid, arrived, arrived ? null : error)
}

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
      const [any] = await tx`select id::text from allocations where node_id = ${toNode} and server_id is null and not dedicated and ${unreserved} order by port, id limit 1 for update skip locked`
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
  await resendSchedules(done.serverId)
  const { synced } = await sendSpec(done.serverId, sql, { anyError: true })
  if (synced) await deliverSchedules(toNode).catch(() => {})
  return { ...done, synced }
}

link.post('/daemon/takeover', async (c) => {
  const t = await byNode(c.get('node').id)
  if (!t) throw notFound('Takeover')
  await report(t, await body(c))
  return c.json({ ok: true })
})

link.route('/', reports)
link.route('/', sftp)

export const daemon = new Hono().route('/', link)
