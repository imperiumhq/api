import { Hono } from 'hono'
import type { Allocation, CustomDomain, DnsRecord } from '../../../contract/types'
import { token } from '../../lib/crypto'
import { sql, type Sql } from '../../lib/db'
import { domainOk, domainRecords, labelOk, nodeIps, verifyDomain, bare } from '../../lib/dns'
import { dnsToken } from '../../lib/cloudflare'
import { bad, body, conflict, int, notFound, str } from '../../lib/http'
import { holdFor } from '../../lib/limits'
import { unreserved } from '../../lib/nodes'
import { access, log, type Access } from '../../lib/servers'
import { sendSpec } from '../../lib/spec'
import { publishFor, queueDnsRemovals, recordsFor, refreshSubdomains, subdomainRows, subdomainView } from '../../lib/subdomains'
import { idParam, ip, oneOf, type Db } from './common'

export const network = new Hono()

export const DOMAIN_LIMIT = 3
const MIN_PORT = 1024
const reserved = new Set(['www', 'api', 'panel', 'mail', 'smtp', 'imap', 'admin', 'ns', 'ns1', 'ns2', 'cdn', 'status', 'app', 'dash', 'dashboard', 'node', 'nodes', 'root', 'support', 'help', 'docs', 'billing'])

export async function zones(): Promise<string[]> {
  const [row] = await sql`select value from panel_settings where key = 'domains'`
  const v = row?.value
  const out: string[] = []
  const add = (x: unknown) => {
    if (Array.isArray(x)) x.forEach(add)
    else if (typeof x === 'string') out.push(...x.split(',').map(bare).filter(Boolean))
  }
  if (typeof v === 'string' || Array.isArray(v)) add(v)
  else if (v && typeof v === 'object') {
    add((v as { zone?: unknown }).zone)
    add((v as { zones?: unknown }).zones)
  }
  if (!out.length) add(process.env.DOMAIN_ZONES ?? process.env.DOMAIN_ZONE ?? '')
  return [...new Set(out.filter(domainOk))]
}

export const offeredZones = async (): Promise<string[]> => ((await dnsToken()) ? zones() : [])

type Row = { id: string; ip: string; alias: string | null; port: number; note: string; variable: string | null; primary: boolean }

const allocations = (serverId: string) => sql`
  select a.id::text, host(a.ip) as ip, a.alias, a.port, a.note, e.variable, (a.id = s.allocation_id) as primary
  from allocations a join servers s on s.id = a.server_id
  left join extra_ports e on e.allocation_id = a.id and e.server_id = s.id
  where a.server_id = ${serverId} order by (a.id = s.allocation_id) desc, a.port` as Promise<Row[]>

const allocation = (r: Row): Allocation => ({ id: r.id, ip: r.ip, alias: r.alias, port: Number(r.port), primary: !!r.primary, note: r.note, variable: r.variable })

async function nodeOf(a: Access) {
  const [n] = await sql`select fqdn from nodes where id = ${a.server.node_id}`
  return n as { fqdn: string }
}

async function serverInfo(a: Access) {
  const [s] = await sql`select port_limit, game from servers where id = ${a.server.id}`
  return { portLimit: Number(s.port_limit), game: s.game as string }
}

type DomainRow = { id: string; domain: string; kind: 'game' | 'web'; port: number; status: CustomDomain['status']; error: string | null; verify_token: string }

function domainView(d: DomainRow, game: string, node: { fqdn: string; ip: string }): CustomDomain & { records: DnsRecord[] } {
  return { id: d.id, domain: d.domain, kind: d.kind, port: Number(d.port), status: d.status, error: d.error, records: domainRecords({ domain: d.domain, kind: d.kind, port: Number(d.port), token: d.verify_token }, game, node) }
}

network.get('/servers/:id/network', async (c) => {
  const a = await access(c, 'network.read')
  const { portLimit, game } = await serverInfo(a)
  const rows = await allocations(a.server.id)
  const primary = rows.find((r) => r.primary) ?? null
  const node = await nodeOf(a)
  const [sub] = await subdomainRows({ server: a.server.id })
  const domains = (await sql`select id::text, domain::text, kind, port, status, error, verify_token from custom_domains where server_id = ${a.server.id} order by custom_domains.id`) as DomainRow[]
  const target = { fqdn: node.fqdn, ip: primary?.ip ?? '' }
  return c.json({
    primary: primary ? allocation(primary) : null,
    allocations: rows.map(allocation),
    limit: portLimit,
    used: rows.filter((r) => !r.primary).length,
    subdomain: sub ? subdomainView(sub) : null,
    zones: await offeredZones(),
    webDomains: false,
    domains: domains.map((d) => domainView(d, game, target)),
    domainLimit: DOMAIN_LIMIT,
  })
})

