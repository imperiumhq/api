import { Hono } from 'hono'
import { admin as requireAdmin } from '../../lib/auth'
import { seal } from '../../lib/crypto'
import { sql } from '../../lib/db'
import { bad, body, bool, conflict, int, notFound, str } from '../../lib/http'
import { checkConfig, destination, endpointOf, isSecret, secretFields, unseal, type Config } from '../../lib/storage'
import { testStorage } from '../../lib/storage-test'
import { audit, idParam, isObj, iso, list, optId } from './common'

export const resources = new Hono()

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

const dbHostRow = (h: any) => ({ id: h.id, name: h.name, host: h.host, port: h.port, username: h.username, password: { set: true }, nodeId: h.node_id, node: h.node_name, maxDatabases: h.max_databases, databases: h.databases })

const dbHosts = () => sql`select h.id::text, h.name, h.host, h.port, h.username, h.node_id::text, n.name as node_name, h.max_databases,
  (select count(*)::int from server_databases d where d.host_id = h.id) as databases
  from database_hosts h left join nodes n on n.id = h.node_id order by h.name, h.id`

resources.get('/admin/database-hosts', async (c) => c.json((await dbHosts()).map(dbHostRow)))

resources.put('/admin/database-hosts', async (c) => {
  requireAdmin(c)
  const before = (await dbHosts()).map(dbHostRow)
  const input = items(await body(c), 'hosts').map((x, i) => {
    const f = `hosts.${i}`
    if (!isObj(x)) throw bad(`Host ${i + 1} must be an object.`, f)
    const id = optId(x.id, `${f}.id`)
    const password = x.password === undefined || (isObj(x.password) && x.password.set === true) ? undefined : str(x.password, `${f}.password`, { max: 512 })
    if (!id && !password) throw bad('New database hosts need a password.', `${f}.password`)
    const host = str(x.host, `${f}.host`, { max: 253 })
    if (!/^[a-zA-Z0-9.:_-]+$/.test(host)) throw bad('host must be a host name or IP address.', `${f}.host`)
    return {
      id,
      name: str(x.name, `${f}.name`, { min: 1, max: 64 }),
      host,
      port: x.port === undefined ? 3306 : int(x.port, `${f}.port`, { min: 1, max: 65535 }),
      username: str(x.username, `${f}.username`, { min: 1, max: 64 }),
      password,
      nodeId: optId(x.nodeId, `${f}.nodeId`),
      maxDatabases: x.maxDatabases === undefined || x.maxDatabases === null ? null : int(x.maxDatabases, `${f}.maxDatabases`, { min: 0, max: 100000 }),
    }
  })
  known(input.map((h) => h.id), before, 'Host')
  await nodesExist(input.map((h) => h.nodeId).filter(Boolean) as string[], 'hosts')
  const keep = input.map((h) => h.id).filter(Boolean) as string[]
  const gone = before.filter((h: { id: string }) => !keep.includes(h.id))
  const busy = gone.find((h: { databases: number }) => h.databases > 0)
  if (busy) throw conflict(`${busy.name} still holds ${busy.databases} database${busy.databases === 1 ? '' : 's'}. Delete them first.`)
  await sql.begin(async (tx) => {
    if (gone.length) await tx`delete from database_hosts where id::text = any(${gone.map((h: { id: string }) => h.id)})`
    for (const h of input) {
      const pw = h.password === undefined ? null : await seal(h.password)
      if (h.id) await tx`update database_hosts set name = ${h.name}, host = ${h.host}, port = ${h.port}, username = ${h.username}, password_enc = coalesce(${pw}::bytea, password_enc), node_id = ${h.nodeId}, max_databases = ${h.maxDatabases} where id = ${h.id}`
      else await tx`insert into database_hosts (name, host, port, username, password_enc, node_id, max_databases) values (${h.name}, ${h.host}, ${h.port}, ${h.username}, ${pw}, ${h.nodeId}, ${h.maxDatabases})`
    }
    await audit(c, 'database_hosts.replace', '', before, input.map((h) => ({ ...h, password: h.password === undefined ? 'unchanged' : 'changed' })), tx)
  })
  return c.json((await dbHosts()).map(dbHostRow))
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

resources.put('/admin/mounts', async (c) => {
  requireAdmin(c)
  const before = await mountRows()
  const seen = new Set<string>()
  const input = items(await body(c), 'mounts').map((x, i) => {
    const f = `mounts.${i}`
    if (!isObj(x)) throw bad(`Mount ${i + 1} must be an object.`, f)
    const name = str(x.name, `${f}.name`, { min: 1, max: 64 })
    if (seen.has(name.toLowerCase())) throw bad(`${name} is listed twice.`, `${f}.name`)
    seen.add(name.toLowerCase())
    const source = path(x.source, `${f}.source`)
    if (source === '/' || blocked.some((b) => source === b || source.startsWith(`${b}/`) || b.startsWith(`${source}/`))) throw bad(`${source} cannot be mounted into servers.`, `${f}.source`)
    const target = path(x.target, `${f}.target`)
    if (target === '/' || target === '/home/container') throw bad('Pick a folder inside the server, like /home/container/shared.', `${f}.target`)
    const ids = (v: unknown, k: string) => (v === undefined ? [] : list(v, k).map((y, j) => optId(y, `${k}.${j}`)!).filter(Boolean))
    return {
      id: optId(x.id, `${f}.id`),
      name,
      description: str(x.description, `${f}.description`, { max: 500, optional: true }),
      source,
      target,
      readOnly: x.readOnly === undefined ? true : bool(x.readOnly, `${f}.readOnly`),
      userMountable: x.userMountable === undefined ? false : bool(x.userMountable, `${f}.userMountable`),
      nodes: [...new Set(ids(x.nodes, `${f}.nodes`))],
      templates: [...new Set(ids(x.templates, `${f}.templates`))],
    }
  })
  known(input.map((m) => m.id), before, 'Mount')
  await nodesExist([...new Set(input.flatMap((m) => m.nodes))], 'mounts')
  const tids = [...new Set(input.flatMap((m) => m.templates))]
  if (tids.length) {
    const found = await sql`select id::text from templates where id::text = any(${tids})`
    const missing = tids.find((t) => !found.some((f: { id: string }) => f.id === t))
    if (missing) throw bad(`Template ${missing} was not found.`, 'mounts')
  }
  const keep = input.map((m) => m.id).filter(Boolean) as string[]
  const gone = before.filter((m: { id: string }) => !keep.includes(m.id))
  await sql.begin(async (tx) => {
    if (gone.length) await tx`delete from mounts where id::text = any(${gone.map((m: { id: string }) => m.id)})`
    for (const m of input) if (m.id) await tx`update mounts set name = ${'~' + m.id} where id = ${m.id}`
    for (const m of input) {
      let id = m.id
      if (id) await tx`update mounts set name = ${m.name}, description = ${m.description}, source = ${m.source}, target = ${m.target}, read_only = ${m.readOnly}, user_mountable = ${m.userMountable} where id = ${id}`
      else id = (await tx`insert into mounts (name, description, source, target, read_only, user_mountable) values (${m.name}, ${m.description}, ${m.source}, ${m.target}, ${m.readOnly}, ${m.userMountable}) returning id::text`)[0].id
      await tx`delete from mount_nodes where mount_id = ${id}`
      await tx`delete from mount_templates where mount_id = ${id}`
      if (m.nodes.length) await tx`insert into mount_nodes (mount_id, node_id) select ${id}, unnest(${m.nodes}::bigint[])`
      if (m.templates.length) await tx`insert into mount_templates (mount_id, template_id) select ${id}, unnest(${m.templates}::bigint[])`
    }
    await audit(c, 'mounts.replace', '', before, input, tx)
  })
  return c.json(await mountRows())
})
