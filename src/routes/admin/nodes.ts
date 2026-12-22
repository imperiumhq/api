import { isIP } from 'node:net'
import { Hono, type Context } from 'hono'
import { admin as requireAdmin } from '../../lib/auth'
import { sql, type Sql } from '../../lib/db'
import { ApiError, bad, body, bool, conflict, forbidden, int, notFound, str } from '../../lib/http'
import { ONLINE, ip, newEnrolToken, parsePorts, unreserved, usage } from '../../lib/nodes'
import { featuresOf, nodeCan } from '../../lib/node-features'
import { privateIp } from '../../lib/remote'
import { httpUrl, panelUrl } from '../../lib/settings'
import { actsAsAdmin } from '../../lib/scopes'
import { provenAt } from '../../daemon/address'
import { daemonFor } from '../../daemon/client'
import { isDemo } from '../../demo/mode'
import { connectionOf, fingerprintOf, openPanel } from '../../daemon/place'
import { changeKey, forgetSecure, takeOffered, troubleOf } from '../../daemon/secure'
import { LIVE_TIMEOUT_MS } from '../../lib/server-view'
import { deliverSpecs, queueSpecs } from '../../lib/spec'
import { audit, idParam, iso, isObj, list, optId } from './common'
import { confirmOptions, confirmed } from './confirm'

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
  sftpPort: n.sftp_port,
  sftp: isObj(n.facts?.sftp) ? { enabled: n.facts.sftp.enabled !== false, port: n.sftp_port ?? n.facts.sftp.port ?? 2022, fingerprint: n.facts.sftp.fingerprint ?? null, passwords: n.facts.sftp.passwords ?? null } : null,
  host: isObj(n.facts?.host) ? n.facts.host : null,
  reported: isObj(n.facts?.reported) ? n.facts.reported : null,
  containerRuntime: typeof n.facts?.containerRuntime === 'boolean' ? n.facts.containerRuntime : null,
  features: featuresOf(n.facts) ?? [],
  offlineSince: iso(n.offline_since),
  waiting: n.waiting ?? 0,
  insecure: !n.tls_cert && plainHttp(n.api_url),
  connection: connection(n),
  createdAt: iso(n.created_at),
})

function connection(n: any) {
  const state = connectionOf(n.api_url, n.tls_cert)
  if (!state || !n.linked || isDemo()) return null
  const why = state === 'encrypted' ? pinnedWhy(n) : state === 'open' ? openWhy(n) : null
  return {
    state,
    why,
    offered: n.tls_offered ? { fingerprint: fingerprintOf(n.tls_offered), at: iso(n.tls_offered_at) } : null,
    proven: state === 'open' && n.tls_seen_at !== null,
    plainAllowed: n.plain_allowed === true,
    keyFixed: n.key_fixed === true,
    fingerprint: n.tls_cert ? fingerprintOf(n.tls_cert) : null,
    since: iso(n.encrypted_at),
    keyChangedAt: iso(n.key_changed_at),
  }
}

const pinnedWhy = (n: any) => (n.tls_offered ? 'offered' : troubleOf(n.id) === 'certificate' ? 'certificate' : null)

function openWhy(n: any) {
  const trouble = troubleOf(n.id)
  if (trouble === 'changed_answer') return trouble
  if (n.tls_seen_at) return trouble === 'no_answer' ? trouble : 'blocked'
  if (!featuresOf(n.facts)?.includes('tls')) return trouble ?? 'old_daemon'
  return trouble === 'old_daemon' ? 'hidden' : (trouble ?? 'soon')
}

function plainHttp(url: string | null) {
  if (!url) return false
  try {
    const u = new URL(url)
    const host = u.hostname.replace(/^\[|\]$/g, '')
    return u.protocol === 'http:' && host !== 'localhost' && !(isIP(host) && privateIp(host)) && (isIP(host) > 0 || host.includes('.'))
  } catch {
    return false
  }
}