network.post('/servers/:id/network/ports', async (c) => {
  const a = await access(c, 'network.ports')
  const b = await body(c)
  const port = b.port === undefined || b.port === null || b.port === '' ? null : int(b.port, 'port', { min: MIN_PORT, max: 65535 })
  const note = str(b.note, 'note', { max: 100, optional: true })
  const variable = b.variable === undefined || b.variable === null || b.variable === '' ? null : str(b.variable, 'variable', { max: 64 })
  if (variable && (!/^[A-Z_][A-Z0-9_]*$/.test(variable) || ['SERVER_PORT', 'SERVER_IP', 'SERVER_MEMORY'].includes(variable))) throw bad(`${variable} can't be used for an extra port.`, 'variable')
  const made = await sql.begin(async (tx) => {
    const [s] = await tx`select port_limit, allocation_id::text from servers where id = ${a.server.id} for update`
    const [{ n }] = await tx`select count(*)::int as n from allocations where server_id = ${a.server.id} and id is distinct from ${s.allocation_id}`
    const limit = Number(s.port_limit)
    if (n >= limit) throw conflict(limit === 0 ? 'This server has no extra ports on its plan.' : `Your plan has ${limit} extra ${limit === 1 ? 'port' : 'ports'}. Remove one first.`)
    await holdFor(tx as unknown as Sql, a.server.id, { ports: 1 })
    if (variable) {
      const [taken] = await tx`select 1 from extra_ports where server_id = ${a.server.id} and variable = ${variable}`
      if (taken) throw conflict(`${variable} already has a port.`)
    }
    const [primary] = await tx`select host(ip) as ip from allocations where id = ${s.allocation_id}`
    const pip = primary?.ip ?? null
    const [free] = await tx`
      select id::text from allocations
      where node_id = ${a.server.node_id} and server_id is null and not dedicated and ${unreserved} and port >= ${MIN_PORT}
        and (${port}::int is null or port = ${port}::int)
      order by (host(ip) = ${pip}) desc nulls last, port limit 1 for update skip locked`
    if (!free) throw conflict(port ? `Port ${port} isn't free on this node. Pick another or let us choose.` : 'This node has no free ports left. Ask an admin to add more.')
    await tx`update allocations set server_id = ${a.server.id}, note = ${note} where id = ${free.id}`
    if (variable) await tx`insert into extra_ports (server_id, variable, allocation_id) values (${a.server.id}, ${variable}, ${free.id})`
    await sendSpec(a.server.id, tx as unknown as Sql)
    return free.id as string
  })
  const row = (await allocations(a.server.id)).find((r) => r.id === made)!
  await log(a, 'network.port.add', `${row.ip}:${row.port}`, { port: Number(row.port), variable }, ip(c))
  return c.json(allocation(row), 201)
})

async function own(a: Access, id: string) {
  const rows = await allocations(a.server.id)
  const r = rows.find((x) => x.id === id)
  if (!r) throw notFound('Port')
  return r
}

network.patch('/servers/:id/network/ports/:port', async (c) => {
  const a = await access(c, 'network.ports')
  const id = idParam(c.req.param('port'), 'Port')
  const r = await own(a, id)
  const b = await body(c)
  if (b.note === undefined && b.primary === undefined) throw bad('Nothing to change.')
  if (b.note !== undefined) await sql`update allocations set note = ${str(b.note, 'note', { max: 100, optional: true })} where id = ${id}`
  if (b.primary === true && !r.primary) {
    await sql.begin(async (tx) => {
      await tx`delete from extra_ports where server_id = ${a.server.id} and allocation_id = ${id}`
      await tx`update servers set allocation_id = ${id}, updated_at = now() where id = ${a.server.id}`
      await sendSpec(a.server.id, tx as unknown as Sql)
    })
    if (await refreshSubdomains(sql, a.server.id)) void publishFor(a.server.id).catch(() => {})
    await log(a, 'network.port.primary', `${r.ip}:${r.port}`, { port: Number(r.port) }, ip(c))
  } else if (b.primary !== undefined && b.primary !== true && b.primary !== r.primary) throw bad('Pick another port to be the game port instead.', 'primary')
  return c.json(allocation(await own(a, id)))
})

