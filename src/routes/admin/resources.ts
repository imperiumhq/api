import { Hono, type Context } from 'hono'
import { admin as requireAdmin } from '../../lib/auth'
import { seal } from '../../lib/crypto'
import { settleDatabases } from '../../lib/databases'
import { sql, type Sql } from '../../lib/db'
import { bad, body, bool, conflict, int, notFound, str } from '../../lib/http'
import { hostLogin, mysql, type TlsMode } from '../../lib/mysql'
import { featuresOf } from '../../lib/node-features'
import { limit } from '../../lib/ratelimit'
import { queueSpecs } from '../../lib/spec'
import { checkConfig, destination, endpointOf, isSecret, secretFields, unseal, type Config } from '../../lib/storage'
import { testStorage } from '../../lib/storage-test'
import { audit, idParam, isObj, iso, list, needRight, optId } from './common'

export const resources = new Hono()

resources.get('/admin/resource-options', async (c) => {
  const [nodes, templates, locations] = await Promise.all([
    sql`select id::text, name, facts from nodes order by name`,
    sql`select id::text, name, game, software from templates order by game, name`,
    sql`select id::text, name from locations order by name`,
  ])
  return c.json({ nodes: nodes.map((n: any) => ({ id: n.id, name: n.name, mounts: featuresOf(n.facts)?.includes('mounts') ?? null, allowed: Array.isArray(n.facts?.allowedMounts) ? n.facts.allowedMounts : null })), templates, locations })
})

const items = (b: Record<string, unknown>, key: string) => list(Array.isArray(b) ? b : b[key], key)

function known(ids: (string | null)[], have: { id: string }[], what: string) {
  for (const id of ids) if (id && !have.some((h) => h.id === id)) throw bad(`${what} ${id} was not found.`, what.toLowerCase())
}

async function nodesExist(ids: string[], field: string) {
  if (!ids.length) return
  const found = await sql`select id::text from nodes where id::text = any(${ids})`
  const missing = ids.find((i) => !found.some((f: { id: string }) => f.id === i))
  if (missing) throw bad(`Node ${missing} was not found.`, field)
}

const dbHostRow = (h: any) => ({
  id: h.id,
  name: h.name,
  host: h.host,
  port: h.port,
  username: h.username,
  password: { set: true },
  nodeId: h.node_id,
  node: h.node_name,
  locationId: h.location_id,
  location: h.location_name,
  publicHost: h.public_host,
  publicPort: h.public_port,
  tls: h.tls,
  ca: h.ca,
  maxDatabases: h.max_databases,
  maxConnections: h.max_connections,
  databases: h.databases,
  notReady: h.not_ready,
  leaving: h.leaving,
  engine: h.engine,
  version: h.version,
  check: h.checked_at ? { at: iso(h.checked_at)!, ok: h.check_error === null, error: h.check_error as string | null } : null,
})

const dbHosts = () => sql`select h.id::text, h.name, h.host, h.port, h.username, h.node_id::text, n.name as node_name, h.location_id::text, l.name as location_name, h.public_host, h.public_port, h.tls, h.ca, h.max_databases, h.max_connections, h.engine, h.version, h.checked_at, h.check_error,
  (select count(*)::int from server_databases d where d.host_id = h.id) as databases,
  (select count(*)::int from server_databases d where d.host_id = h.id and d.state <> 'ready') as not_ready,
  (select count(*)::int from database_removals d where d.host_id = h.id) as leaving
  from database_hosts h left join nodes n on n.id = h.node_id left join locations l on l.id = h.location_id order by h.name, h.id`

resources.get('/admin/database-hosts', async (c) => c.json((await dbHosts()).map(dbHostRow)))

const TLS = ['off', 'require', 'verify']
const HOST_RE = /^[a-zA-Z0-9.:_-]+$/

type HostInput = { id: string | null; name: string; host: string; port: number; username: string; password?: string; nodeId: string | null; locationId?: string | null; publicHost?: string | null; publicPort?: number | null; tls?: string; ca?: string | null; maxDatabases: number | null; maxConnections?: number }