const select = (id: string | null) => sql`
  select n.id::text, n.uuid::text, n.name, n.fqdn, n.location_id::text, l.short as location_short, l.name as location_name, n.public, n.maintenance,
    n.token_enc is not null as linked, n.api_url, n.daemon_version, n.last_seen_at, n.last_seen_at > now() - ${ONLINE}::interval as online,
    n.memory_mib, n.memory_over, n.disk_mib, n.disk_over, n.cpu_threads, n.facts, n.created_at, n.sftp_port, n.offline_since, n.tls_cert, n.encrypted_at, n.key_changed_at, n.tls_seen_at, n.plain_allowed, n.tls_offered, n.tls_offered_at, n.key_fixed,
    ((select count(*) from servers s where s.node_id = n.id and s.spec_dirty_at is not null) + (select count(*) from node_removals x where x.node_id = n.id))::int as waiting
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

type NodeInput = { name?: string; fqdn?: string; locationId?: string | null; memoryMiB?: number; diskMiB?: number; memoryOver?: number; diskOver?: number; public?: boolean; maintenance?: boolean; apiUrl?: string | null; cpuThreads?: number | null; sftpPort?: number | null }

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
  if (b.sftpPort !== undefined) out.sftpPort = b.sftpPort === null || b.sftpPort === '' ? null : int(b.sftpPort, 'sftpPort', { min: 1, max: 65535 })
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

const plain = (n: ReturnType<typeof nodeRow>) => ({ name: n.name, fqdn: n.fqdn, location: n.location?.id ?? null, public: n.public, maintenance: n.maintenance, memoryMiB: n.memoryMiB, memoryOver: n.memoryOver, diskMiB: n.diskMiB, diskOver: n.diskOver, apiUrl: n.apiUrl, sftpPort: n.sftpPort })

nodes.post('/admin/nodes', async (c) => {
  requireAdmin(c)
  const i = await nodeInput(await body(c), true)
  const [dupe] = await sql`select 1 from nodes where name = ${i.name!}`
  if (dupe) throw conflict('A node with that name already exists.')
  const id = await sql.begin(async (tx) => {
    const [n] = await tx`insert into nodes (name, fqdn, location_id, memory_mib, disk_mib, memory_over, disk_over, public, maintenance, api_url, cpu_threads, sftp_port)
      values (${i.name!}, ${i.fqdn!}, ${i.locationId ?? null}, ${i.memoryMiB!}, ${i.diskMiB!}, ${i.memoryOver ?? 0}, ${i.diskOver ?? 0}, ${i.public ?? true}, ${i.maintenance ?? false}, ${i.apiUrl ?? null}, ${i.cpuThreads ?? null}, ${i.sftpPort ?? null})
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
    const [n] = await sql`select name, token_enc is not null or exists (select 1 from servers where node_id = nodes.id) as used from nodes where id = ${nodeId}`
    if (!n) throw bad('That node was not found.', 'node')
    if (n.used && !actsAsAdmin(c.get('auth')!)) throw forbidden('Only full admins can connect another machine as this node.')
    name = n.name
  }
  const { token: t, expiresAt } = await newEnrolToken(nodeId, actor.id)
  await audit(c, 'nodes.enrol_token', name || 'new node', null, { node: nodeId, expiresAt: iso(expiresAt) })
  const panel = await panelUrl(new URL(c.req.url).origin)
  return c.json({ token: t, expiresAt: iso(expiresAt), node: nodeId, panelOpen: openPanel(panel), command: `curl -fsSL https://rcon.sh | sudo sh -s -- --token=${t} --panel=${panel}` }, 201)
})

nodes.post('/admin/nodes/confirm', async (c) => c.json(await confirmOptions(c, 'nodes')))

