import { Hono, type Context } from 'hono'
import { admin as requireAdmin } from '../../lib/auth'
import { daemonFor } from '../../daemon/client'
import { changeDatabase, databaseRows, databaseView, makeDatabase, removeDatabase, rotateDatabase } from '../../lib/databases'
import { sql, type Sql } from '../../lib/db'
import { imageList } from '../../lib/eggs'
import { bad, body, bool, conflict, int, notFound, str } from '../../lib/http'
import { noteStates } from '../../lib/live'
import { lossesOf } from '../../lib/losses'
import { ONLINE, unreserved } from '../../lib/nodes'
import { deleteServers } from '../../lib/removal'
import { sendSpec } from '../../lib/spec'
import { isUp, stopAndInstall } from '../../lib/swap'
import { mayStart } from '../../lib/start'
import { refreshSubdomains } from '../../lib/subdomains'
import { claim, ensureFree, settleWork } from '../../lib/work'
import type { Activity } from '../../../contract/types'
import { audit, idParam, iso, like, list, optId } from './common'

export const serverTools = new Hono()

type Found = { id: string; uuid: string; short_id: string; name: string; status: string | null; node_id: string; node_name: string; allocation_id: string | null; template_id: string; installed_at: Date | null }

export async function serverOf(c: Context): Promise<Found> {
  const ref = c.req.param('id') ?? ''
  const [s] = await sql`select s.id::text, s.uuid::text, s.short_id, s.name, s.status, s.node_id::text, n.name as node_name, s.allocation_id::text, s.template_id::text, s.installed_at from servers s join nodes n on n.id = s.node_id where s.short_id = ${ref} or s.uuid::text = ${ref}`
  if (!s) throw notFound('Server')
  return s as Found
}

const freePorts = (nodeId: string) => sql`select id::text, host(ip) as ip, alias, port, note, dedicated from allocations where node_id = ${nodeId} and server_id is null and ${unreserved} order by dedicated, ip, port limit 1000`

async function templateOption(id: string) {
  const [t] = await sql`select id::text, name, game, software, description, startup, images, defaults from templates where id = ${id}`
  if (!t) throw notFound('Template')
  const variables = await sql`select env, name, description, default_value as "defaultValue", rules, user_viewable as "userViewable", user_editable as "userEditable" from template_variables where template_id = ${id} order by sort, id`
  return { ...t, images: imageList(t.images), variables }
}

function peopleOptions(q: string) {
  const text = q.trim()
  return sql`select id::text, username::text as username, name from users
    where ${text === ''} or id::text = ${text} or username::text ilike ${like(text)} or name ilike ${like(text)} or lower(email::text) = ${text.toLowerCase()}
    order by (lower(username::text) = ${text.toLowerCase()}) desc, username limit 20`
}

serverTools.get('/admin/servers/options', async (c) => {
  const template = optId(c.req.query('template'), 'template')
  if (template) return c.json({ template: await templateOption(template) })
  const node = optId(c.req.query('node'), 'node')
  if (node) return c.json({ ports: await freePorts(node) })
  const people = c.req.query('people')
  if (people !== undefined) return c.json({ people: await peopleOptions(people.slice(0, 200)) })
  const [nodes, templates] = await Promise.all([
    sql`select n.id::text, n.name, l.name as location, n.maintenance, n.token_enc is not null as linked, coalesce(n.last_seen_at > now() - ${ONLINE}::interval, false) as online, n.memory_mib, n.memory_over, n.disk_mib, n.disk_over,
        (select coalesce(sum(memory_mib), 0) from servers where node_id = n.id) as memory_used, (select coalesce(sum(disk_mib), 0) from servers where node_id = n.id) as disk_used,
        (select count(*)::int from allocations where node_id = n.id and server_id is null and not dedicated and ${unreserved}) as free_ports
      from nodes n left join locations l on l.id = n.location_id order by n.name`,
    sql`select id::text, name, game, software from templates order by game, name`,
  ])
  return c.json({
    nodes: nodes.map((n: any) => ({ id: n.id, name: n.name, location: n.location, maintenance: n.maintenance, linked: n.linked, online: n.online, memoryMiB: Number(n.memory_mib), memoryOver: n.memory_over, diskMiB: Number(n.disk_mib), diskOver: n.disk_over, used: { memoryMiB: Number(n.memory_used), diskMiB: Number(n.disk_used) }, freePorts: n.free_ports })),
    templates,
  })
})