function hostInput(x: Record<string, unknown>, f: string, needsPassword: boolean): HostInput {
  const at = (k: string) => (f ? `${f}.${k}` : k)
  const password = x.password === undefined || x.password === null || x.password === '' || (isObj(x.password) && x.password.set === true) ? undefined : str(x.password, at('password'), { max: 512 })
  if (needsPassword && !password) throw bad('New database hosts need a password.', at('password'))
  const host = str(x.host, at('host'), { max: 253 })
  if (!HOST_RE.test(host)) throw bad('host must be a host name or IP address.', at('host'))
  const empty = (v: unknown) => v === null || v === ''
  const publicHost = x.publicHost === undefined ? undefined : empty(x.publicHost) ? null : str(x.publicHost, at('publicHost'), { max: 253 })
  if (publicHost && !HOST_RE.test(publicHost)) throw bad('publicHost must be a host name or IP address.', at('publicHost'))
  const tls = x.tls === undefined ? undefined : str(x.tls, at('tls'))
  if (tls !== undefined && !TLS.includes(tls)) throw bad(`tls must be one of ${TLS.join(', ')}.`, at('tls'))
  const ca = x.ca === undefined ? undefined : empty(x.ca) ? null : str(x.ca, at('ca'), { max: 20_000 })
  if (ca && !/^-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----$/.test(ca)) throw bad('ca must be a certificate that starts with -----BEGIN CERTIFICATE-----.', at('ca'))
  const nodeId = optId(x.nodeId, at('nodeId'))
  const locationId = x.locationId === undefined ? undefined : optId(x.locationId, at('locationId'))
  if (nodeId && locationId) throw bad('Pick a node or a location, not both.', at('locationId'))
  return {
    id: optId(x.id, at('id')),
    name: str(x.name, at('name'), { min: 1, max: 64 }),
    host,
    port: x.port === undefined ? 3306 : int(x.port, at('port'), { min: 1, max: 65535 }),
    username: str(x.username, at('username'), { min: 1, max: 64 }),
    password,
    nodeId,
    locationId,
    publicHost,
    publicPort: x.publicPort === undefined ? undefined : empty(x.publicPort) ? null : int(x.publicPort, at('publicPort'), { min: 1, max: 65535 }),
    tls,
    ca,
    maxDatabases: x.maxDatabases === undefined || x.maxDatabases === null ? null : int(x.maxDatabases, at('maxDatabases'), { min: 0, max: 100000 }),
    maxConnections: x.maxConnections === undefined ? undefined : int(x.maxConnections ?? 0, at('maxConnections'), { min: 0, max: 100_000 }),
  }
}

async function placesExist(list: HostInput[], field: string) {
  await nodesExist(list.map((h) => h.nodeId).filter(Boolean) as string[], field)
  const ids = list.map((h) => h.locationId).filter(Boolean) as string[]
  if (!ids.length) return
  const found = await sql`select id::text from locations where id::text = any(${ids})`
  const missing = ids.find((i) => !found.some((l: { id: string }) => l.id === i))
  if (missing) throw bad(`Location ${missing} was not found.`, field)
}

async function writeHost(tx: Sql, h: HostInput): Promise<string> {
  const pw = h.password === undefined ? null : await seal(h.password)
  const [row] = h.id
    ? await tx`update database_hosts set name = ${h.name}, host = ${h.host}, port = ${h.port}, username = ${h.username}, password_enc = coalesce(${pw}::bytea, password_enc), node_id = ${h.nodeId}, max_databases = ${h.maxDatabases},
        location_id = case when ${h.nodeId !== null} then null when ${h.locationId === undefined} then location_id else ${h.locationId ?? null}::bigint end,
        public_host = case when ${h.publicHost === undefined} then public_host else ${h.publicHost ?? null} end, public_port = case when ${h.publicPort === undefined} then public_port else ${h.publicPort ?? null}::int end,
        tls = coalesce(${h.tls ?? null}, tls), ca = case when ${h.ca === undefined} then ca else ${h.ca ?? null} end, max_connections = coalesce(${h.maxConnections ?? null}::int, max_connections),
        checked_at = case when host <> ${h.host} or port <> ${h.port} or username <> ${h.username} or ${pw !== null} or tls <> coalesce(${h.tls ?? null}, tls) then null else checked_at end
        where id = ${h.id} returning id::text`
    : await tx`insert into database_hosts (name, host, port, username, password_enc, node_id, max_databases, location_id, public_host, public_port, tls, ca, max_connections)
        values (${h.name}, ${h.host}, ${h.port}, ${h.username}, ${pw}, ${h.nodeId}, ${h.maxDatabases}, ${h.locationId ?? null}, ${h.publicHost ?? null}, ${h.publicPort ?? null}, ${h.tls ?? 'off'}, ${h.ca ?? null}, ${h.maxConnections ?? 0}) returning id::text`
  return row.id as string
}