network.delete('/servers/:id/network/ports/:port', async (c) => {
  const a = await access(c, 'network.ports')
  const id = idParam(c.req.param('port'), 'Port')
  const r = await own(a, id)
  if (r.primary) throw conflict("You can't remove the game port. Make another port the game port first.")
  await sql.begin(async (tx) => {
    await tx`delete from extra_ports where server_id = ${a.server.id} and allocation_id = ${id}`
    await tx`update allocations set server_id = null, note = '' where id = ${id} and server_id = ${a.server.id}`
    await sendSpec(a.server.id, tx as unknown as Sql)
  })
  await log(a, 'network.port.remove', `${r.ip}:${r.port}`, { port: Number(r.port), variable: r.variable }, ip(c))
  return c.body(null, 204)
})

export async function subdomainChoice(rawName: unknown, rawZone: unknown, field = 'name') {
  const name = str(rawName, field, { max: 32 }).toLowerCase()
  if (name.length < 3 || !labelOk(name)) throw bad('Use 3 to 32 lowercase letters, numbers and dashes, starting and ending with a letter or number.', field)
  if (reserved.has(name)) throw conflict('That name is reserved. Try another.')
  const all = await offeredZones()
  if (!all.length) throw bad('Subdomains are not set up on this panel yet.', 'zone')
  const zone = rawZone === undefined || rawZone === null || rawZone === '' ? all[0]! : bare(str(rawZone, 'zone', { max: 253 }))
  if (!all.includes(zone)) throw bad(`Pick one of ${all.join(', ')}.`, 'zone')
  return { name, zone }
}

export async function saveSubdomain(db: Db, serverId: string, name: string, zone: string) {
  const [p] = await db`select host(a.ip) as ip, a.port, s.game, n.fqdn from servers s join allocations a on a.id = s.allocation_id join nodes n on n.id = s.node_id where s.id = ${serverId}`
  if (!p) throw conflict('This server needs a game port before it can have a subdomain.')
  const records = recordsFor({ name, zone, game: p.game, ip: p.ip, port: Number(p.port), fqdn: p.fqdn })
  const write = async (tx: Db) => {
    const [taken] = await tx`select server_id::text from subdomains where zone = ${zone} and name = ${name}`
    if (taken && taken.server_id !== serverId) throw conflict(`${name}.${zone} is taken. Try another name.`)
    const [old] = await tx`select zone from subdomains where server_id = ${serverId} for update`
    if (old && old.zone !== zone) {
      await queueDnsRemovals(tx as unknown as Sql, [serverId])
      await tx`update subdomains set cf_zone = null, record_ids = '{}' where server_id = ${serverId}`
    }
    const [row] = await tx`
      insert into subdomains (server_id, name, zone, records) values (${serverId}, ${name}, ${zone}, ${records})
      on conflict (server_id) do update set name = excluded.name, zone = excluded.zone, records = excluded.records, state = 'waiting', error = null, tries = 0, next_at = now(), changed_at = now()
      returning name, zone, records`
    return row as { name: string; zone: string; records: DnsRecord[] }
  }
  return (db === sql ? sql.begin(write) : write(db)).catch((e: Error & { errno?: string }) => {
    if (String(e.errno) === '23505' || /unique/i.test(e.message)) throw conflict(`${name}.${zone} is taken. Try another name.`)
    throw e
  }) as Promise<{ name: string; zone: string; records: DnsRecord[] }>
}

network.put('/servers/:id/network/subdomain', async (c) => {
  const a = await access(c, 'network.domains')
  const b = await body(c)
  if (b.name === null || b.name === '') {
    await sql.begin(async (tx) => {
      await queueDnsRemovals(tx as unknown as Sql, [a.server.id])
      await tx`delete from subdomains where server_id = ${a.server.id}`
    })
    await log(a, 'network.subdomain.remove', '', {}, ip(c))
    return c.json({ subdomain: null })
  }
  const { name, zone } = await subdomainChoice(b.name, b.zone)
  await saveSubdomain(sql, a.server.id, name, zone)
  const done = await publishFor(a.server.id)
  await log(a, 'network.subdomain', `${name}.${zone}`, {}, ip(c))
  return c.json({ subdomain: done ? subdomainView(done) : null })
})

