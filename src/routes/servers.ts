import { Hono } from 'hono'
import type { Server } from '../../contract/types'
import { me } from '../lib/auth'
import { createSize } from '../lib/create-size'
import { sql, type Sql } from '../lib/db'
import { imageList } from '../lib/eggs'
import { offered } from '../lib/games'
import { ApiError, bad, body, bool, conflict, forbidden, int, notFound, str } from '../lib/http'
import { holdPerson, ownSlots } from '../lib/limits'
import { hook } from '../lib/webhooks'
import { noteStates } from '../lib/live'
import { findPrompt, promptsFor } from '../lib/prompts'
import { coveredPrompts } from '../plugins/quiet'
import {
  allow,
  cardRows,
  checkRules,
  daemonOf,
  diagnose,
  exceptionOf,
  liveOne,
  livePower,
  liveUsage,
  mint,
  share,
  toCard,
  toPower,
  toStats,
  wsPermissions,
  type DaemonCrash,
} from '../lib/server-view'
import { access, log, type Access } from '../lib/servers'
import { currentWork } from '../lib/work'
import { askGame, plansFor } from '../lib/players-query'
import { probeOf } from '../lib/query'
import { needsTwoFactor, twoFactorFirst } from '../lib/staff'
import { fits as roomOn, unreserved } from '../lib/nodes'
import { mayStart } from '../lib/start'
import { checkBackupPlan, firstBackup } from './automation'
import { createOnDaemon } from '../lib/spec'
import { isDemo } from '../demo/mode'
import { relayUrl } from '../lib/relay'
import { publishFor } from '../lib/subdomains'
import { saveSubdomain, subdomainChoice } from './settings/network'
import { audit } from './admin/common'
import { adminGrant } from '../lib/roles'
import { keyAllows } from '../lib/scopes'
import { VALUE_MAX } from '../lib/rules'
import { emit } from '../plugins/events'

export const servers = new Hono()

const signals = ['start', 'stop', 'restart', 'kill'] as const
type Signal = (typeof signals)[number]

servers.get('/servers', async (c) => {
  const u = me(c)
  const auth = c.get('auth')!
  const all = u.admin && c.req.query('all') === '1' && (keyAllows(auth, 'admin.servers.read') || keyAllows(auth, 'console.read')) && (!!u.plugin || !(await needsTwoFactor(u.id)))
  const rows = await cardRows(u.id, { all })
  const isLive = c.req.query('live') === '1'
  const [live, usage] = isLive ? await Promise.all([livePower(rows), liveUsage(rows.map((r) => r.pk))]) : [new Map(), new Map()]
  return c.json(rows.map((r) => toCard(r, u.id, live.get(r.uuid) ?? 'unknown', usage.get(r.pk))))
})

type NodeRow = { id: string; name: string; public: boolean; maintenance: boolean; memory_mib: number; memory_over: number; disk_mib: number; disk_over: number; used_mem: number; used_disk: number; free_ports: number }

const room = (total: number, over: number, used: number) => (over === -1 ? Number.POSITIVE_INFINITY : total * (1 + over / 100) - used)

async function nodeRows(where: { node?: string; location?: string }) {
  const node = where.node ?? null
  const location = where.location ?? null
  const rows = await sql`
    select n.id::text, n.name, n.public, n.maintenance, n.memory_mib, n.memory_over, n.disk_mib, n.disk_over,
      coalesce((select sum(memory_mib) from servers s where s.node_id = n.id), 0) as used_mem,
      coalesce((select sum(disk_mib) from servers s where s.node_id = n.id), 0) as used_disk,
      (select count(*) from allocations where node_id = n.id and server_id is null and not dedicated and ${unreserved}) as free_ports
    from nodes n
    left join locations l on l.id = n.location_id
    where (${node}::text is null or n.id::text = ${node} or n.name = ${node})
      and (${location}::text is null or l.id::text = ${location} or l.short = ${location})`
  return rows.map((r: Record<string, unknown>) => ({
    ...r,
    memory_mib: Number(r.memory_mib),
    memory_over: Number(r.memory_over),
    disk_mib: Number(r.disk_mib),
    disk_over: Number(r.disk_over),
    used_mem: Number(r.used_mem),
    used_disk: Number(r.used_disk),
    free_ports: Number(r.free_ports),
  })) as NodeRow[]
}