const hostLog = (h: HostInput) => ({ ...h, ca: h.ca === undefined ? 'unchanged' : h.ca ? 'set' : null, password: h.password === undefined ? 'unchanged' : 'changed' })

const stillUsed = (h: { name: string; databases: number; leaving: number }) => {
  if (h.databases > 0) throw conflict(`${h.name} still holds ${h.databases} database${h.databases === 1 ? '' : 's'}. Delete them first.`)
  if (h.leaving > 0) throw conflict(`${h.leaving} deleted database${h.leaving === 1 ? ' is' : 's are'} still being removed from ${h.name}. Try again in a few minutes.`)
}

resources.put('/admin/database-hosts', async (c) => {
  requireAdmin(c)
  const before = (await dbHosts()).map(dbHostRow)
  const input = items(await body(c), 'hosts').map((x, i) => {
    if (!isObj(x)) throw bad(`Host ${i + 1} must be an object.`, `hosts.${i}`)
    return hostInput(x, `hosts.${i}`, !x.id)
  })
  known(input.map((h) => h.id), before, 'Host')
  input.forEach((h, i) => {
    const old = before.find((x: { id: string }) => x.id === h.id)
    if (old && h.password === undefined && (old.host !== h.host || old.port !== h.port)) throw bad('Type the password again when the address changes, so it is not sent to the wrong server.', `hosts.${i}.password`)
  })
  await placesExist(input, 'hosts')
  const keep = input.map((h) => h.id).filter(Boolean) as string[]
  const gone = before.filter((h: { id: string }) => !keep.includes(h.id))
  gone.forEach(stillUsed)
  await sql.begin(async (tx) => {
    if (gone.length) await tx`delete from database_hosts where id::text = any(${gone.map((h: { id: string }) => h.id)})`
    for (const h of input) await writeHost(tx as unknown as Sql, h)
    await audit(c, 'database_hosts.replace', '', before.map(withoutCa), input.map(hostLog), tx)
  })
  return c.json((await dbHosts()).map(dbHostRow))
})

const withoutCa = (h: ReturnType<typeof dbHostRow>) => ({ ...h, ca: h.ca ? 'set' : null })

async function dbHost(c: Context) {
  const id = idParam(c, 'host', 'Database host')
  const h = (await dbHosts()).find((x: { id: string }) => x.id === id)
  if (!h) throw notFound('Database host')
  return dbHostRow(h)
}

async function checkHost(id: string) {
  const r = await mysql().test(await hostLogin(id))
  await sql`update database_hosts set checked_at = now(), check_error = ${r.error}, engine = coalesce(${r.engine}, engine), version = coalesce(${r.version}, version) where id = ${id}`
  if (r.ok) void settleDatabases(sql, { host: id, now: true }).catch(() => {})
  return r
}

resources.post('/admin/database-hosts', async (c) => {
  requireAdmin(c)
  const h = { ...hostInput(await body(c), '', true), id: null }
  await placesExist([h], 'nodeId')
  const id = await sql.begin(async (tx) => {
    const made = await writeHost(tx as unknown as Sql, h)
    await audit(c, 'database_hosts.create', h.name, null, hostLog(h), tx)
    return made
  })
  await checkHost(id)
  return c.json(dbHostRow((await dbHosts()).find((x: { id: string }) => x.id === id)), 201)
})

resources.patch('/admin/database-hosts/:host', async (c) => {
  requireAdmin(c)
  const before = await dbHost(c)
  const b = await body(c)
  const { password: _p, ca: _c, ...kept } = before
  const h = { ...hostInput({ ...kept, ...(b.nodeId ? { locationId: null } : b.locationId ? { nodeId: null } : {}), ...b, ca: b.ca }, '', false), id: before.id }
  if ((h.host !== before.host || h.port !== before.port) && h.password === undefined) throw bad('Type the password again when the address changes, so it is not sent to the wrong server.', 'password')
  await placesExist([h], 'nodeId')
  await sql.begin(async (tx) => {
    await writeHost(tx as unknown as Sql, h)
    await audit(c, 'database_hosts.update', before.name, withoutCa(before), hostLog(h), tx)
  })
  const now = await dbHost(c)
  if (!now.check) await checkHost(before.id)
  return c.json(await dbHost(c))
})