async function domainTarget(a: Access) {
  const node = await nodeOf(a)
  const [p] = await sql`select host(a.ip) as ip from servers s join allocations a on a.id = s.allocation_id where s.id = ${a.server.id}`
  return { fqdn: node.fqdn, ip: (p?.ip as string) ?? '' }
}

network.post('/servers/:id/network/domains', async (c) => {
  const a = await access(c, 'network.domains')
  const b = await body(c)
  const domain = bare(str(b.domain, 'domain', { max: 253 })).replace(/^https?:\/\//, '').replace(/\/.*$/, '')
  if (!domainOk(domain)) throw bad("That doesn't look like a domain. Try something like play.example.com.", 'domain')
  const kind = oneOf(b.kind, 'kind', ['game', 'web'] as const, 'game')
  if (kind === 'web') throw bad('Web addresses need a proxy with certificates, and nodes do not have one yet. Share the address with its port instead.', 'kind')
  const port = int(b.port, 'port', { min: 1, max: 65535 })
  if ((await zones()).some((z) => domain === z || domain.endsWith(`.${z}`))) throw bad('Use the free subdomain for addresses on this panel.', 'domain')
  const rows = await allocations(a.server.id)
  if (!rows.some((r) => Number(r.port) === port)) throw bad(`Port ${port} isn't one of this server's ports.`, 'port')
  const { game } = await serverInfo(a)
  const row = await sql.begin(async (tx) => {
    await tx`select id from servers where id = ${a.server.id} for update`
    const [{ n }] = await tx`select count(*)::int as n from custom_domains where server_id = ${a.server.id}`
    if (n >= DOMAIN_LIMIT) throw conflict(`A server can have ${DOMAIN_LIMIT} domains. Remove one first.`)
    const [taken] = await tx`select 1 from custom_domains where domain = ${domain}`
    if (taken) throw conflict(`${domain} is already added to a server.`)
    const [r] = await tx`
      insert into custom_domains (server_id, domain, kind, port, verify_token) values (${a.server.id}, ${domain}, ${kind}, ${port}, ${token(15).replace(/[^A-Za-z0-9]/g, '').toLowerCase().slice(0, 20)})
      returning id::text, domain::text, kind, port, status, error, verify_token`
    return r as DomainRow
  })
  await log(a, 'network.domain.add', domain, { kind, port }, ip(c))
  return c.json(domainView(row, game, await domainTarget(a)), 201)
})

async function ownDomain(a: Access, id: string) {
  const [d] = await sql`select id::text, domain::text, kind, port, status, error, verify_token from custom_domains where id = ${id} and server_id = ${a.server.id}`
  if (!d) throw notFound('Domain')
  return d as DomainRow
}

network.post('/servers/:id/network/domains/:domain/verify', async (c) => {
  const a = await access(c, 'network.domains')
  const d = await ownDomain(a, idParam(c.req.param('domain'), 'Domain'))
  const { game } = await serverInfo(a)
  const target = await domainTarget(a)
  const known = (await sql`select distinct host(ip) as ip from allocations where node_id = ${a.server.node_id}`).map((r: { ip: string }) => r.ip)
  const ips = await nodeIps(target.fqdn, known)
  const error = await verifyDomain({ domain: d.domain, kind: d.kind, token: d.verify_token }, game, { fqdn: target.fqdn, ips })
  const [row] = await sql`
    update custom_domains set status = ${error ? 'failed' : 'active'}, error = ${error}, verified_at = case when ${!error} then now() else verified_at end
    where id = ${d.id} returning id::text, domain::text, kind, port, status, error, verify_token`
  await log(a, error ? 'network.domain.failed' : 'network.domain.verified', d.domain, {}, ip(c))
  return c.json(domainView(row as DomainRow, game, target))
})

network.delete('/servers/:id/network/domains/:domain', async (c) => {
  const a = await access(c, 'network.domains')
  const d = await ownDomain(a, idParam(c.req.param('domain'), 'Domain'))
  await sql`delete from custom_domains where id = ${d.id}`
  await log(a, 'network.domain.remove', d.domain, {}, ip(c))
  return c.body(null, 204)
})
