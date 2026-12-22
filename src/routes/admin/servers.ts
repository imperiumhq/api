import { Hono, type Context } from 'hono'
import { admin as requireAdmin } from '../../lib/auth'
import { sql } from '../../lib/db'
import { ApiError, bad, body, bool, conflict, int, notFound, str } from '../../lib/http'
import { fitsPerson } from '../../lib/limits'
import { imageList } from '../../lib/eggs'
import { lastPlayers, liveOf, snapshots } from '../../lib/live'
import { nodeCan } from '../../lib/node-features'
import { LIVE_TIMEOUT_MS, liveOne } from '../../lib/server-view'
import { fits, portsAfter, unreserved } from '../../lib/nodes'
import { queueSpec, sendSpec } from '../../lib/spec'
import { claim, ensureFree, recentWork } from '../../lib/work'
import { daemonFor } from '../../daemon/client'
import { fingerprintOf, placeOf } from '../../daemon/place'
import { adminView, changeVariables, variables } from '../settings/startup'
import { forgetPublicServers } from './branding'
import { hook } from '../../lib/webhooks'
import { audit, iso, like, mayDo, needRight, optId, pageOf, paging } from './common'
import { serverTools } from './server-tools'

export const servers = new Hono()

servers.route('/', serverTools)

const serverRow = (r: any) => ({
  id: r.short_id,
  uuid: r.uuid,
  name: r.name,
  description: r.description,
  game: r.game,
  software: r.software,
  version: r.version,
  status: r.status,
  public: !!r.listed_public,
  owner: { id: r.owner_id, username: r.owner_username },
  node: { id: r.node_id, name: r.node_name },
  template: { id: r.template_id, name: r.template_name },
  address: r.ip ? `${r.alias || r.ip}:${r.port}` : '',
  limits: { memoryMiB: r.memory_mib, swapMiB: r.swap_mib, diskMiB: r.disk_mib, cpuPct: r.cpu_pct, databases: r.database_limit, backups: r.backup_limit, ports: r.port_limit },
  ioWeight: r.io_weight,
  threads: r.threads,
  oomKiller: r.oom_killer,
  image: r.image,
  startup: r.startup,
  pids: r.pids_limit,
  externalId: r.external_id,
  suspended: r.status === 'suspended' ? { at: iso(r.suspended_at), reason: r.suspend_reason, from: r.suspended_from } : null,
  sync: { waiting: !!r.spec_dirty_at, since: iso(r.spec_dirty_at), error: r.spec_error },
  installedAt: iso(r.installed_at),
  createdAt: iso(r.created_at),
})

const select = (ref: string | null, cursor: string | null, q: string | null, node: string | null, owner: string | null, status: string | null, limit: number) => sql`
  select s.id::text, s.short_id, s.uuid::text, s.name, s.description, s.game, s.software, s.version, s.status, s.owner_id::text, u.username::text as owner_username,
    s.node_id::text, n.name as node_name, s.template_id::text, t.name as template_name, host(a.ip) as ip, a.alias, a.port,
    s.memory_mib, s.swap_mib, s.disk_mib, s.cpu_pct, s.database_limit, s.backup_limit, s.port_limit, s.io_weight, s.threads, s.oom_killer, s.image, s.startup, s.installed_at, s.created_at, s.listed_public,
    s.pids_limit, s.external_id, s.suspended_at, s.suspend_reason, s.suspended_from, s.spec_dirty_at, s.spec_error
  from servers s join users u on u.id = s.owner_id join nodes n on n.id = s.node_id join templates t on t.id = s.template_id
  left join allocations a on a.id = s.allocation_id
  where (${ref}::text is null or s.short_id = ${ref} or s.uuid::text = ${ref})
    and (${cursor}::bigint is null or s.id < ${cursor}::bigint)
    and (${q}::text is null or s.name ilike ${q} or u.username::text ilike ${q} or n.name ilike ${q} or s.short_id ilike ${q} or s.external_id ilike ${q})
    and (${node}::bigint is null or s.node_id = ${node}::bigint)
    and (${owner}::bigint is null or s.owner_id = ${owner}::bigint)
    and (${status}::text is null or coalesce(s.status, 'active') = ${status})
  order by s.id desc limit ${limit}`

