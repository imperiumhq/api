import { Hono } from 'hono'
import { admin as requireAdmin } from '../../lib/auth'
import { hash, token } from '../../lib/crypto'
import { sql } from '../../lib/db'
import { ApiError, bad, body, bool, conflict, int, notFound, str } from '../../lib/http'
import { ONLINE, ip, parsePorts, usage } from '../../lib/nodes'
import { httpUrl, panelUrl } from '../../lib/settings'
import { daemonFor } from '../../daemon/client'
import { LIVE_TIMEOUT_MS } from '../../lib/server-view'
import { audit, idParam, iso, isObj, list, optId } from './common'

export const nodes = new Hono()

const nodeRow = (n: any, u?: { memory: number; disk: number; servers: number }, a?: { total: number; used: number }) => ({
  id: n.id,
  uuid: n.uuid,
  name: n.name,
  fqdn: n.fqdn,
  location: n.location_id ? { id: n.location_id, short: n.location_short, name: n.location_name } : null,
  public: n.public,
  maintenance: n.maintenance,
  status: n.maintenance ? 'maintenance' : !n.linked ? 'unlinked' : n.online ? 'online' : 'offline',
  online: !!n.online,
  linked: !!n.linked,
  apiUrl: n.api_url,
  version: n.daemon_version,
  lastSeenAt: iso(n.last_seen_at),
  memoryMiB: Number(n.memory_mib),
  memoryOver: n.memory_over,
  diskMiB: Number(n.disk_mib),
  diskOver: n.disk_over,
  cpuThreads: n.cpu_threads,
  used: { memoryMiB: u?.memory ?? 0, diskMiB: u?.disk ?? 0 },
  servers: u?.servers ?? 0,
  allocations: a ?? { total: 0, used: 0 },
  createdAt: iso(n.created_at),
})

const select = (id: string | null) => sql`
  select n.id::text, n.uuid::text, n.name, n.fqdn, n.location_id::text, l.short as location_short, l.name as location_name, n.public, n.maintenance,
    n.token_enc is not null as linked, n.api_url, n.daemon_version, n.last_seen_at, n.last_seen_at > now() - ${ONLINE}::interval as online,
    n.memory_mib, n.memory_over, n.disk_mib, n.disk_over, n.cpu_threads, n.facts, n.created_at
  from nodes n left join locations l on l.id = n.location_id
  where (${id}::bigint is null or n.id = ${id}::bigint) order by n.name`

async function allocCounts(id: string | null) {
  const rows = await sql`select node_id::text, count(*)::int as total, count(server_id)::int as used from allocations where (${id}::bigint is null or node_id = ${id}::bigint) group by node_id`
  return new Map<string, { total: number; used: number }>(rows.map((r: any) => [r.node_id, { total: r.total, used: r.used }]))
}

async function one(id: string) {
  const [[n], used, allocs] = await Promise.all([select(id), usage(sql, id), allocCounts(id)])
  if (!n) throw notFound('Node')
  return nodeRow(n, used.get(id), allocs.get(id))
}

nodes.get('/admin/nodes', async (c) => {
  const [rows, used, allocs] = await Promise.all([select(null), usage(), allocCounts(null)])
  return c.json(rows.map((n: any) => nodeRow(n, used.get(n.id), allocs.get(n.id))))
})

type NodeInput = { name?: string; fqdn?: string; locationId?: string | null; memoryMiB?: number; diskMiB?: number; memoryOver?: number; diskOver?: number; public?: boolean; maintenance?: boolean; apiUrl?: string | null; cpuThreads?: number | null }

async function nodeInput(b: Record<string, unknown>, creating: boolean): Promise<NodeInput> {
  const out: NodeInput = {}
  if (creating || b.name !== undefined) out.name = str(b.name, 'name', { min: 1, max: 64 })
  if (creating || b.fqdn !== undefined) {
    out.fqdn = str(b.fqdn, 'fqdn', { max: 253 }).toLowerCase()
    if (!/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(out.fqdn) && !/^[0-9.]+$|:/.test(out.fqdn)) throw bad('fqdn must be a host name like node1.example.com, or an IP address.', 'fqdn')
  }
  if (b.locationId !== undefined || b.location !== undefined) {
    out.locationId = optId(b.locationId ?? b.location, 'locationId')
    if (out.locationId) {
      const [l] = await sql`select id from locations where id = ${out.locationId}`
      if (!l) throw bad('That location was not found.', 'locationId')
    }
  }
  if (creating || b.memoryMiB !== undefined) out.memoryMiB = int(b.memoryMiB, 'memoryMiB', { min: 0, max: 1_000_000_000 })
  if (creating || b.diskMiB !== undefined) out.diskMiB = int(b.diskMiB, 'diskMiB', { min: 0, max: 1_000_000_000_000 })
  if (b.memoryOver !== undefined) out.memoryOver = int(b.memoryOver, 'memoryOver', { min: -1, max: 1000 })
  if (b.diskOver !== undefined) out.diskOver = int(b.diskOver, 'diskOver', { min: -1, max: 1000 })
  if (b.public !== undefined) out.public = bool(b.public, 'public')
  if (b.maintenance !== undefined) out.maintenance = bool(b.maintenance, 'maintenance')
  if (b.cpuThreads !== undefined) out.cpuThreads = b.cpuThreads === null ? null : int(b.cpuThreads, 'cpuThreads', { min: 1, max: 4096 })
  if (b.apiUrl !== undefined) {
    if (b.apiUrl === null || b.apiUrl === '') out.apiUrl = null
    else {
      const u = str(b.apiUrl, 'apiUrl', { max: 255 })
      if (!httpUrl(u)) throw bad('apiUrl must be a full http or https address.', 'apiUrl')
      out.apiUrl = u.replace(/\/+$/, '')
    }
  }
  return out
}