resources.delete('/admin/database-hosts/:host', async (c) => {
  requireAdmin(c)
  const h = await dbHost(c)
  const force = c.req.query('force') === '1'
  if (h.databases > 0 || !force) stillUsed(h)
  await sql.begin(async (tx) => {
    await tx`delete from database_hosts where id = ${h.id}`
    await audit(c, 'database_hosts.delete', h.name, withoutCa(h), force ? { force } : null, tx)
  })
  return c.body(null, 204)
})

resources.post('/admin/database-hosts/test', async (c) => {
  const who = requireAdmin(c)
  limit(`dbhost-test:${who.id}`, 20, 5 * 60_000)
  const h = hostInput({ name: 'Test', ...(await body(c)) }, '', true)
  const r = await mysql().test({ host: h.host, port: h.port, username: h.username, password: h.password!, tls: (h.tls ?? 'off') as TlsMode, ca: h.ca ?? null })
  await audit(c, 'database_hosts.test', h.host, null, { ok: r.ok })
  return c.json(r)
})

resources.post('/admin/database-hosts/:host/test', async (c) => {
  requireAdmin(c)
  const h = await dbHost(c)
  const r = await checkHost(h.id)
  await audit(c, 'database_hosts.test', h.name, null, { ok: r.ok })
  return c.json(r)
})

const KINDS = ['local', 's3', 'b2'] as const

const shown = (c: Config) => Object.fromEntries(Object.entries(c).map(([k, v]) => [k, isSecret(k) ? { set: v !== '' && v !== null } : v]))

const REMOVAL_TRIES = 11

async function destinations() {
  const rows = await sql`select d.id::text, d.name, d.kind, d.config_enc, d.is_default, d.failing_since, d.failing_error, (select count(*)::int from backups b where b.destination_id = d.id) as backups,
    (select count(*)::int from backups b where b.destination_id = d.id and b.object is not null) as held,
    (select count(*)::int from backup_removals x where x.destination_id = d.id and x.tries < ${REMOVAL_TRIES}) as leaving,
    array(select n.id::text from nodes n where n.backup_destination_id = d.id order by n.id) as nodes from backup_destinations d order by d.id`
  const out = []
  for (const d of rows) {
    const raw = await unseal(d.config_enc)
    out.push({ id: d.id as string, name: d.name as string, kind: d.kind as string, isDefault: d.is_default as boolean, config: shown(raw), backups: d.backups as number, nodes: [...d.nodes] as string[], held: d.held as number, leaving: d.leaving as number, failing: d.failing_since ? { since: iso(d.failing_since)!, error: (d.failing_error as string | null) ?? '' } : null, raw })
  }
  return out
}

const destRow = ({ raw: _raw, held: _held, leaving: _leaving, ...d }: Awaited<ReturnType<typeof destinations>>[number]) => d

resources.get('/admin/backup-destinations', async (c) => c.json((await destinations()).map(destRow)))