async function find(c: Context) {
  const [r] = await select(c.req.param('id') ?? '', null, null, null, null, null, 1)
  if (!r) throw notFound('Server')
  return r
}

const STATUSES = ['active', 'installing', 'install_failed', 'reinstall_failed', 'suspended', 'restoring', 'transferring']

servers.get('/admin/servers', async (c) => {
  const { limit, cursor } = paging(c, 500)
  const status = c.req.query('status') || null
  if (status && !STATUSES.includes(status)) throw bad(`status must be one of ${STATUSES.join(', ')}.`, 'status')
  const rows = await select(null, cursor, like(c.req.query('q')), optId(c.req.query('node'), 'node'), optId(c.req.query('owner'), 'owner'), status, limit + 1)
  const page = pageOf(rows, limit)
  if (c.req.query('live') !== '1') return c.json({ items: page.items.map(serverRow), next: page.next })
  const [snaps, players] = await Promise.all([snapshots(page.items.map((r: any) => r.node_id)), lastPlayers(page.items.map((r: any) => r.id))])
  return c.json({ items: page.items.map((r: any) => {
    const l = liveOf(snaps, r.node_id, r.uuid)
    return { ...serverRow(r), live: { ...l, players: l.power === 'running' ? (players.get(r.id) ?? null) : l.power === 'unknown' ? null : 0 } }
  }), next: page.next })
})

const STAGES = ['stopping', 'packing', 'sending', 'done', 'failed']

async function moveStage(s: { uuid: string; node_id: string; status: string | null }) {
  if (s.status !== 'transferring') return null
  const m = await (await daemonFor(s.node_id)).call<{ stage?: unknown; bytes?: unknown; progress?: { bytes_done?: unknown; bytes_total?: unknown } } | null>('GET', `/api/servers/${s.uuid}/transfer`, undefined, undefined, LIVE_TIMEOUT_MS).catch(() => null)
  if (!m || !STAGES.includes(String(m.stage))) return null
  const [done, total] = [Number(m.progress?.bytes_done), Number(m.progress?.bytes_total)]
  return { stage: String(m.stage), bytes: Number(m.bytes) || 0, ...(total > 0 && done >= 0 ? { pct: Math.min(99, Math.floor((done / total) * 100)) } : {}) }
}

servers.get('/admin/servers/:id', async (c) => {
  const s = await find(c)
  const [now, players, tasks, move, splits, moves] = await Promise.all([
    liveOne(s),
    lastPlayers([s.id]),
    recentWork(s.id, 5),
    moveStage(s),
    sql`select short_id as id, name from servers where parent_id = ${s.id} order by id`,
    sql`select t.id::text, f.name as "from", n.name as "to", t.started_at, t.finished_at, t.ok, t.error from server_transfers t join nodes f on f.id = t.from_node join nodes n on n.id = t.to_node where t.server_id = ${s.id} order by t.id desc limit 10`,
  ])
  const l = { ...liveOf(await snapshots([s.node_id]), s.node_id, s.uuid), power: now.power }
  return c.json({ ...serverRow(s), live: { ...l, players: l.power === 'running' ? (players.get(s.id) ?? null) : l.power === 'unknown' ? null : 0 }, nodeSays: now.says, task: tasks.find((t) => t.state === 'running') ?? null, tasks, move, splits, transfers: moves.map((m: any) => ({ id: m.id, from: m.from, to: m.to, startedAt: iso(m.started_at), finishedAt: iso(m.finished_at), ok: m.ok, error: m.error })) })
})

const limitKeys = { memoryMiB: 'memory_mib', swapMiB: 'swap_mib', diskMiB: 'disk_mib', cpuPct: 'cpu_pct', databases: 'database_limit', backups: 'backup_limit', ports: 'port_limit' } as const