const plain = (n: ReturnType<typeof nodeRow>) => ({ name: n.name, fqdn: n.fqdn, location: n.location?.id ?? null, public: n.public, maintenance: n.maintenance, memoryMiB: n.memoryMiB, memoryOver: n.memoryOver, diskMiB: n.diskMiB, diskOver: n.diskOver, apiUrl: n.apiUrl })

nodes.post('/admin/nodes', async (c) => {
  requireAdmin(c)
  const i = await nodeInput(await body(c), true)
  const [dupe] = await sql`select 1 from nodes where name = ${i.name!}`
  if (dupe) throw conflict('A node with that name already exists.')
  const id = await sql.begin(async (tx) => {
    const [n] = await tx`insert into nodes (name, fqdn, location_id, memory_mib, disk_mib, memory_over, disk_over, public, maintenance, api_url, cpu_threads)
      values (${i.name!}, ${i.fqdn!}, ${i.locationId ?? null}, ${i.memoryMiB!}, ${i.diskMiB!}, ${i.memoryOver ?? 0}, ${i.diskOver ?? 0}, ${i.public ?? true}, ${i.maintenance ?? false}, ${i.apiUrl ?? null}, ${i.cpuThreads ?? null})
      returning id::text`
    await audit(c, 'nodes.create', i.name!, null, i, tx)
    return n.id as string
  })
  return c.json(await one(id), 201)
})

nodes.post('/admin/nodes/enrol-token', async (c) => {
  const actor = requireAdmin(c)
  const b = await body(c)
  const nodeId = optId(b.node ?? b.nodeId, 'node')
  let name = ''
  if (nodeId) {
    const [n] = await sql`select name from nodes where id = ${nodeId}`
    if (!n) throw bad('That node was not found.', 'node')
    name = n.name
  }
  const t = token()
  const [row] = await sql`insert into node_enrol_tokens (token_hash, node_id, created_by, expires_at) values (${hash(t)}, ${nodeId}, ${actor.id}, now() + interval '1 hour') returning expires_at`
  await audit(c, 'nodes.enrol_token', name || 'new node', null, { node: nodeId, expiresAt: iso(row.expires_at) })
  const panel = await panelUrl(new URL(c.req.url).origin)
  return c.json({ token: t, expiresAt: iso(row.expires_at), node: nodeId, command: `curl -fsSL rcon.sh | sudo sh -s -- --token=${t} --panel=${panel}` }, 201)
})

nodes.get('/admin/nodes/:node', async (c) => {
  const id = idParam(c, 'node', 'Node')
  const [n, ports] = await Promise.all([
    one(id),
    sql`
    select a.id::text, host(a.ip) as ip, a.alias, a.port, a.server_id::text, s.short_id, s.name as server_name, a.note
    from allocations a left join servers s on s.id = a.server_id where a.node_id = ${id} order by a.ip, a.port`,
  ])
  let system: unknown = null
  let status = n.status
  if (n.linked && !n.maintenance) {
    try {
      system = await (await daemonFor(id)).call('GET', '/api/system', undefined, undefined, LIVE_TIMEOUT_MS)
      status = 'online'
    } catch (e) {
      if (!(e instanceof ApiError)) throw e
      status = 'offline'
    }
  }
  return c.json({
    ...n,
    status,
    online: status === 'online',
    system,
    allocationList: ports.map((a: any) => ({ id: a.id, ip: a.ip, alias: a.alias, port: a.port, note: a.note, server: a.server_id ? { id: a.short_id, name: a.server_name } : null })),
  })
})