const fits = (n: NodeRow, memory: number, disk: number) => room(n.memory_mib, n.memory_over, n.used_mem) >= memory && room(n.disk_mib, n.disk_over, n.used_disk) >= disk

async function pickNode(input: { node?: unknown; location?: unknown }, memory: number, disk: number, isAdmin: boolean): Promise<NodeRow> {
  if (input.node !== undefined && input.node !== null && input.node !== '') {
    const ref = typeof input.node === 'number' ? String(input.node) : str(input.node, 'node')
    const [n] = await nodeRows({ node: ref })
    if (!n || (!n.public && !isAdmin)) throw bad('That node was not found.', 'node')
    if (n.maintenance) throw bad('That node is under maintenance. Pick another one.', 'node')
    if (!fits(n, memory, disk)) throw bad('That node does not have enough free memory or disk for this server.', 'node')
    if (n.free_ports < 1) throw bad('That node has no free ports left.', 'node')
    return n
  }
  if (input.location === undefined || input.location === null || input.location === '') throw bad('Pick a node or a location.', 'node')
  const loc = typeof input.location === 'number' ? String(input.location) : str(input.location, 'location')
  const rows = (await nodeRows({ location: loc })).filter((n) => !n.maintenance && (n.public || isAdmin) && n.free_ports > 0 && fits(n, memory, disk))
  if (!rows.length) throw bad('No node in that location has room for this server right now.', 'location')
  rows.sort((a, b) => room(b.memory_mib, b.memory_over, b.used_mem) - room(a.memory_mib, a.memory_over, a.used_mem))
  return rows[0]
}

type TemplateRow = {
  id: string
  name: string
  game: string
  software: string
  images: unknown
  startup: string
}

function pickImage(t: TemplateRow, input: unknown) {
  const images = imageList(t.images)
  if (input === undefined || input === null || input === '') {
    if (!images.length) throw bad('This template has no images to run.', 'image')
    return images[0].image
  }
  const want = str(input, 'image')
  const hit = images.find((x) => x.image === want) ?? images.find((x) => x.label === want)
  if (!hit) throw bad('That image is not offered by this template.', 'image')
  return hit.image
}

async function setting(key: string): Promise<unknown> {
  const v = (await sql`select value from panel_settings where key = ${key}`)[0]?.value
  if (typeof v === 'string' && v.startsWith('"')) {
    try {
      return JSON.parse(v)
    } catch {}
  }
  return v
}

const staffOnly = ['startup', 'allocation', 'allocations', 'threads', 'ioWeight', 'oomKiller', 'pids', 'externalId'] as const

const given = (v: unknown) => v !== undefined && v !== null && v !== ''

function allocationIds(v: unknown) {
  if (!Array.isArray(v)) throw bad('allocations must be a list.', 'allocations')
  if (v.length > 50) throw bad('Pick at most 50 extra ports.', 'allocations')
  const ids = v.map((x) => {
    const id = typeof x === 'number' ? String(x) : str(x, 'allocations')
    if (!/^\d{1,18}$/.test(id)) throw bad('allocations must be port ids.', 'allocations')
    return id
  })
  if (new Set(ids).size !== ids.length) throw bad('The same port is listed twice.', 'allocations')
  return ids
}