resources.put('/admin/backup-destinations', async (c) => {
  requireAdmin(c)
  const current = await destinations()
  const input = items(await body(c), 'destinations').map((x, i) => {
    const f = `destinations.${i}`
    if (!isObj(x)) throw bad(`Destination ${i + 1} must be an object.`, f)
    const kind = str(x.kind, `${f}.kind`)
    if (!KINDS.includes(kind as never)) throw bad('kind must be local, s3 or b2.', `${f}.kind`)
    if (x.config !== undefined && !isObj(x.config)) throw bad('config must be an object.', `${f}.config`)
    const config = x.config as Record<string, unknown> | undefined
    if (config) {
      for (const [k, v] of Object.entries(config)) {
        if (!/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(k)) throw bad(`${k} is not a valid config field.`, `${f}.config`)
        if (!(isObj(v) && v.set === true) && !['string', 'number', 'boolean'].includes(typeof v) && v !== null) throw bad(`config.${k} must be text, a number or true/false.`, `${f}.config.${k}`)
        if (typeof v === 'string' && v.length > 4096) throw bad(`config.${k} is too long.`, `${f}.config.${k}`)
      }
      if (kind !== 'local' && !config.bucket && !(x.id && config.bucket === undefined)) throw bad('Cloud destinations need a bucket.', `${f}.config.bucket`)
    } else if (kind !== 'local' && !x.id) throw bad('Cloud destinations need a config with a bucket and keys.', `${f}.config`)
    const nodes = x.nodes === undefined ? undefined : list(x.nodes, `${f}.nodes`).map((n) => optId(n, `${f}.nodes`)).filter((n): n is string => !!n)
    return { id: optId(x.id, `${f}.id`), name: str(x.name, `${f}.name`, { min: 1, max: 64 }), kind, config, nodes, isDefault: x.isDefault === undefined ? false : bool(x.isDefault, `${f}.isDefault`) }
  })
  known(input.map((d) => d.id), current, 'Destination')
  const defaults = input.filter((d) => d.isDefault).length
  if (defaults > 1) throw bad('Only one destination can be the default.', 'destinations')
  if (input.length && !defaults) input[0].isDefault = true
  const keep = input.map((d) => d.id).filter(Boolean) as string[]
  const gone = current.filter((d) => !keep.includes(d.id))
  if (gone.length) needRight(c, 'admin.resources.delete')
  const busy = gone.find((d) => d.held > 0)
  if (busy) throw conflict(`${busy.name} still holds ${busy.held} backup${busy.held === 1 ? '' : 's'}. Delete them first.`)
  const leaving = gone.find((d) => d.leaving > 0)
  if (leaving) throw conflict(`${leaving.leaving} deleted backup${leaving.leaving === 1 ? ' is' : 's are'} still being removed from ${leaving.name}. Try again in a few minutes.`)
  const chosen = input.flatMap((d) => d.nodes ?? [])
  if (new Set(chosen).size !== chosen.length) throw bad('A node can only use one storage.', 'destinations')
  await nodesExist(chosen, 'destinations')
  const next = input.map((d, i) => {
    const prev = d.id ? current.find((x) => x.id === d.id) : undefined
    const old = prev?.raw ?? {}
    const kept = (k: string) => old[k] ?? (secretFields.includes(k as never) ? secretFields.map((s) => old[s]).find((v) => typeof v === 'string' && v) : undefined)
    const merged: Config = d.config ? Object.fromEntries(Object.entries(d.config).map(([k, v]) => [k, isObj(v) && v.set === true ? kept(k) : v])) : old
    checkConfig(d.kind, merged, `destinations.${i}.config`)
    const place = (kind: string, x: Config) => [x.bucket, endpointOf(kind, String(x.endpoint ?? ''), String(x.region ?? ''))].join(' ')
    if (prev?.held && (d.kind === 'local' || place(prev.kind, old) !== place(d.kind, merged)))
      throw conflict(`${prev.name} holds ${prev.held} backup${prev.held === 1 ? '' : 's'}, so its bucket and endpoint can't change. Add a new storage for the other bucket.`)
    return { ...d, merged }
  })
  await sql.begin(async (tx) => {
    if (gone.length) await tx`delete from backup_destinations where id::text = any(${gone.map((d) => d.id)})`
    await tx`update backup_destinations set is_default = false where is_default`
    for (const d of next) {
      const enc = Object.keys(d.merged).length ? await seal(JSON.stringify(d.merged)) : null
      if (d.id) await tx`update backup_destinations set name = ${d.name}, kind = ${d.kind}, config_enc = ${enc}, is_default = ${d.isDefault} where id = ${d.id}`
      else d.id = (await tx`insert into backup_destinations (name, kind, config_enc, is_default) values (${d.name}, ${d.kind}, ${enc}, ${d.isDefault}) returning id::text`)[0].id
      if (!d.nodes) continue
      await tx`update nodes set backup_destination_id = null where backup_destination_id = ${d.id}`
      if (d.nodes.length) await tx`update nodes set backup_destination_id = ${d.id} where id::text = any(${d.nodes})`
    }
    await audit(c, 'backup_destinations.replace', '', current.map(destRow), input.map((d) => ({ id: d.id, name: d.name, kind: d.kind, isDefault: d.isDefault, nodes: d.nodes ?? 'unchanged', config: d.config ? Object.keys(d.config) : 'unchanged' })), tx)
  })
  return c.json((await destinations()).map(destRow))
})