servers.patch('/admin/servers/:id', async (c) => {
  requireAdmin(c)
  const s = await find(c)
  const b = await body(c)
  const name = b.name === undefined ? null : str(b.name, 'name', { min: 1, max: 64 })
  const description = b.description === undefined ? null : str(b.description, 'description', { max: 500, optional: true })
  const externalId = b.externalId === undefined ? undefined : b.externalId === null || b.externalId === '' ? null : str(b.externalId, 'externalId', { max: 191 })
  if (externalId) {
    const [taken] = await sql`select name from servers where external_id = ${externalId} and id <> ${s.id}`
    if (taken) throw bad(`${taken.name} already has that external id.`, 'externalId')
  }
  const pids = b.pids === undefined ? undefined : b.pids === null || b.pids === '' ? null : int(b.pids, 'pids', { min: 16, max: 4_194_304 })
  const ownerId = optId(b.ownerId ?? b.owner, 'ownerId')
  if (ownerId) {
    const [u] = await sql`select id from users where id = ${ownerId}`
    if (!u) throw bad('That owner was not found.', 'ownerId')
    if (ownerId !== s.owner_id) needRight(c, 'admin.servers')
  }
  const lim: Partial<Record<keyof typeof limitKeys, number>> = {}
  if (b.limits !== undefined) {
    if (!b.limits || typeof b.limits !== 'object') throw bad('limits must be an object.', 'limits')
    const l = b.limits as Record<string, unknown>
    for (const k of Object.keys(l)) if (!(k in limitKeys)) throw bad(`${k} is not a limit.`, `limits.${k}`)
    for (const k of Object.keys(limitKeys) as (keyof typeof limitKeys)[]) {
      if (l[k] === undefined) continue
      lim[k] = int(l[k], `limits.${k}`, { min: k === 'swapMiB' ? -1 : 0, max: k === 'cpuPct' ? 100_000 : 2_000_000_000 })
    }
  }
  const ioWeight = b.ioWeight === undefined ? null : int(b.ioWeight, 'ioWeight', { min: 10, max: 1000 })
  const threads = b.threads === undefined ? undefined : b.threads === null || b.threads === '' ? null : str(b.threads, 'threads', { max: 64 })
  if (threads && !/^\d+(-\d+)?(,\d+(-\d+)?)*$/.test(threads)) throw bad('threads must look like 0-3 or 0,2,4.', 'threads')
  const oomKiller = b.oomKiller === undefined ? null : bool(b.oomKiller, 'oomKiller')
  const listed = b.public === undefined ? null : bool(b.public, 'public')
  const templateId = optId(b.templateId ?? b.template, 'templateId')
  let tpl: { id: string; name: string; game: string; software: string; startup: string; images: { label: string; image: string }[] } | null = null
  if (templateId && templateId !== s.template_id) {
    const [t] = await sql`select id::text, name, game, software, startup, images from templates where id = ${templateId}`
    if (!t) throw bad('That template was not found.', 'templateId')
    tpl = { ...t, images: imageList(t.images) }
    await ensureFree(s.id)
  }
  let image: string | null = b.image === undefined ? null : str(b.image, 'image', { max: 255 })
  if (image !== null && /\s/.test(image)) throw bad('image must be a Docker image name.', 'image')
  if (tpl && image === null) image = tpl.images.some((x) => x.image === s.image) ? s.image : (tpl.images[0]?.image ?? s.image)
  const startup = b.startup === undefined ? (tpl ? tpl.startup : null) : str(b.startup, 'startup', { max: 8000 })
  const growMem = (lim.memoryMiB ?? s.memory_mib) - s.memory_mib
  const growDisk = (lim.diskMiB ?? s.disk_mib) - s.disk_mib
  if (growMem > 0 || growDisk > 0) {
    const f = await fits(s.node_id, Math.max(growMem, 0), Math.max(growDisk, 0))
    if (!f.memory) throw conflict(`${s.node_name} does not have enough memory for that.`)
    if (!f.disk) throw conflict(`${s.node_name} does not have enough disk for that.`)
  }
  if (b.force !== true) await fitsPerson(s.id, { memoryMiB: growMem, diskMiB: growDisk, cpuPct: (lim.cpuPct ?? s.cpu_pct) - s.cpu_pct })
  const runtime = lim.memoryMiB !== undefined || lim.swapMiB !== undefined || lim.diskMiB !== undefined || lim.cpuPct !== undefined || ioWeight !== null || threads !== undefined || pids !== undefined || oomKiller !== null || name !== null || tpl !== null || image !== null || startup !== null
  await sql.begin(async (tx) => {
    await tx`update servers set
      name = coalesce(${name}, name),
      description = coalesce(${description}, description),
      external_id = case when ${externalId === undefined} then external_id else ${externalId ?? null} end,
      pids_limit = case when ${pids === undefined} then pids_limit else ${pids ?? null}::int end,
      owner_id = coalesce(${ownerId}::bigint, owner_id),
      memory_mib = coalesce(${lim.memoryMiB ?? null}::int, memory_mib),
      swap_mib = coalesce(${lim.swapMiB ?? null}::int, swap_mib),
      disk_mib = coalesce(${lim.diskMiB ?? null}::int, disk_mib),
      cpu_pct = coalesce(${lim.cpuPct ?? null}::int, cpu_pct),
      database_limit = coalesce(${lim.databases ?? null}::int, database_limit),
      backup_limit = coalesce(${lim.backups ?? null}::int, backup_limit),
      port_limit = coalesce(${lim.ports ?? null}::int, port_limit),
      io_weight = coalesce(${ioWeight}::int, io_weight),
      threads = case when ${threads === undefined} then threads else ${threads ?? null} end,
      oom_killer = coalesce(${oomKiller}::boolean, oom_killer),
      image = coalesce(${image}, image),
      startup = coalesce(${startup}, startup),
      listed_public = coalesce(${listed}::boolean, listed_public),
      updated_at = now()
      where id = ${s.id}`
    if (tpl) {
      const old = await tx`select v.env, sv.value from server_variables sv join template_variables v on v.id = sv.variable_id where sv.server_id = ${s.id}`
      await tx`delete from server_variables where server_id = ${s.id}`
      const fresh = await tx`select id::text, env from template_variables where template_id = ${tpl.id}`
      for (const v of fresh) {
        const kept = old.find((o: { env: string }) => o.env === v.env)
        if (kept) await tx`insert into server_variables (server_id, variable_id, value) values (${s.id}, ${v.id}, ${kept.value})`
      }
      await tx`update servers set template_id = ${tpl.id}, game = ${tpl.game}, software = ${tpl.software} where id = ${s.id}`
    }
    if (ownerId && ownerId !== s.owner_id) await tx`delete from server_members where server_id = ${s.id} and user_id = ${ownerId}`
    const [after] = await tx`select name, owner_id::text, memory_mib, swap_mib, disk_mib, cpu_pct, database_limit, backup_limit, port_limit, io_weight, threads, oom_killer, template_id::text, image, startup, listed_public, description, external_id, pids_limit from servers where id = ${s.id}`
    await audit(c, 'servers.update', s.short_id, { name: s.name, owner_id: s.owner_id, memory_mib: s.memory_mib, swap_mib: s.swap_mib, disk_mib: s.disk_mib, cpu_pct: s.cpu_pct, database_limit: s.database_limit, backup_limit: s.backup_limit, port_limit: s.port_limit, io_weight: s.io_weight, threads: s.threads, oom_killer: s.oom_killer, template_id: s.template_id, image: s.image, startup: s.startup, listed_public: s.listed_public, description: s.description, external_id: s.external_id, pids_limit: s.pids_limit }, after, tx)
  })
  if (listed !== null) forgetPublicServers()
  let synced = true
  if (runtime && s.status !== 'transferring') synced = (await sendSpec(s.id, sql, { anyError: true })).synced
  else if (runtime) {
    await queueSpec(s.id)
    synced = false
  }
  const [r] = await select(s.short_id, null, null, null, null, null, 1)
  return c.json({ ...serverRow(r), synced })
})