serverTools.get('/admin/servers/losses', async (c) => {
  requireAdmin(c)
  const refs = [...new Set((c.req.query('ids') ?? '').split(',').filter(Boolean))]
  if (!refs.length || refs.length > 50) throw bad('Pick 1 to 50 servers.', 'ids')
  const rows = (await sql`select id::text from servers where short_id = any(${sql.array(refs, 'TEXT')}) or uuid::text = any(${sql.array(refs, 'TEXT')}) order by name, id`) as { id: string }[]
  return c.json({ items: await Promise.all(rows.map((r) => lossesOf(r.id))) })
})

serverTools.delete('/admin/servers/:id', async (c) => {
  requireAdmin(c)
  const s = await serverOf(c)
  const force = c.req.query('force') === '1'
  const locked = c.req.query('locked') === '1'
  const { deleted, waiting } = await deleteServers(s.id, { force, locked, write: (tx) => audit(c, 'servers.delete', s.short_id, { name: s.name, node: s.node_name, status: s.status }, force || locked ? { ...(force ? { force } : {}), ...(locked ? { lockedBackups: true } : {}) } : null, tx) })
  return c.json({ deleted, waiting })
})

serverTools.get('/admin/servers/:id/activity', async (c) => {
  const s = await serverOf(c)
  const before = optId(c.req.query('before'), 'before')
  const rows = await sql`
    select a.id::text, a.event, a.subject, a.properties, host(a.ip) as ip, a.created_at, a.actor_kind, u.username::text as username
    from activity a left join users u on u.id = a.actor_id
    where a.server_id = ${s.id} and (${before}::bigint is null or a.id < ${before}::bigint) order by a.id desc limit 51`
  const items: Activity[] = rows.slice(0, 50).map((r: any) => ({
    id: r.id,
    event: r.event,
    subject: r.subject,
    actor: r.username ? { kind: r.actor_kind, name: r.username } : r.actor_kind === 'user' ? null : { kind: r.actor_kind, name: r.actor_kind === 'plugin' && typeof r.properties?.plugin === 'string' ? r.properties.plugin : r.actor_kind },
    properties: r.properties ?? {},
    ip: r.ip,
    at: iso(r.created_at)!,
  }))
  return c.json({ items, next: rows.length > 50 ? items.at(-1)!.id : null })
})

const SIGNALS = ['start', 'stop', 'restart', 'kill']

serverTools.post('/admin/servers/:id/power', async (c) => {
  requireAdmin(c)
  const s = await serverOf(c)
  const signal = str((await body(c)).signal, 'signal')
  if (!SIGNALS.includes(signal)) throw bad('signal must be start, stop, restart or kill.', 'signal')
  if (s.status === 'installing' || s.status === 'restoring' || s.status === 'transferring') throw conflict('Wait until the server has finished its current task.')
  if (signal === 'start' || signal === 'restart') await mayStart(s.id, true)
  const r = await (await daemonFor(s.node_id)).call<{ state?: string } | null>('POST', `/api/servers/${s.uuid}/power`, { action: signal })
  if (typeof r?.state === 'string') noteStates(s.node_id, [{ uuid: s.uuid, state: r.state }])
  await audit(c, `servers.power.${signal}`, s.short_id, undefined, undefined)
  return c.json({ state: r?.state ?? null })
})