servers.post('/servers', async (c) => {
  const u = me(c)
  if (!keyAllows(c.get('auth')!, 'admin.servers.create')) throw forbidden('This API key cannot create servers.')
  const staff = u.admin || (!!u.adminRoleId && (await adminGrant(u.adminRoleId, 'admin.servers.create')))
  if (staff && !u.plugin && (await needsTwoFactor(u.id))) throw twoFactorFirst()
  const creation = await setting('creation')
  if (!staff && creation !== 'anyone') throw forbidden('Only admins can create servers on this panel.')
  const b = await body<Record<string, unknown>>(c)
  if (!staff) for (const k of staffOnly) if (b[k] !== undefined) throw forbidden(`Only admins can set ${k} when creating a server.`)
  const name = str(b.name, 'name', { max: 64 })
  const description = str(b.description, 'description', { max: 500, optional: true })
  const { memory, disk, cpu, swap } = createSize(b, staff)
  const templateRef = typeof b.template === 'number' ? String(b.template) : str(b.template, 'template')
  const [t] = (await sql`
    select id::text, name, game, software, images, startup
    from templates where id::text = ${templateRef} or uuid::text = ${templateRef}`) as TemplateRow[]
  if (!t || (!staff && !(await offered(t.id)))) throw bad('That template was not found.', 'template')
  const image = pickImage(t, b.image)
  const startup = given(b.startup) ? str(b.startup, 'startup', { max: 8000 }) : t.startup
  const ioWeight = b.ioWeight === undefined ? 500 : int(b.ioWeight, 'ioWeight', { min: 10, max: 1000 })
  const threads = given(b.threads) ? str(b.threads, 'threads', { max: 64 }) : null
  if (threads && !/^\d+(-\d+)?(,\d+(-\d+)?)*$/.test(threads)) throw bad('threads must look like 0-3 or 0,2,4.', 'threads')
  const oomKiller = b.oomKiller === undefined ? false : bool(b.oomKiller, 'oomKiller')
  const start = b.start === undefined ? false : bool(b.start, 'start')
  const eula = b.eula === undefined ? false : bool(b.eula, 'eula')
  const pids = given(b.pids) ? int(b.pids, 'pids', { min: 16, max: 4_194_304 }) : null
  const externalId = given(b.externalId) ? str(b.externalId, 'externalId', { max: 191 }) : null
  const nightly = given(b.backup) ? checkBackupPlan(b.backup) : null

  let ownerId = u.id
  if (given(b.owner)) {
    if (!staff) throw forbidden('Only admins can create servers for someone else.')
    const ref = String(b.owner)
    const [o] = await sql`select id::text from users where id::text = ${ref} or username = ${ref} or email = ${ref.toLowerCase()}`
    if (!o) throw bad('That owner was not found.', 'owner')
    ownerId = o.id
  }

  const input = b.variables && typeof b.variables === 'object' && !Array.isArray(b.variables) ? (b.variables as Record<string, unknown>) : {}
  const vars = await sql`select id::text, env, name, default_value, rules, user_editable from template_variables where template_id = ${t.id} order by sort, id`
  const values: { id: string; env: string; value: string }[] = []
  for (const v of vars) {
    const editable = v.user_editable || staff
    const value = editable && v.env in input ? input[v.env] : v.default_value
    if (editable && String(input[v.env] ?? '').length > VALUE_MAX) throw bad(`${v.name} is too long.`, `variables.${v.env}`)
    values.push({ id: v.id, env: v.env, value: checkRules(value, v.rules, v.name, `variables.${v.env}`) })
  }

  const limits = {
    databases: staff && b.databases !== undefined ? int(b.databases, 'databases', { min: 0, max: 1000 }) : 0,
    backups: staff && b.backups !== undefined ? int(b.backups, 'backups', { min: 0, max: 1000 }) : nightly ? 1 : 0,
    ports: staff && b.ports !== undefined ? int(b.ports, 'ports', { min: 0, max: 1000 }) : 0,
  }

  if (!staff) Object.assign(limits, await ownSlots(u.id))
  if (nightly && !limits.backups) throw bad('This server has no backups on its plan, so it can not make one every night.', 'backup')

  const port = given(b.port) ? int(b.port, 'port', { min: 1, max: 65535 }) : null
  const allocation = given(b.allocation) ? (typeof b.allocation === 'number' ? String(b.allocation) : str(b.allocation, 'allocation')) : null
  if (allocation !== null && !/^\d{1,18}$/.test(allocation)) throw bad('allocation must be a port id.', 'allocation')
  if (allocation !== null && port !== null) throw bad('Send a port or an allocation, not both.', 'allocation')
  const extras = b.allocations === undefined || b.allocations === null ? [] : allocationIds(b.allocations)
  if (allocation !== null && extras.includes(allocation)) throw bad('The main port cannot also be an extra port.', 'allocations')
  const sub = !given(b.subdomain) ? null : typeof b.subdomain === 'object' && !Array.isArray(b.subdomain) ? await subdomainChoice((b.subdomain as Record<string, unknown>).name, (b.subdomain as Record<string, unknown>).zone, 'subdomain') : await subdomainChoice(b.subdomain, undefined, 'subdomain')

  const node = await pickNode({ node: b.node, location: b.location }, memory, disk, staff)

  const created = await sql.begin(async (tx) => {
    if (!staff) await holdPerson(tx as unknown as Sql, u.id, { servers: 1, memoryMiB: memory, diskMiB: disk, cpuPct: cpu })
    await tx`select pg_advisory_xact_lock(7219, hashtext(${node.id}))`
    const left = await roomOn(node.id, memory, disk, tx as unknown as Sql)
    if (!left.memory || !left.disk) throw bad('That node does not have enough free memory or disk for this server.', 'node')
    const [alloc] = allocation !== null
      ? await tx`select id::text, host(ip) as ip, port from allocations where id = ${allocation} and node_id = ${node.id} and server_id is null and ${unreserved} for update skip locked`
      : port === null
        ? await tx`select id::text, host(ip) as ip, port from allocations where node_id = ${node.id} and server_id is null and not dedicated and ${unreserved} and id::text <> all(${sql.array(extras, 'TEXT')}) order by ip, port limit 1 for update skip locked`
        : await tx`select id::text, host(ip) as ip, port from allocations where node_id = ${node.id} and server_id is null and ${unreserved} and port = ${port} and id::text <> all(${sql.array(extras, 'TEXT')}) order by ip limit 1 for update skip locked`
    if (!alloc) throw allocation !== null ? bad(`That port is not free on ${node.name}. Pick another one.`, 'allocation') : port === null ? conflict('That node has no free ports left.') : bad(`Port ${port} is not free on ${node.name}. Pick another one.`, 'port')
    const more = extras.length ? await tx`select id::text from allocations where id::text = any(${sql.array(extras, 'TEXT')}) and node_id = ${node.id} and server_id is null and ${unreserved} for update skip locked` : []
    if (more.length !== extras.length) throw bad(`One of the extra ports is not free on ${node.name}.`, 'allocations')
    const [s] = await tx`
      insert into servers (owner_id, node_id, template_id, allocation_id, name, description, game, software, status, memory_mib, swap_mib, disk_mib, cpu_pct, io_weight, threads, oom_killer, database_limit, backup_limit, port_limit, startup, image, start_on_install, accept_eula, pids_limit, external_id)
      values (${ownerId}, ${node.id}, ${t.id}, ${alloc.id}, ${name}, ${description}, ${t.game}, ${t.software}, 'installing', ${memory}, ${swap}, ${disk}, ${cpu}, ${ioWeight}, ${threads}, ${oomKiller}, ${limits.databases}, ${limits.backups}, ${limits.ports}, ${startup}, ${image}, ${start}, ${eula}, ${pids}, ${externalId})
      returning id::text, uuid::text, short_id`
    if (!staff) await tx`update servers set self_made = true where id = ${s.id}`
    await tx`update allocations set server_id = ${s.id} where id = ${alloc.id}`
    if (extras.length) await tx`update allocations set server_id = ${s.id} where id::text = any(${sql.array(extras, 'TEXT')})`
    for (const v of values) await tx`insert into server_variables (server_id, variable_id, value) values (${s.id}, ${v.id}, ${v.value})`
    if (sub) await saveSubdomain(tx, s.id, sub.name, sub.zone)
    if (nightly) await firstBackup(tx as unknown as Sql, s.id, nightly)
    if (staff) await audit(c, 'servers.create', s.short_id, null, { name, owner_id: ownerId, node: node.name, template: t.name, memory_mib: memory, swap_mib: swap, disk_mib: disk, cpu_pct: cpu, io_weight: ioWeight, threads, oom_killer: oomKiller, database_limit: limits.databases, backup_limit: limits.backups, port_limit: limits.ports, image, startup, address: `${alloc.ip}:${alloc.port}`, extra_ports: extras.length, start }, tx)
    await createOnDaemon(s.id, tx)
    return s as { id: string; uuid: string; short_id: string }
  })
  await log({ server: { id: created.id }, user: { id: u.id } }, 'server.create', name, { node: node.name, template: t.name, ...(port ? { port } : {}), ...(sub ? { subdomain: `${sub.name}.${sub.zone}` } : {}) })
  hook('server.created', { server: created.short_id, uuid: created.uuid, name, owner: ownerId, node: node.name, at: new Date().toISOString() })
  if (sub) void publishFor(created.id).catch(() => {})
  const [row] = await cardRows(ownerId, { serverId: created.id })
  return c.json(toCard(row, u.id), 201)
})