resources.delete('/admin/backup-destinations/:destination', async (c) => {
  requireAdmin(c)
  const id = idParam(c, 'destination', 'Storage')
  const d = (await destinations()).find((x) => x.id === id)
  if (!d) throw notFound('Storage')
  if (d.held > 0) throw conflict(`${d.name} still holds ${d.held} backup${d.held === 1 ? '' : 's'}. Delete them first.`)
  if (d.leaving > 0) throw conflict(`${d.leaving} deleted backup${d.leaving === 1 ? ' is' : 's are'} still being removed from ${d.name}. Try again in a few minutes.`)
  await sql.begin(async (tx) => {
    await tx`delete from backup_destinations where id = ${id}`
    if (d.isDefault) await tx`update backup_destinations set is_default = true where id = (select id from backup_destinations order by id limit 1)`
    await audit(c, 'backup_destinations.delete', d.name, destRow(d), null, tx)
  })
  return c.json((await destinations()).map(destRow))
})

resources.post('/admin/backup-destinations/:destination/test', async (c) => {
  requireAdmin(c)
  const d = await destination(idParam(c, 'destination', 'Storage'))
  if (!d) throw notFound('Storage')
  if (d.kind === 'local') throw bad('Backups on the node disk need no test.')
  if (!d.bucket) throw bad('Add the bucket, the endpoint and an access key first, then save.')
  const result = await testStorage(d, optId((await body(c)).node, 'node'))
  await audit(c, 'backup_destinations.test', d.name, null, { ok: result.ok, node: result.node })
  return c.json(result)
})

const mountRows = async () => {
  const rows = await sql`select m.id::text, m.name, m.description, m.source, m.target, m.read_only, m.user_mountable,
    coalesce((select array_agg(node_id::text order by node_id) from mount_nodes where mount_id = m.id), '{}') as nodes,
    coalesce((select array_agg(template_id::text order by template_id) from mount_templates where mount_id = m.id), '{}') as templates
    from mounts m order by m.name`
  return rows.map((m: any) => ({ id: m.id, name: m.name, description: m.description, source: m.source, target: m.target, readOnly: m.read_only, userMountable: m.user_mountable, nodes: m.nodes, templates: m.templates }))
}

const blocked = ['/etc/imperium', '/var/lib/imperium', '/etc/pterodactyl', '/var/lib/pterodactyl', '/srv/daemon-data', '/proc', '/sys', '/dev', '/boot', '/root', '/etc/ssh', '/var/run/docker.sock', '/run']

function path(v: unknown, field: string) {
  const p = str(v, field, { max: 1024 })
  if (!p.startsWith('/') || p.split('/').includes('..') || p.includes('\0')) throw bad(`${field} must be an absolute path without "..".`, field)
  return p.replace(/\/+$/, '') || '/'
}

resources.get('/admin/mounts', async (c) => c.json(await mountRows()))

type MountInput = { id: string | null; name: string; description: string; source: string; target: string; readOnly: boolean; userMountable: boolean; nodes: string[]; templates: string[] }

function mountInput(x: Record<string, unknown>, f: string): MountInput {
  const at = (k: string) => (f ? `${f}.${k}` : k)
  const source = path(x.source, at('source'))
  if (source === '/' || blocked.some((b) => source === b || source.startsWith(`${b}/`) || b.startsWith(`${source}/`))) throw bad(`${source} cannot be mounted into servers.`, at('source'))
  const target = path(x.target, at('target'))
  if (target === '/' || target === '/home/container') throw bad('Pick a folder inside the server, like /home/container/shared.', at('target'))
  const ids = (v: unknown, k: string) => (v === undefined ? [] : [...new Set(list(v, k).map((y, j) => optId(y, `${k}.${j}`)!).filter(Boolean))])
  return {
    id: optId(x.id, at('id')),
    name: str(x.name, at('name'), { min: 1, max: 64 }),
    description: str(x.description, at('description'), { max: 500, optional: true }),
    source,
    target,
    readOnly: x.readOnly === undefined ? true : bool(x.readOnly, at('readOnly')),
    userMountable: x.userMountable === undefined ? false : bool(x.userMountable, at('userMountable')),
    nodes: ids(x.nodes, at('nodes')),
    templates: ids(x.templates, at('templates')),
  }
}

async function linksExist(input: MountInput[], field: string) {
  await nodesExist([...new Set(input.flatMap((m) => m.nodes))], field)
  const tids = [...new Set(input.flatMap((m) => m.templates))]
  if (!tids.length) return
  const found = await sql`select id::text from templates where id::text = any(${tids})`
  const missing = tids.find((t) => !found.some((f: { id: string }) => f.id === t))
  if (missing) throw bad(`Template ${missing} was not found.`, field)
}