const secretName = /pass|secret|token|key|licen[cs]e/i
const sealed = (v: ReturnType<typeof adminView>) => (v.value && (!v.viewable || secretName.test(v.env)) ? { ...v, value: '', hidden: true } : v)

servers.get('/admin/servers/:id/variables', async (c) => {
  const s = await find(c)
  const rows = (await variables(sql, s.id, true)).map(adminView)
  return c.json({ variables: mayDo(c, 'admin.servers.edit') ? rows : rows.map(sealed) })
})

servers.put('/admin/servers/:id/variables', async (c) => {
  requireAdmin(c)
  const s = await find(c)
  const b = await body(c)
  const { changed, synced } = await changeVariables(s.id, b.variables, { admin: true })
  await audit(c, 'servers.variables', s.short_id, null, { variables: changed })
  return c.json({ variables: (await variables(sql, s.id, true)).map(adminView), synced })
})

servers.post('/admin/servers/:id/suspend', async (c) => {
  requireAdmin(c)
  const s = await find(c)
  const b = await body(c)
  const suspend = b.suspended === undefined ? true : bool(b.suspended, 'suspended')
  const reason = str(b.reason, 'reason', { max: 500, optional: true })
  if (suspend && s.status === 'suspended') throw conflict('This server is already suspended.')
  if (!suspend && s.status !== 'suspended') throw conflict('This server is not suspended.')
  if (suspend && s.status === 'transferring') throw conflict('Wait for the transfer to finish first.')
  await sql.begin(async (tx) => {
    if (suspend)
      await tx`update servers set suspended_from = case when status in ('installing', 'install_failed', 'reinstall_failed') then status end, status = 'suspended', suspended_at = now(), suspend_reason = ${reason}, updated_at = now() where id = ${s.id}`
    else await tx`update servers set status = suspended_from, suspended_from = null, suspended_at = null, suspend_reason = '', updated_at = now() where id = ${s.id}`
    await tx`insert into activity (server_id, actor_id, actor_kind, event, subject, properties) values (${s.id}, ${c.get('auth')?.user.id ?? null}, 'user', ${suspend ? 'server.suspended' : 'server.unsuspended'}, '', ${reason ? { reason } : {}})`
    await audit(c, suspend ? 'servers.suspend' : 'servers.unsuspend', s.short_id, { status: s.status }, { status: suspend ? 'suspended' : s.suspended_from, reason: reason || null }, tx)
  })
  hook(suspend ? 'server.suspended' : 'server.unsuspended', { server: s.short_id, uuid: s.uuid, name: s.name, reason: reason || null, at: new Date().toISOString() })
  if (suspend && !(await nodeCan(s.node_id, 'suspend'))) {
    try {
      await (await daemonFor(s.node_id)).call('POST', `/api/servers/${s.uuid}/power`, { action: 'kill' })
    } catch (e) {
      if (!(e instanceof ApiError)) throw e
    }
  }
  const { synced } = await sendSpec(s.id, sql, { anyError: true })
  const [r] = await select(s.short_id, null, null, null, null, null, 1)
  return c.json({ ...serverRow(r), synced })
})