servers.get('/servers/:id', async (c) => {
  const a = await access(c, 'console.read')
  const isLive = c.req.query('live') === '1'
  const [[row], [x], children, live, used, task] = await Promise.all([
    cardRows(a.user.id, { serverId: a.server.id, all: true }),
    sql`
    select s.description, s.memory_mib, s.swap_mib, s.disk_mib, s.cpu_pct, s.database_limit, s.backup_limit, s.port_limit, s.auto_update, s.crash_restart, s.spec_dirty_at, s.spec_error, s.suspended_at, s.suspend_reason, n.maintenance, p.short_id as parent, t.features
    from servers s join templates t on t.id = s.template_id join nodes n on n.id = s.node_id left join servers p on p.id = s.parent_id
    where s.id = ${a.server.id}`,
    sql`select short_id, name from servers where parent_id = ${a.server.id} order by id`,
    isLive ? liveOne(a.server) : null,
    isLive ? liveUsage([a.server.id]) : null,
    currentWork(a.server.id),
  ])
  const out: Server = {
    ...toCard(row, a.user.id, live?.power ?? 'unknown', used?.get(a.server.id)),
    uuid: a.server.uuid,
    description: x.description,
    limits: { memoryMiB: x.memory_mib, swapMiB: x.swap_mib, diskMiB: x.disk_mib, cpuPct: x.cpu_pct, databases: x.database_limit, backups: x.backup_limit, ports: x.port_limit },
    permissions: a.permissions,
    features: x.features ?? [],
    autoUpdate: x.auto_update,
    crashRestart: x.crash_restart,
    parent: x.parent ?? null,
    children: children.map((k: { short_id: string; name: string }) => ({ id: k.short_id, name: k.name })),
    task,
    sync: { waiting: !!x.spec_dirty_at, since: x.spec_dirty_at ? new Date(x.spec_dirty_at).toISOString() : null, error: x.spec_error },
    nodeSays: live?.says ?? null,
    maintenance: x.maintenance,
    suspended: a.server.status === 'suspended' ? { at: x.suspended_at ? new Date(x.suspended_at).toISOString() : null, reason: x.suspend_reason } : null,
  }
  return c.json(out)
})