nodes.get('/admin/nodes/:node', async (c) => {
  const id = idParam(c, 'node', 'Node')
  const [n, ports] = await Promise.all([
    one(id),
    sql`
    select a.id::text, host(a.ip) as ip, a.alias, a.port, a.server_id::text, s.short_id, s.name as server_name, a.note, a.dedicated, s.allocation_id = a.id as main, e.variable, exists (select 1 from server_transfers t where t.allocation_id = a.id and t.finished_at is null) as reserved
    from allocations a left join servers s on s.id = a.server_id left join extra_ports e on e.allocation_id = a.id and e.server_id = a.server_id where a.node_id = ${id} order by a.ip, a.port`,
  ])
  let system: unknown = null
  let status = n.status
  if (n.linked) {
    try {
      system = await (await daemonFor(id)).call('GET', '/api/system', undefined, undefined, LIVE_TIMEOUT_MS)
      status = n.maintenance ? 'maintenance' : 'online'
    } catch (e) {
      if (!(e instanceof ApiError)) throw e
      status = 'offline'
    }
  }
  return c.json({
    ...n,
    panelOpen: openPanel(await panelUrl(new URL(c.req.url).origin)),
    status,
    online: !!system,
    system,
    allocationList: ports.map((a: any) => ({ id: a.id, ip: a.ip, alias: a.alias, port: a.port, note: a.note, dedicated: a.dedicated, reserved: a.reserved, server: a.server_id ? { id: a.short_id, name: a.server_name, main: !!a.main, variable: a.variable } : null })),
  })
})

async function newAddress(c: Context, id: string, b: Record<string, unknown>, i: NodeInput) {
  if (i.apiUrl === undefined) return null
  const [n] = await sql`select api_url, tls_cert, token_enc, token_next_enc from nodes where id = ${id}`
  if (!n) throw notFound('Node')
  if (!n.token_enc || n.api_url === i.apiUrl) return null
  if (!actsAsAdmin(c.get('auth')!)) throw forbidden('Only full admins can change the address of a connected node.')
  await confirmed(c, b, 'nodes')
  const at = i.apiUrl === null ? { url: null, cert: n.tls_cert as string | null } : await provenAt(n, i.apiUrl)
  i.apiUrl = at.url
  return { cert: at.cert, was: n.api_url as string | null, wasCert: n.tls_cert as string | null, key: new Uint8Array(n.token_enc) }
}