serverTools.post('/admin/servers/:id/reinstall', async (c) => {
  const actor = requireAdmin(c)
  const s = await serverOf(c)
  const b = await body(c)
  const who = { server: { id: s.id }, user: { id: actor.id } }
  if (b.stop !== undefined && bool(b.stop, 'stop')) {
    const w = await claim(who, { kind: 'reinstall', subject: s.name, steps: ['stop', 'install'] })
    await audit(c, 'servers.reinstall', s.short_id, { status: s.status }, { status: 'installing', stopped: true })
    w.run(() => stopAndInstall({ server: s }, w))
    return c.json({ task: w.id, state: 'running', status: s.status }, 202)
  }
  if (await isUp({ server: s }).catch(() => false)) throw conflict('Stop the server before you reinstall it.', 'server_running')
  const w = await claim(who, { kind: 'reinstall', subject: s.name, steps: ['install'], status: 'installing' })
  try {
    await (await daemonFor(s.node_id)).call('POST', `/api/servers/${s.uuid}/reinstall`)
  } catch (e) {
    await w.drop()
    throw e
  }
  await audit(c, 'servers.reinstall', s.short_id, { status: s.status }, { status: 'installing' })
  return c.json({ task: w.id, state: 'running', status: 'installing' }, 202)
})

serverTools.post('/admin/servers/:id/installed', async (c) => {
  requireAdmin(c)
  const s = await serverOf(c)
  if (!['installing', 'install_failed', 'reinstall_failed'].includes(s.status ?? '')) throw conflict('This server is not waiting for an install.')
  await sql.begin(async (tx) => {
    await tx`update servers set status = null, installed_at = coalesce(installed_at, now()), start_on_install = false, updated_at = now() where id = ${s.id}`
    await settleWork(tx as unknown as Sql, s.id, 'installing', true, null)
    await audit(c, 'servers.mark_installed', s.short_id, { status: s.status }, { status: null }, tx as unknown as Sql)
  })
  return c.json({ status: null })
})

serverTools.post('/admin/servers/:id/sync', async (c) => {
  requireAdmin(c)
  const s = await serverOf(c)
  const sent = await sendSpec(s.id, sql, { anyError: true })
  await audit(c, 'servers.sync', s.short_id, undefined, { synced: sent.synced })
  return c.json(sent)
})

const ports = (serverId: string) => sql`
  select a.id::text, host(a.ip) as ip, a.alias, a.port, a.note, e.variable, a.id = s.allocation_id as primary from allocations a join servers s on s.id = a.server_id
  left join extra_ports e on e.allocation_id = a.id and e.server_id = s.id where a.server_id = ${serverId} order by (a.id = s.allocation_id) desc, a.port, a.id`

serverTools.get('/admin/servers/:id/ports', async (c) => {
  const s = await serverOf(c)
  const [items, free] = await Promise.all([ports(s.id), freePorts(s.node_id)])
  return c.json({ items, free })
})

const VARIABLE = /^[A-Z_][A-Z0-9_]*$/

function variableOf(v: unknown) {
  if (v === undefined || v === null || v === '') return null
  const name = str(v, 'variable', { max: 64 })
  if (!VARIABLE.test(name) || ['SERVER_PORT', 'SERVER_IP', 'SERVER_MEMORY'].includes(name)) throw bad(`${name} can't be used for an extra port.`, 'variable')
  return name
}

async function bindVariable(tx: Sql, serverId: string, allocation: string, variable: string | null) {
  await tx`delete from extra_ports where server_id = ${serverId} and allocation_id = ${allocation}`
  if (!variable) return
  const [taken] = await tx`select 1 from extra_ports where server_id = ${serverId} and variable = ${variable}`
  if (taken) throw conflict(`${variable} already has a port.`)
  await tx`insert into extra_ports (server_id, variable, allocation_id) values (${serverId}, ${variable}, ${allocation})`
}