servers.put('/servers/:id/place', async (c) => {
  const a = await access(c, 'console.read')
  const b = await body<Record<string, unknown>>(c)
  let folderId: string | null = null
  if (b.folder !== undefined && b.folder !== null && b.folder !== '') {
    const folder = str(b.folder, 'folder', { max: 64 })
    const [f] = await sql`
      insert into folders (user_id, name, sort) values (${a.user.id}, ${folder}, coalesce((select max(sort) + 1 from folders where user_id = ${a.user.id}), 0))
      on conflict (user_id, name) do update set name = excluded.name returning id::text`
    folderId = f.id
  }
  let tags: string[] = []
  if (b.tags !== undefined && b.tags !== null) {
    if (!Array.isArray(b.tags)) throw bad('tags must be a list.', 'tags')
    if (b.tags.length > 20) throw bad('A server can have at most 20 tags.', 'tags')
    tags = [...new Set(b.tags.map((t) => str(t, 'tags', { max: 32 })))]
  }
  const pinned = b.pinned === undefined ? false : bool(b.pinned, 'pinned')
  await sql`
    insert into server_places (user_id, server_id, folder_id, tags, pinned) values (${a.user.id}, ${a.server.id}, ${folderId}, ${sql.array(tags, 'TEXT')}, ${pinned})
    on conflict (user_id, server_id) do update set folder_id = excluded.folder_id, tags = excluded.tags, pinned = excluded.pinned`
  return c.json({ folder: folderId ? str(b.folder, 'folder') : null, tags, pinned })
})

servers.get('/servers/:id/ws-token', async (c) => {
  const a = await access(c, 'console.read')
  const permissions = wsPermissions(a.permissions)
  const m = await mint(a, 'websocket', { permissions })
  if (isDemo()) return c.json({ url: `${m.base.replace(/^http/i, 'ws')}/api/servers/${a.server.uuid}/ws?token=${encodeURIComponent(m.token)}`, token: m.token, expiresAt: m.expiresAt })
  return c.json(await relayUrl(c, a, 'console', m, { permissions }))
})