servers.get('/admin/servers/:id/move-ports', async (c) => {
  const s = await find(c)
  const target = optId(c.req.query('node'), 'node')
  if (!target) throw bad('Pick a node to move the server to.', 'node')
  const wanted = optId(c.req.query('allocation'), 'allocation')
  const [main] = wanted ? [{ id: wanted }] : await sql`select id::text from allocations where node_id = ${target} and server_id is null and ${unreserved} order by (port = ${s.port ?? 0}) desc, port, id limit 1`
  return c.json(await portsAfter(s.id, target, main?.id ?? null))
})

servers.post('/admin/servers/:id/transfer', async (c) => {
  const actor = requireAdmin(c)
  const s = await find(c)
  const b = await body(c)
  const target = optId(b.node ?? b.nodeId, 'node')
  if (!target) throw bad('Pick a node to move the server to.', 'node')
  if (target === s.node_id) throw bad('The server is already on that node.', 'node')
  if (s.status) throw conflict(s.status === 'transferring' ? 'This server is already moving.' : `This server is ${s.status.replace('_', ' ')}. Sort that out before moving it.`)
  const [node] = await sql`select id::text, name, maintenance, api_url, tls_cert, token_enc is not null as linked from nodes where id = ${target}`
  if (!node) throw bad('That node was not found.', 'node')
  if (node.maintenance) throw conflict(`${node.name} is under maintenance.`)
  if (!node.api_url || !node.linked) throw conflict(`${node.name} has not finished connecting yet.`)
  if (node.tls_cert && !(await nodeCan(s.node_id, 'tls'))) throw conflict(`${node.name} only takes encrypted moves, and the daemon on ${s.node_name} is too old for that. Update ${s.node_name} first.`)
  const f = await fits(target, s.memory_mib, s.disk_mib)
  if (!f.memory) throw conflict(`${node.name} does not have enough memory for this server.`)
  if (!f.disk) throw conflict(`${node.name} does not have enough disk for this server.`)
  const wanted = optId(b.allocation ?? b.allocationId, 'allocation')
  const [alloc] = wanted
    ? await sql`select id::text, host(ip) as ip, port from allocations a where a.id = ${wanted} and a.node_id = ${target} and a.server_id is null
        and not exists (select 1 from server_transfers t where t.allocation_id = a.id and t.finished_at is null)`
    : await sql`select id::text, host(ip) as ip, port from allocations a where a.node_id = ${target} and a.server_id is null
        and not exists (select 1 from server_transfers t where t.allocation_id = a.id and t.finished_at is null)
        order by (a.port = ${s.port ?? 0}) desc, a.port, a.id limit 1`
  if (!alloc) throw conflict(wanted ? 'That allocation is not free on the target node.' : `${node.name} has no free allocations. Add some first.`)
  const ports = await portsAfter(s.id, target, alloc.id)
  const w = await claim({ server: { id: s.id }, user: { id: actor.id } }, { kind: 'transfer', subject: node.name, steps: ['move'], status: 'transferring' })
  try {
    const dest = await daemonFor(target)
    const minted = await dest.call<{ token: string; expires_at?: number }>('POST', '/api/transfers/token', { server: s.uuid })
    if (!minted?.token) throw new ApiError(502, 'daemon_error', `${node.name} did not hand out a transfer token.`)
    const transfer = await sql.begin(async (tx) => {
      const [t] = await tx`insert into server_transfers (server_id, from_node, to_node, allocation_id, started_by) values (${s.id}, ${s.node_id}, ${target}, ${alloc.id}, ${actor.id}) returning id::text`
      await audit(c, 'servers.transfer', s.short_id, { node: s.node_id, nodeName: s.node_name }, { node: target, nodeName: node.name, allocation: `${alloc.ip}:${alloc.port}` }, tx)
      return t.id as string
    })
    try {
      const source = await daemonFor(s.node_id)
      await source.call('POST', `/api/servers/${s.uuid}/transfer`, { url: placeOf(node.api_url, node.tls_cert).url, token: minted.token, delete_after: true, ...(node.tls_cert ? { fingerprint: fingerprintOf(node.tls_cert) } : {}) })
    } catch (e) {
      await sql`update server_transfers set finished_at = now(), ok = false, error = ${e instanceof Error ? e.message : 'The source node did not start the transfer.'} where id = ${transfer}`
      throw e
    }
    return c.json({ id: transfer, task: w.id, server: s.short_id, from: { id: s.node_id, name: s.node_name }, to: { id: target, name: node.name }, allocation: { id: alloc.id, ip: alloc.ip, port: alloc.port }, ports, status: 'transferring' }, 202)
  } catch (e) {
    await w.drop()
    throw e
  }
})