serverTools.post('/admin/servers/:id/ports', async (c) => {
  requireAdmin(c)
  const s = await serverOf(c)
  await ensureFree(s.id)
  const b = await body(c)
  const wanted = optId(b.allocation, 'allocation')
  const port = b.port === undefined || b.port === null || b.port === '' ? null : int(b.port, 'port', { min: 1, max: 65535 })
  const variable = variableOf(b.variable)
  const note = str(b.note, 'note', { max: 255, optional: true })
  const sent = await sql.begin(async (tx) => {
    const db = tx as unknown as Sql
    await tx`select id from servers where id = ${s.id} for update`
    const [a] = await tx`select id::text, host(ip) as ip, port from allocations where node_id = ${s.node_id} and server_id is null and ${unreserved}
      and (${wanted}::bigint is null or id = ${wanted}::bigint) and (${port}::int is null or port = ${port}::int) and (${wanted !== null} or not dedicated)
      order by (ip = (select ip from allocations where id = ${s.allocation_id})) desc nulls last, port, id limit 1 for update skip locked`
    if (!a) throw conflict(wanted || port ? `That port is not free on ${s.node_name}.` : `${s.node_name} has no free ports. Add some first.`)
    await tx`update allocations set server_id = ${s.id}, note = ${note} where id = ${a.id}`
    if (!s.allocation_id) await tx`update servers set allocation_id = ${a.id}, updated_at = now() where id = ${s.id}`
    else await bindVariable(db, s.id, a.id, variable)
    await audit(c, 'servers.port_add', s.short_id, null, { address: `${a.ip}:${a.port}`, variable }, db)
    return sendSpec(s.id, db)
  })
  return c.json({ items: await ports(s.id), ...sent }, 201)
})

async function ownPort(c: Context, s: Found) {
  const id = idParam(c, 'port', 'Port')
  const row = (await ports(s.id)).find((p: { id: string }) => p.id === id)
  if (!row) throw notFound('Port')
  return row as { id: string; ip: string; port: number; note: string; variable: string | null; primary: boolean }
}

serverTools.patch('/admin/servers/:id/ports/:port', async (c) => {
  requireAdmin(c)
  const s = await serverOf(c)
  const p = await ownPort(c, s)
  await ensureFree(s.id)
  const b = await body(c)
  const sent = await sql.begin(async (tx) => {
    const db = tx as unknown as Sql
    if (b.note !== undefined) await tx`update allocations set note = ${str(b.note, 'note', { max: 255, optional: true })} where id = ${p.id}`
    if (b.primary === true && !p.primary) {
      await tx`delete from extra_ports where server_id = ${s.id} and allocation_id = ${p.id}`
      await tx`update servers set allocation_id = ${p.id}, updated_at = now() where id = ${s.id}`
    } else if (b.variable !== undefined && !p.primary) await bindVariable(db, s.id, p.id, variableOf(b.variable))
    await audit(c, 'servers.port_update', s.short_id, { address: `${p.ip}:${p.port}`, primary: p.primary, variable: p.variable }, { primary: b.primary === true || p.primary, ...(b.variable !== undefined ? { variable: b.variable } : {}) }, db)
    return sendSpec(s.id, db)
  })
  if (b.primary === true) await refreshSubdomains(sql, s.id)
  return c.json({ items: await ports(s.id), ...sent })
})

serverTools.delete('/admin/servers/:id/ports/:port', async (c) => {
  requireAdmin(c)
  const s = await serverOf(c)
  const p = await ownPort(c, s)
  if (p.primary) throw conflict('Make another port the main port first.')
  await ensureFree(s.id)
  const sent = await sql.begin(async (tx) => {
    const db = tx as unknown as Sql
    await tx`delete from extra_ports where server_id = ${s.id} and allocation_id = ${p.id}`
    await tx`update allocations set server_id = null, note = '' where id = ${p.id}`
    await audit(c, 'servers.port_remove', s.short_id, { address: `${p.ip}:${p.port}`, variable: p.variable }, null, db)
    return sendSpec(s.id, db)
  })
  return c.json({ items: await ports(s.id), ...sent })
})

const mountsOf = (s: Found) => sql`
  select m.id::text, m.name, m.description, m.target, m.read_only as "readOnly", m.user_mountable as "userMountable",
    exists (select 1 from server_mounts sm where sm.mount_id = m.id and sm.server_id = ${s.id}) as picked,
    (not m.user_mountable and exists (select 1 from mount_templates mt where mt.mount_id = m.id and mt.template_id = ${s.template_id})) as always
  from mounts m join mount_nodes mn on mn.mount_id = m.id and mn.node_id = ${s.node_id} order by m.name`