servers.post('/servers/:id/power', async (c) => {
  const a = await access(c)
  const b = await body<Record<string, unknown>>(c)
  const signal = b.signal as Signal
  if (!signals.includes(signal)) throw bad('signal must be start, stop, restart or kill.', 'signal')
  allow(c, a, `power.${signal}`)
  if (a.server.status === 'installing' || a.server.status === 'restoring' || a.server.status === 'transferring') throw conflict('Wait until the server has finished its current task.')
  if (signal === 'start' || signal === 'restart') await mayStart(a.server.id, a.user.admin)
  const d = await daemonOf(a)
  const res = await d.call<{ state?: string }>('POST', `/api/servers/${a.server.uuid}/power`, { action: signal })
  if (typeof res?.state === 'string') noteStates(a.server.node_id, [{ uuid: a.server.uuid, state: res.state }])
  await log(a, `server.power.${signal}`)
  if (signal === 'start') emit('server.started', { server: a.server.short_id, uuid: a.server.uuid, name: a.server.name })
  else if (signal === 'stop' || signal === 'kill') emit('server.stopped', { server: a.server.short_id, uuid: a.server.uuid, name: a.server.name, signal })
  return c.json({ power: toPower(res?.state) })
})

servers.post('/servers/:id/command', async (c) => {
  const a = await access(c, 'console.send')
  const b = await body<Record<string, unknown>>(c)
  const command = str(b.command, 'command', { max: 2000 })
  if (command.includes('\0') || /[\r\n]/.test(command)) throw bad('Send one command at a time.', 'command')
  const d = await daemonOf(a)
  await d.call('POST', `/api/servers/${a.server.uuid}/commands`, { commands: [command] })
  await log(a, 'server.console.command', command)
  return c.json({ ok: true })
})

servers.get('/servers/:id/logs', async (c) => {
  const a = await access(c, 'console.read')
  const q = c.req.query('lines')
  const lines = q === undefined ? 100 : int(q, 'lines', { min: 1, max: 500 })
  const d = await daemonOf(a)
  const res = await d.call<{ data?: string[] }>('GET', `/api/servers/${a.server.uuid}/logs`, undefined, { size: String(lines) })
  return c.json({ lines: res?.data ?? [] })
})

servers.get('/servers/:id/stats', async (c) => {
  const a = await access(c, 'console.read')
  const d = await daemonOf(a)
  const res = await d.call<{ state?: string; stats?: Record<string, unknown> }>('GET', `/api/servers/${a.server.uuid}`)
  return c.json(toStats(res, res?.state === 'running' ? (await askGame(d, a.server.uuid, (await plansFor({ server: a.server.id })).get(a.server.id))).players : null))
})

const QUERY_PROTOCOLS = ['minecraft', 'bedrock', 'source', 'cfx', 'tcp']

servers.get('/servers/:id/query', async (c) => {
  const a = await access(c, 'console.read')
  const allocs = await sql`select a.port, s.allocation_id = a.id as main from servers s join allocations a on a.server_id = s.id or a.id = s.allocation_id where s.id = ${a.server.id} order by (s.allocation_id = a.id) desc, a.port`
  if (!allocs.length) throw conflict('This server has no port to ask.')
  const wantProtocol = c.req.query('protocol')
  if (wantProtocol !== undefined && !QUERY_PROTOCOLS.includes(wantProtocol)) throw bad(`protocol must be one of ${QUERY_PROTOCOLS.join(', ')}.`, 'protocol')
  const wantPort = c.req.query('port')
  const plan = (await plansFor({ server: a.server.id })).get(a.server.id)
  const port = wantPort === undefined ? (plan?.port ?? Number(allocs[0].port)) : Number(wantPort)
  if (!allocs.some((x: { port: number }) => Number(x.port) === port)) throw forbidden("That port is not one of this server's ports.")
  const d = await daemonOf(a)
  const protocol = wantProtocol ?? plan?.protocol ?? probeOf(a.server)
  try {
    const res = await d.call<Record<string, unknown>>('POST', `/api/servers/${a.server.uuid}/query`, { protocol, port })
    return c.json({ protocol, port, ...(res as object) })
  } catch (e) {
    if (e instanceof ApiError && e.status === 502) return c.json({ protocol, port, online: false, name: null, map: null, version: null, players: null, max: null, list: [], ping: 0 })
    throw e
  }
})

type CrashRow = { id: string; file: string; exception: string; diagnoses: unknown; log: string; reason: string; exit_code: string | number | null; oom_killed: boolean; shared_url: string | null; created_at: Date }

const crashOut = (r: CrashRow) => ({
  id: r.id,
  at: new Date(r.created_at).toISOString(),
  reason: r.reason,
  exitCode: r.exit_code === null ? null : Number(r.exit_code),
  oomKilled: r.oom_killed,
  exception: r.exception,
  diagnoses: r.diagnoses,
  console: r.log ? r.log.split('\n') : [],
  sharedUrl: r.shared_url,
})