nodes.patch('/admin/nodes/:node', async (c) => {
  requireAdmin(c)
  const id = idParam(c, 'node', 'Node')
  const before = await one(id)
  const i = await nodeInput(await body(c), false)
  if (i.name && i.name !== before.name) {
    const [dupe] = await sql`select 1 from nodes where name = ${i.name} and id <> ${id}`
    if (dupe) throw conflict('A node with that name already exists.')
  }
  await sql.begin(async (tx) => {
    await tx`update nodes set
      name = coalesce(${i.name ?? null}, name),
      fqdn = coalesce(${i.fqdn ?? null}, fqdn),
      location_id = case when ${i.locationId === undefined} then location_id else ${i.locationId ?? null}::bigint end,
      memory_mib = coalesce(${i.memoryMiB ?? null}::bigint, memory_mib),
      disk_mib = coalesce(${i.diskMiB ?? null}::bigint, disk_mib),
      memory_over = coalesce(${i.memoryOver ?? null}::int, memory_over),
      disk_over = coalesce(${i.diskOver ?? null}::int, disk_over),
      public = coalesce(${i.public ?? null}::boolean, public),
      maintenance = coalesce(${i.maintenance ?? null}::boolean, maintenance),
      cpu_threads = case when ${i.cpuThreads === undefined} then cpu_threads else ${i.cpuThreads ?? null}::int end,
      api_url = case when ${i.apiUrl === undefined} then api_url else ${i.apiUrl ?? null} end
      where id = ${id}`
    const action = i.maintenance === true && !before.maintenance ? 'nodes.maintenance_on' : i.maintenance === false && before.maintenance ? 'nodes.maintenance_off' : 'nodes.update'
    const { locationId, ...rest } = i
    await audit(c, action, before.name, plain(before), { ...plain(before), ...rest, ...(locationId !== undefined ? { location: locationId } : {}) }, tx)
  })
  return c.json(await one(id))
})

nodes.delete('/admin/nodes/:node', async (c) => {
  requireAdmin(c)
  const id = idParam(c, 'node', 'Node')
  const n = await one(id)
  if (n.servers > 0) throw conflict(`${n.name} still has ${n.servers} server${n.servers === 1 ? '' : 's'}. Move or delete ${n.servers === 1 ? 'it' : 'them'} first.`)
  const [moving] = await sql`select 1 from server_transfers where (from_node = ${id} or to_node = ${id}) and finished_at is null limit 1`
  if (moving) throw conflict(`A server is moving to or from ${n.name}. Wait for it to finish.`)
  const force = c.req.query('force') === '1'
  const [{ only }] = await sql`select count(*)::int as only from backups where node_id = ${id} and on_node and ok and upload_state is distinct from 'stored'`
  if (only > 0 && !force) throw new ApiError(409, 'only_backups', `${only} backup${only === 1 ? ' of a server that moved away is' : 's of servers that moved away are'} only on ${n.name}. Send ${only === 1 ? 'it' : 'them'} to backup storage first, or remove the node anyway and lose ${only === 1 ? 'it' : 'them'}.`)
  await sql.begin(async (tx) => {
    await tx`delete from nodes where id = ${id}`
    await audit(c, 'nodes.delete', n.name, plain(n), null, tx)
  })
  return c.body(null, 204)
})

nodes.post('/admin/nodes/:node/allocations', async (c) => {
  requireAdmin(c)
  const id = idParam(c, 'node', 'Node')
  const n = await one(id)
  const b = await body(c)
  const addr = ip(b.ip)
  const ports = parsePorts(b.ports)
  const alias = b.alias === undefined || b.alias === null || b.alias === '' ? null : str(b.alias, 'alias', { max: 253 })
  const added = await sql.begin(async (tx) => {
    const rows = await tx`insert into allocations (node_id, ip, port, alias) select ${id}, ${addr}::inet, p, ${alias} from unnest(${ports}::int[]) as p on conflict (node_id, ip, port) do nothing returning id`
    await audit(c, 'nodes.allocations_add', n.name, null, { ip: addr, ports: b.ports, alias, added: rows.length }, tx)
    return rows.length as number
  })
  return c.json({ added, skipped: ports.length - added }, 201)
})