nodes.patch('/admin/nodes/:node', async (c) => {
  requireAdmin(c)
  const id = idParam(c, 'node', 'Node')
  const before = await one(id)
  const b = await body(c)
  const i = await nodeInput(b, false)
  if (i.apiUrl && before.connection?.state === 'encrypted') i.apiUrl = i.apiUrl.replace(/^http:/i, 'https:')
  if (i.name && i.name !== before.name) {
    const [dupe] = await sql`select 1 from nodes where name = ${i.name} and id <> ${id}`
    if (dupe) throw conflict('A node with that name already exists.')
  }
  const moved = await newAddress(c, id, b, i)
  await sql.begin(async (tx) => {
    if (i.apiUrl !== undefined) {
      const [now] = await tx`select api_url, tls_cert, token_enc from nodes where id = ${id} for update`
      if (!now) throw notFound('Node')
      const same = moved ? now.api_url === moved.was && now.tls_cert === moved.wasCert && !!now.token_enc && Buffer.from(now.token_enc).equals(moved.key) : !now.token_enc || now.api_url === i.apiUrl
      if (!same) throw conflict('The connection to this node changed in the meantime. Look at it again.')
      if (moved && moved.cert !== moved.wasCert) await tx`update nodes set tls_cert = ${moved.cert}, encrypted_at = now(), tls_seen_at = coalesce(tls_seen_at, now()) where id = ${id}`
      if (moved) await tx`update nodes set tls_offered = null, tls_offered_at = null where id = ${id}`
    }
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
      sftp_port = case when ${i.sftpPort === undefined} then sftp_port else ${i.sftpPort ?? null}::int end,
      api_url = case when ${i.apiUrl === undefined} then api_url else ${i.apiUrl ?? null} end
      where id = ${id}`
    const action = i.maintenance === true && !before.maintenance ? 'nodes.maintenance_on' : i.maintenance === false && before.maintenance ? 'nodes.maintenance_off' : 'nodes.update'
    const { locationId, ...rest } = i
    await audit(c, action, before.name, plain(before), { ...plain(before), ...rest, ...(locationId !== undefined ? { location: locationId } : {}) }, tx)
  })
  if (moved) forgetSecure(id)
  return c.json(await one(id))
})

async function noHostsOnly(db: Sql, kind: 'node' | 'location', places: { id: string; name: string }[]) {
  const ids = sql.array(places.map((p) => p.id), 'INT8')
  const rows = (await db`select name, node_id::text, location_id::text from database_hosts where ${kind === 'node' ? sql`node_id = any(${ids})` : sql`location_id = any(${ids})`} order by name for update`) as { name: string; node_id: string | null; location_id: string | null }[]
  if (!rows.length) return
  const at = kind === 'node' ? rows[0]!.node_id : rows[0]!.location_id
  const one = rows.length === 1
  throw new ApiError(409, 'database_hosts', `${one ? 'The database host' : 'The database hosts'} ${rows.map((r) => r.name).join(', ')} only ${one ? 'serves' : 'serve'} ${places.find((p) => p.id === at)?.name ?? 'this place'}. Give ${one ? 'it' : 'them'} another place or remove ${one ? 'it' : 'them'} first, or every node could use ${one ? 'it' : 'them'}.`)
}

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
    await noHostsOnly(tx as unknown as Sql, 'node', [n])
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
  const alias = aliasOf(b.alias ?? null)
  const dedicated = b.dedicated === undefined ? false : bool(b.dedicated, 'dedicated')
  const added = await sql.begin(async (tx) => {
    const rows = await tx`insert into allocations (node_id, ip, port, alias, dedicated) select ${id}, ${addr}::inet, p, ${alias}, ${dedicated} from unnest(${ports}::int[]) as p on conflict (node_id, ip, port) do nothing returning id`
    await audit(c, 'nodes.allocations_add', n.name, null, { ip: addr, ports: b.ports, alias, added: rows.length }, tx)
    return rows.length as number
  })
  return c.json({ added, skipped: ports.length - added }, 201)
})

const aliasOf = (v: unknown) => {
  const alias = v === null || v === '' ? null : str(v, 'alias', { max: 253 })
  if (alias && !/^[A-Za-z0-9.:\-\[\]]+$/.test(alias)) throw bad('alias must be a host name or IP address.', 'alias')
  return alias
}

nodes.patch('/admin/nodes/:node/allocations', async (c) => {
  requireAdmin(c)
  const id = idParam(c, 'node', 'Node')
  const n = await one(id)
  const b = await body(c)
  const ids = list(b.ids, 'ids').map((x) => optId(x, 'ids')).filter((x): x is string => !!x)
  if (!ids.length || ids.length > 5000) throw bad('Pick 1 to 5000 ports at a time.', 'ids')
  if (b.alias === undefined && b.note === undefined && b.dedicated === undefined) throw bad('Send alias, note or dedicated.', 'alias')
  const alias = b.alias === undefined ? undefined : aliasOf(b.alias)
  const note = b.note === undefined ? null : str(b.note, 'note', { max: 255, optional: true })
  const dedicated = b.dedicated === undefined ? null : bool(b.dedicated, 'dedicated')
  const changed = await sql.begin(async (tx) => {
    const rows = await tx`update allocations set alias = case when ${alias === undefined} then alias else ${alias ?? null} end, note = coalesce(${note}, note), dedicated = coalesce(${dedicated}::boolean, dedicated)
      where node_id = ${id} and id = any(${sql.array(ids, 'INT8')}) returning id`
    await audit(c, 'nodes.allocations_update', n.name, null, { ports: rows.length, ...(alias === undefined ? {} : { alias }), ...(note === null ? {} : { note }), ...(dedicated === null ? {} : { dedicated }) }, tx as unknown as Sql)
    return rows.length as number
  })
  return c.json({ changed })
})

nodes.patch('/admin/nodes/:node/allocations/:allocation', async (c) => {
  requireAdmin(c)
  const id = idParam(c, 'node', 'Node')
  const aid = idParam(c, 'allocation', 'Allocation')
  const [a] = await sql`select a.id::text, host(a.ip) as ip, a.port, a.alias, a.note, a.dedicated, n.name as node_name from allocations a join nodes n on n.id = a.node_id where a.id = ${aid} and a.node_id = ${id}`
  if (!a) throw notFound('Allocation')
  const b = await body(c)
  if (b.alias === undefined && b.note === undefined && b.dedicated === undefined) throw bad('Send alias, note or dedicated.', 'alias')
  const alias = b.alias === undefined ? a.alias : aliasOf(b.alias)
  const note = b.note === undefined ? a.note : str(b.note, 'note', { max: 255, optional: true })
  const dedicated = b.dedicated === undefined ? a.dedicated : bool(b.dedicated, 'dedicated')
  const [r] = await sql.begin(async (tx) => {
    const rows = await tx`update allocations set alias = ${alias}, note = ${note}, dedicated = ${dedicated} where id = ${aid} returning id::text, host(ip) as ip, alias, port, note, dedicated`
    await audit(c, 'nodes.allocations_update', a.node_name, { ip: a.ip, port: a.port, alias: a.alias, note: a.note }, { ip: a.ip, port: a.port, alias, note }, tx)
    return rows
  })
  return c.json({ id: r.id, ip: r.ip, alias: r.alias, port: r.port, note: r.note, dedicated: r.dedicated })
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

nodes.post('/admin/nodes/:node/allocations/remove', async (c) => {
  requireAdmin(c)
  const id = idParam(c, 'node', 'Node')
  const n = await one(id)
  const b = await body(c)
  const ids = b.ids === undefined ? null : list(b.ids, 'ids').map((x) => optId(x, 'ids')).filter((x): x is string => !!x)
  const ports = b.ports === undefined ? null : parsePorts(b.ports)
  if (!ids && !ports) throw bad('Send ids or ports.', 'ids')
  if (ids && ids.length > 5000) throw bad('Remove at most 5000 ports at a time.', 'ids')
  const addr = b.ip === undefined || b.ip === null || b.ip === '' ? null : ip(b.ip)
  const [{ asked, removed }] = await sql.begin(async (tx) => {
    const [r] = await tx`
      with asked as (select id from allocations where node_id = ${id} and (${ids === null} or id = any(${sql.array(ids ?? [], 'INT8')})) and (${ports === null} or port = any(${sql.array(ports ?? [], 'INT4')})) and (${addr}::text is null or host(ip) = ${addr})),
        gone as (delete from allocations where id in (select id from asked) and server_id is null and ${unreserved} and not exists (select 1 from extra_ports e where e.allocation_id = allocations.id) returning 1)
      select (select count(*)::int from asked) as asked, (select count(*)::int from gone) as removed`
    await audit(c, 'nodes.allocations_delete', n.name, { ip: addr, ports: b.ports ?? null, ids: ids?.length ?? null }, { removed: r.removed, inUse: r.asked - r.removed }, tx as unknown as Sql)
    return [r as { asked: number; removed: number }]
  })
  return c.json({ removed, inUse: asked - removed })
})

const RANGES = { '1h': 60, '24h': 300, '7d': 3600, '14d': 7200 } as const
const HOURS = { '1h': 1, '24h': 24, '7d': 168, '14d': 336 } as const

nodes.get('/admin/nodes/:node/history', async (c) => {
  const id = idParam(c, 'node', 'Node')
  await one(id)
  const range = (c.req.query('range') ?? '24h') as keyof typeof RANGES
  if (!Object.hasOwn(RANGES, range)) throw bad(`range must be ${Object.keys(RANGES).join(', ')}.`, 'range')
  const rows = await sql`
    select date_bin(make_interval(secs => ${RANGES[range]}), at, timestamptz 'epoch') as t, avg(cpu_pct) as cpu, avg(load1) as load, max(mem_used_mib) as mem, max(mem_total_mib) as mem_total, max(disk_used_mib) as disk, max(disk_total_mib) as disk_total, max(running) as running
    from node_samples where node_id = ${id} and at > now() - make_interval(hours => ${HOURS[range]}) group by 1 order by 1`
  const n = (v: unknown) => (v === null || v === undefined ? null : Math.round(Number(v) * 100) / 100)
  return c.json({ range, stepSecs: RANGES[range], points: rows.map((r: any) => ({ t: iso(r.t), cpuPct: n(r.cpu), load: n(r.load), memMiB: n(r.mem), memTotalMiB: n(r.mem_total), diskMiB: n(r.disk), diskTotalMiB: n(r.disk_total), running: r.running })) })
})

const LEVELS = ['error', 'warn', 'info', 'debug']

nodes.get('/admin/nodes/:node/logs', async (c) => {
  requireAdmin(c)
  const id = idParam(c, 'node', 'Node')
  const lines = c.req.query('lines') === undefined ? 500 : int(c.req.query('lines'), 'lines', { min: 1, max: 2000 })
  const level = c.req.query('level') || 'info'
  if (!LEVELS.includes(level)) throw bad(`level must be one of ${LEVELS.join(', ')}.`, 'level')
  await one(id)
  if (!(await nodeCan(id, 'logs'))) throw new ApiError(409, 'not_supported', 'The daemon on this node is too old to send its log. Update the node first.')
  const r = await (await daemonFor(id)).call<{ lines?: unknown }>('GET', '/api/system/logs', undefined, { lines: String(lines), level }, 15_000)
  const items = (Array.isArray(r?.lines) ? r.lines : []).filter(isObj).map((l) => ({ at: typeof l.at === 'number' ? iso(new Date(l.at * 1000)) : null, level: String(l.level ?? ''), message: String(l.message ?? '').slice(0, 4000) }))
  return c.json({ lines: items })
})

nodes.post('/admin/nodes/:node/key', async (c) => {
  requireAdmin(c)
  const id = idParam(c, 'node', 'Node')
  const n = await one(id)
  if (!n.linked) throw conflict(`${n.name} has not finished connecting yet.`)
  await changeKey(id, true)
  await audit(c, 'nodes.key_changed', n.name, undefined, {})
  return c.json(await one(id))
})

nodes.post('/admin/nodes/:node/certificate', async (c) => {
  requireAdmin(c)
  const id = idParam(c, 'node', 'Node')
  const b = await body(c)
  const fingerprint = str(b.fingerprint, 'fingerprint', { max: 64 })
  const n = await one(id)
  await confirmed(c, b, 'nodes')
  const { was } = await takeOffered(id, fingerprint)
  await audit(c, 'nodes.certificate_accepted', n.name, { fingerprint: was }, { fingerprint })
  return c.json(await one(id))
})

nodes.put('/admin/nodes/:node/plain-http', async (c) => {
  requireAdmin(c)
  if (!actsAsAdmin(c.get('auth')!)) throw forbidden('Only full admins can do that.')
  const id = idParam(c, 'node', 'Node')
  const allowed = bool((await body(c)).allowed, 'allowed')
  const n = await one(id)
  if (n.connection?.state !== 'open') throw conflict('The panel does not use http for this node.')
  await sql`update nodes set plain_allowed = ${allowed} where id = ${id} and tls_cert is null`
  forgetSecure(id)
  await audit(c, allowed ? 'nodes.plain_http_allowed' : 'nodes.plain_http_refused', n.name, undefined, { allowed })
  return c.json(await one(id))
})

nodes.put('/admin/nodes/:node/sftp-passwords', async (c) => {
  requireAdmin(c)
  const id = idParam(c, 'node', 'Node')
  const unencrypted = bool((await body(c)).unencrypted, 'unencrypted')
  const n = await one(id)
  if (!(await nodeCan(id, 'tls'))) throw new ApiError(409, 'not_supported', 'The daemon on this node is too old for this setting. Update the node first.')
  if (n.connection?.state === 'open') throw conflict('The connection to this node is not encrypted yet, so this can not be changed safely.')
  await (await daemonFor(id)).call('PUT', '/api/system/sftp-passwords', { unencrypted }, undefined, 15_000)
  if (n.sftp?.passwords && n.sftp.passwords !== 'safe') await sql`update nodes set facts = jsonb_set(facts, '{sftp,passwords}', ${JSON.stringify(unencrypted ? 'allowed' : 'refused')}::text::jsonb) where id = ${id}`
  await audit(c, unencrypted ? 'nodes.sftp_passwords_allowed' : 'nodes.sftp_passwords_refused', n.name, undefined, { unencrypted })
  return c.json(await one(id))
})

nodes.post('/admin/nodes/:node/sync', async (c) => {
  requireAdmin(c)
  const id = idParam(c, 'node', 'Node')
  const n = await one(id)
  if (!n.linked) throw conflict(`${n.name} has not finished connecting yet.`)
  const queued = await queueSpecs({ node: id })
  await audit(c, 'nodes.sync', n.name, undefined, { servers: queued })
  return c.json({ queued, ...(await deliverSpecs(id)) })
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
    if (gone.length) await noHostsOnly(tx as unknown as Sql, 'location', gone)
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

function locationInput(b: Record<string, unknown>, creating: boolean) {
  const short = b.short === undefined && !creating ? null : str(b.short, 'short', { min: 1, max: 32 }).toLowerCase()
  if (short !== null && !/^[a-z0-9][a-z0-9-]*$/.test(short)) throw bad(`${short} must be lowercase letters, numbers and dashes.`, 'short')
  return {
    short,
    name: b.name === undefined && !creating ? null : str(b.name, 'name', { min: 1, max: 64 }),
    country: b.country === undefined ? null : str(b.country, 'country', { max: 64, optional: true }),
    note: b.note === undefined ? null : str(b.note, 'note', { max: 255, optional: true }),
  }
}

async function location(id: string) {
  const l = (await locations()).find((x: { id: string }) => x.id === id)
  if (!l) throw notFound('Location')
  return locRow(l)
}

const shortTaken = async (short: string | null, except: string | null) => {
  if (!short) return
  const [dupe] = await sql`select 1 from locations where short = ${short} and id is distinct from ${except}::bigint`
  if (dupe) throw bad(`${short} is already used by another location.`, 'short')
}

nodes.post('/admin/locations', async (c) => {
  requireAdmin(c)
  const i = locationInput(await body(c), true)
  await shortTaken(i.short, null)
  const id = await sql.begin(async (tx) => {
    const [l] = await tx`insert into locations (short, name, country, note) values (${i.short}, ${i.name}, ${i.country ?? ''}, ${i.note ?? ''}) returning id::text`
    await audit(c, 'locations.create', i.name!, null, i, tx as unknown as Sql)
    return l.id as string
  })
  return c.json(await location(id), 201)
})

nodes.patch('/admin/locations/:location', async (c) => {
  requireAdmin(c)
  const id = idParam(c, 'location', 'Location')
  const before = await location(id)
  const i = locationInput(await body(c), false)
  await shortTaken(i.short, id)
  await sql.begin(async (tx) => {
    await tx`update locations set short = coalesce(${i.short}, short), name = coalesce(${i.name}, name), country = coalesce(${i.country}, country), note = coalesce(${i.note}, note) where id = ${id}`
    await audit(c, 'locations.update', before.name, before, i, tx as unknown as Sql)
  })
  return c.json(await location(id))
})

nodes.delete('/admin/locations/:location', async (c) => {
  requireAdmin(c)
  const id = idParam(c, 'location', 'Location')
  const l = await location(id)
  if (l.nodes > 0) throw conflict(`${l.name} still has ${l.nodes} node${l.nodes === 1 ? '' : 's'}. Move them first.`)
  await sql.begin(async (tx) => {
    await noHostsOnly(tx as unknown as Sql, 'location', [l])
    await tx`delete from locations where id = ${id}`
    await audit(c, 'locations.delete', l.name, l, null, tx as unknown as Sql)
  })
  return c.body(null, 204)
})