serverTools.get('/admin/servers/:id/mounts', async (c) => c.json({ items: await mountsOf(await serverOf(c)) }))

serverTools.put('/admin/servers/:id/mounts', async (c) => {
  requireAdmin(c)
  const s = await serverOf(c)
  const ids = [...new Set(list((await body(c)).mounts, 'mounts').map((m) => optId(m, 'mounts')).filter((m): m is string => !!m))]
  const here = await mountsOf(s)
  const wrong = ids.find((id) => !here.some((m: { id: string }) => m.id === id))
  if (wrong) throw bad(`Mount ${wrong} is not set up for ${s.node_name}.`, 'mounts')
  const sent = await sql.begin(async (tx) => {
    const db = tx as unknown as Sql
    await tx`delete from server_mounts where server_id = ${s.id}`
    if (ids.length) await tx`insert into server_mounts (server_id, mount_id) select ${s.id}, unnest(${sql.array(ids, 'INT8')})`
    await audit(c, 'servers.mounts', s.short_id, { mounts: here.filter((m: { picked: boolean }) => m.picked).map((m: { name: string }) => m.name) }, { mounts: here.filter((m: { id: string }) => ids.includes(m.id)).map((m: { name: string }) => m.name) }, db)
    return sendSpec(s.id, db)
  })
  return c.json({ items: await mountsOf(s), ...sent })
})

serverTools.get('/admin/servers/:id/databases', async (c) => {
  const s = await serverOf(c)
  const rows = await databaseRows({ server: s.id })
  return c.json(await Promise.all(rows.map(async (r) => ({ ...(await databaseView(r, false)), hostId: r.host_id }))))
})

serverTools.post('/admin/servers/:id/databases', async (c) => {
  requireAdmin(c)
  const s = await serverOf(c)
  const b = await body(c)
  const made = await makeDatabase({ server: s, name: str(b.name, 'name', { max: 40 }), remote: str(b.remote, 'remote', { max: 60, optional: true }) || '%', hostId: optId(b.hostId, 'hostId'), anyLimit: true })
  await audit(c, 'servers.database_create', s.short_id, null, { database: made.name, host: made.host_name })
  return c.json({ ...(await databaseView(made, false)), hostId: made.host_id }, 201)
})

async function ownDatabase(c: Context, s: Found) {
  const [d] = await databaseRows({ server: s.id, id: idParam(c, 'db', 'Database') })
  if (!d) throw notFound('Database')
  return d
}

serverTools.patch('/admin/servers/:id/databases/:db', async (c) => {
  requireAdmin(c)
  const s = await serverOf(c)
  const d = await ownDatabase(c, s)
  const b = await body(c)
  const changed = await changeDatabase(d, {
    ...(b.remote === undefined ? {} : { remote: str(b.remote, 'remote', { max: 60 }) }),
    ...(b.maxConnections === undefined ? {} : { maxConnections: int(b.maxConnections, 'maxConnections', { min: 0, max: 100_000 }) }),
  })
  await audit(c, 'servers.database_update', s.short_id, { database: d.name, remote: d.remote, maxConnections: Number(d.max_connections) }, { remote: changed.remote, maxConnections: Number(changed.max_connections) })
  return c.json({ ...(await databaseView(changed, false)), hostId: changed.host_id })
})

serverTools.post('/admin/servers/:id/databases/:db/rotate', async (c) => {
  requireAdmin(c)
  const s = await serverOf(c)
  const d = await rotateDatabase(await ownDatabase(c, s))
  await audit(c, 'servers.database_rotate', s.short_id, undefined, { database: d.name })
  return c.json({ ...(await databaseView(d, false)), hostId: d.host_id })
})

serverTools.delete('/admin/servers/:id/databases/:db', async (c) => {
  requireAdmin(c)
  const s = await serverOf(c)
  const d = await ownDatabase(c, s)
  const force = c.req.query('force') === '1'
  const { queued } = await removeDatabase(d, force)
  await audit(c, 'servers.database_delete', s.short_id, { database: d.name, host: d.host_name }, force ? { force, queued } : null)
  return c.json({ queued })
})