servers.get('/servers/:id/crashes', async (c) => {
  const a = await access(c, 'console.read')
  let reports: DaemonCrash[] = []
  try {
    const d = await daemonOf(a)
    const res = await d.call<DaemonCrash[]>('GET', `/api/servers/${a.server.uuid}/crashes`)
    reports = Array.isArray(res) ? res : []
  } catch (e) {
    if (!(e instanceof ApiError) || e.status < 500) throw e
  }
  for (const r of reports) {
    const lines = Array.isArray(r.console) ? r.console.map(String) : []
    const diag = diagnose(a.server.game, { console: lines, oom_killed: !!r.oom_killed, reason: r.reason ?? '' })
    await sql`
      insert into crash_reports (server_id, file, exception, diagnoses, log, reason, exit_code, oom_killed, created_at)
      values (${a.server.id}, ${String(r.at)}, ${exceptionOf(lines)}, ${diag}, ${lines.join('\n')}, ${r.reason ?? ''}, ${r.exit_code ?? null}, ${!!r.oom_killed}, ${new Date(Number(r.at) * 1000)})
      on conflict (server_id, file) do update set exception = excluded.exception, diagnoses = excluded.diagnoses, log = excluded.log, reason = excluded.reason, exit_code = excluded.exit_code, oom_killed = excluded.oom_killed`
  }
  const rows = (await sql`select id::text, file, exception, diagnoses, log, reason, exit_code, oom_killed, shared_url, created_at from crash_reports where server_id = ${a.server.id} order by created_at desc, id desc limit 50`) as CrashRow[]
  return c.json(rows.map(crashOut))
})

servers.post('/servers/:id/crashes/:crash/share', async (c) => {
  const a = await access(c, 'console.read')
  const id = c.req.param('crash')
  if (!/^\d+$/.test(id)) throw notFound('Crash report')
  const [r] = (await sql`select id::text, file, exception, diagnoses, log, reason, exit_code, oom_killed, shared_url, created_at from crash_reports where id = ${id} and server_id = ${a.server.id}`) as CrashRow[]
  if (!r) throw notFound('Crash report')
  if (r.shared_url) return c.json({ url: r.shared_url })
  const head = [`${a.server.name} crashed at ${new Date(r.created_at).toISOString()}`]
  if (r.reason) head.push(`Reason: ${r.reason}`)
  if (r.exit_code !== null) head.push(`Exit code: ${r.exit_code}`)
  const text = `${head.join('\n')}\n\n${r.log}`
  let url: string | undefined
  try {
    const res = await share.fetch('https://api.mclo.gs/1/log', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ content: text }).toString(), signal: AbortSignal.timeout(15_000) })
    const data = (await res.json().catch(() => null)) as { success?: boolean; url?: string; error?: string } | null
    if (res.ok && data?.success && data.url) url = data.url
  } catch {}
  if (!url) throw new ApiError(502, 'share_failed', 'mclo.gs did not take the log right now. Try again in a minute.')
  await sql`update crash_reports set shared_url = ${url} where id = ${r.id}`
  await log(a, 'server.crash.share', r.id, { url })
  return c.json({ url })
})

servers.get('/servers/:id/prompts', async (c) => {
  const a = await access(c, 'console.prompts')
  const dismissed = new Set((await sql`select prompt from prompt_dismissals where user_id = ${a.user.id} and server_id = ${a.server.id} and (until is null or until > now())`).map((r: { prompt: string }) => r.prompt))
  const covered = await coveredPrompts(a.server.short_id)
  return c.json(promptsFor(a.server.game).filter((r) => !dismissed.has(r.id) && !covered.has(r.id)))
})

servers.post('/servers/:id/prompts/:prompt/dismiss', async (c) => {
  const a = await access(c, 'console.prompts')
  const prompt = findPrompt(c.req.param('prompt'))
  if (!prompt) throw notFound('Prompt')
  const b = await body<Record<string, unknown>>(c)
  const hours = b.hours === undefined || b.hours === null ? null : int(b.hours, 'hours', { min: 1, max: 8760 })
  const until = hours === null ? null : new Date(Date.now() + hours * 3_600_000)
  await sql`
    insert into prompt_dismissals (user_id, server_id, prompt, until) values (${a.user.id}, ${a.server.id}, ${prompt.id}, ${until})
    on conflict (user_id, server_id, prompt) do update set until = excluded.until`
  return c.json({ prompt: prompt.id, until: until?.toISOString() ?? null })
})