nodes.patch('/admin/nodes/:node/allocations/:allocation', async (c) => {
  requireAdmin(c)
  const id = idParam(c, 'node', 'Node')
  const aid = idParam(c, 'allocation', 'Allocation')
  const [a] = await sql`select a.id::text, host(a.ip) as ip, a.port, a.alias, a.note, n.name as node_name from allocations a join nodes n on n.id = a.node_id where a.id = ${aid} and a.node_id = ${id}`
  if (!a) throw notFound('Allocation')
  const b = await body(c)
  if (b.alias === undefined && b.note === undefined) throw bad('Send alias or note.', 'alias')
  const alias = b.alias === undefined ? a.alias : b.alias === null || b.alias === '' ? null : str(b.alias, 'alias', { max: 253 })
  if (alias && !/^[A-Za-z0-9.:\-\[\]]+$/.test(alias)) throw bad('alias must be a host name or IP address.', 'alias')
  const note = b.note === undefined ? a.note : str(b.note, 'note', { max: 255, optional: true })
  const [r] = await sql.begin(async (tx) => {
    const rows = await tx`update allocations set alias = ${alias}, note = ${note} where id = ${aid} returning id::text, host(ip) as ip, alias, port, note`
    await audit(c, 'nodes.allocations_update', a.node_name, { ip: a.ip, port: a.port, alias: a.alias, note: a.note }, { ip: a.ip, port: a.port, alias, note }, tx)
    return rows
  })
  return c.json({ id: r.id, ip: r.ip, alias: r.alias, port: r.port, note: r.note })
})

nodes.delete('/admin/nodes/:node/allocations/:allocation', async (c) => {
  requireAdmin(c)
  const id = idParam(c, 'node', 'Node')
  const aid = idParam(c, 'allocation', 'Allocation')
  const [a] = await sql`select a.id::text, host(a.ip) as ip, a.port, a.server_id::text, n.name as node_name,
      exists (select 1 from extra_ports e where e.allocation_id = a.id) as extra,
      exists (select 1 from server_transfers t where t.allocation_id = a.id and t.finished_at is null) as reserved
    from allocations a join nodes n on n.id = a.node_id where a.id = ${aid} and a.node_id = ${id}`
  if (!a) throw notFound('Allocation')
  if (a.server_id || a.extra) throw conflict('That allocation is in use by a server. Free it first.')
  if (a.reserved) throw conflict('That allocation is held for a server that is moving here.')
  await sql.begin(async (tx) => {
    await tx`delete from allocations where id = ${aid}`
    await audit(c, 'nodes.allocations_delete', a.node_name, { ip: a.ip, port: a.port }, null, tx)
  })
  return c.body(null, 204)
})

const locRow = (l: any) => ({ id: l.id, short: l.short, name: l.name, country: l.country, note: l.note, nodes: l.nodes })

const locations = () => sql`select l.id::text, l.short, l.name, l.country, l.note, (select count(*)::int from nodes n where n.location_id = l.id) as nodes from locations l order by l.name`

nodes.get('/admin/locations', async (c) => c.json((await locations()).map(locRow)))

nodes.put('/admin/locations', async (c) => {
  requireAdmin(c)
  const b = await body(c)
  const items = list(Array.isArray(b) ? b : b.locations, 'locations')
  const seen = new Set<string>()
  const input = items.map((x, i) => {
    if (!isObj(x)) throw bad(`Location ${i + 1} must be an object.`, `locations.${i}`)
    const short = str(x.short, `locations.${i}.short`, { min: 1, max: 32 }).toLowerCase()
    if (!/^[a-z0-9][a-z0-9-]*$/.test(short)) throw bad(`${short} must be lowercase letters, numbers and dashes.`, `locations.${i}.short`)
    if (seen.has(short)) throw bad(`${short} is listed twice.`, `locations.${i}.short`)
    seen.add(short)
    return {
      id: optId(x.id, `locations.${i}.id`),
      short,
      name: str(x.name, `locations.${i}.name`, { min: 1, max: 64 }),
      country: str(x.country, `locations.${i}.country`, { max: 64, optional: true }),
      note: str(x.note, `locations.${i}.note`, { max: 255, optional: true }),
    }
  })
  const before = (await locations()).map(locRow)
  const keep = input.map((l) => l.id).filter(Boolean) as string[]
  for (const id of keep) if (!before.some((l: { id: string }) => l.id === id)) throw bad(`Location ${id} was not found.`, 'locations')
  const gone = before.filter((l: { id: string }) => !keep.includes(l.id))
  const busy = gone.find((l: { nodes: number }) => l.nodes > 0)
  if (busy) throw conflict(`${busy.name} still has ${busy.nodes} node${busy.nodes === 1 ? '' : 's'}. Move them first.`)
  await sql.begin(async (tx) => {
    if (gone.length) await tx`delete from locations where id::text = any(${gone.map((l: { id: string }) => l.id)})`
    for (const l of input) if (l.id) await tx`update locations set short = ${'~' + l.id} where id = ${l.id}`
    for (const l of input) {
      if (l.id) await tx`update locations set short = ${l.short}, name = ${l.name}, country = ${l.country}, note = ${l.note} where id = ${l.id}`
      else await tx`insert into locations (short, name, country, note) values (${l.short}, ${l.name}, ${l.country}, ${l.note})`
    }
    await audit(c, 'locations.replace', '', before, input, tx)
  })
  return c.json((await locations()).map(locRow))
})