async function writeMount(tx: Sql, m: MountInput): Promise<string> {
  if (m.id) await queueSpecs({ mount: m.id }, tx)
  const [row] = m.id
    ? await tx`update mounts set name = ${m.name}, description = ${m.description}, source = ${m.source}, target = ${m.target}, read_only = ${m.readOnly}, user_mountable = ${m.userMountable} where id = ${m.id} returning id::text`
    : await tx`insert into mounts (name, description, source, target, read_only, user_mountable) values (${m.name}, ${m.description}, ${m.source}, ${m.target}, ${m.readOnly}, ${m.userMountable}) returning id::text`
  const id = row.id as string
  await tx`delete from mount_nodes where mount_id = ${id}`
  await tx`delete from mount_templates where mount_id = ${id}`
  if (m.nodes.length) await tx`insert into mount_nodes (mount_id, node_id) select ${id}, unnest(${m.nodes}::bigint[])`
  if (m.templates.length) await tx`insert into mount_templates (mount_id, template_id) select ${id}, unnest(${m.templates}::bigint[])`
  await queueSpecs({ mount: id }, tx)
  return id
}

resources.put('/admin/mounts', async (c) => {
  requireAdmin(c)
  const before = await mountRows()
  const seen = new Set<string>()
  const input = items(await body(c), 'mounts').map((x, i) => {
    if (!isObj(x)) throw bad(`Mount ${i + 1} must be an object.`, `mounts.${i}`)
    const m = mountInput(x, `mounts.${i}`)
    if (seen.has(m.name.toLowerCase())) throw bad(`${m.name} is listed twice.`, `mounts.${i}.name`)
    seen.add(m.name.toLowerCase())
    return m
  })
  known(input.map((m) => m.id), before, 'Mount')
  await linksExist(input, 'mounts')
  const keep = input.map((m) => m.id).filter(Boolean) as string[]
  const gone = before.filter((m: { id: string }) => !keep.includes(m.id))
  await sql.begin(async (tx) => {
    const db = tx as unknown as Sql
    for (const m of gone) await queueSpecs({ mount: m.id }, db)
    if (gone.length) await tx`delete from mounts where id::text = any(${gone.map((m: { id: string }) => m.id)})`
    for (const m of input) if (m.id) await tx`update mounts set name = ${'~' + m.id} where id = ${m.id}`
    for (const m of input) await writeMount(db, m)
    await audit(c, 'mounts.replace', '', before, input, tx)
  })
  return c.json(await mountRows())
})

async function mount(id: string) {
  const m = (await mountRows()).find((x: { id: string }) => x.id === id)
  if (!m) throw notFound('Mount')
  return m
}

async function nameFree(name: string, except: string | null) {
  const [dupe] = await sql`select 1 from mounts where lower(name) = ${name.toLowerCase()} and id is distinct from ${except}::bigint`
  if (dupe) throw bad(`${name} is already used by another mount.`, 'name')
}

resources.post('/admin/mounts', async (c) => {
  requireAdmin(c)
  const m = { ...mountInput(await body(c), ''), id: null }
  await nameFree(m.name, null)
  await linksExist([m], 'nodes')
  const id = await sql.begin(async (tx) => {
    const made = await writeMount(tx as unknown as Sql, m)
    await audit(c, 'mounts.create', m.name, null, m, tx)
    return made
  })
  return c.json(await mount(id), 201)
})

resources.patch('/admin/mounts/:mount', async (c) => {
  requireAdmin(c)
  const id = idParam(c, 'mount', 'Mount')
  const before = await mount(id)
  const m = { ...mountInput({ ...before, ...(await body(c)) }, ''), id }
  await nameFree(m.name, id)
  await linksExist([m], 'nodes')
  await sql.begin(async (tx) => {
    await writeMount(tx as unknown as Sql, m)
    await audit(c, 'mounts.update', before.name, before, m, tx)
  })
  return c.json(await mount(id))
})

resources.delete('/admin/mounts/:mount', async (c) => {
  requireAdmin(c)
  const m = await mount(idParam(c, 'mount', 'Mount'))
  await sql.begin(async (tx) => {
    await queueSpecs({ mount: m.id }, tx as unknown as Sql)
    await tx`delete from mounts where id = ${m.id}`
    await audit(c, 'mounts.delete', m.name, m, null, tx)
  })
  return c.body(null, 204)
})
