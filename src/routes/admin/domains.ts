import { Hono } from 'hono'
import type { AdminCustomDomain, AdminDomains, AdminSubdomain } from '../../../contract/platform'
import { admin as requireAdmin } from '../../lib/auth'
import { checkZone, dnsToken } from '../../lib/cloudflare'
import { sql, type Sql } from '../../lib/db'
import { bare, domainOk } from '../../lib/dns'
import { bad, body, conflict, notFound, str } from '../../lib/http'
import { limit } from '../../lib/ratelimit'
import { settingView, updateSettings } from '../../lib/settings'
import { publishFor, queueDnsRemovals } from '../../lib/subdomains'
import { zones as offered } from '../settings/network'
import { audit, idParam, iso, like, pageOf, paging } from './common'

export const domains = new Hono()

async function summary(): Promise<AdminDomains> {
  const saved = await settingView<{ zone: string; zones: string[]; cloudflareToken: { set: boolean } }>('domains')
  const [list, token, counts] = await Promise.all([offered(), dnsToken(), sql`select zone, count(*)::int as n, count(*) filter (where state = 'failed')::int as failed from subdomains group by zone`])
  return {
    token: saved.cloudflareToken.set ? 'saved' : token ? 'server' : null,
    zones: list.map((zone) => ({ zone, subdomains: counts.find((r: { zone: string }) => r.zone === zone)?.n ?? 0 })),
    fromServer: !saved.zone && !saved.zones.length && list.length > 0,
    failing: counts.reduce((a: number, r: { failed: number }) => a + r.failed, 0),
  }
}

domains.get('/admin/domains', async (c) => c.json(await summary()))

domains.put('/admin/domains', async (c) => {
  const user = requireAdmin(c)
  const b = await body(c)
  for (const k of Object.keys(b)) if (k !== 'zones' && k !== 'token') throw bad(`${k} is not a setting.`, k)
  const change: Record<string, unknown> = {}
  if (b.zones !== undefined) Object.assign(change, { zone: '', zones: b.zones })
  if (b.token !== undefined) change.cloudflareToken = b.token
  if (!Object.keys(change).length) throw bad('Send zones or a token.')
  await sql.begin(async (tx) => {
    const r = await updateSettings({ domains: change }, user.id, tx)
    await audit(c, 'domains.update', '', r.before, r.after, tx)
  })
  return c.json(await summary())
})

domains.post('/admin/domains/check', async (c) => {
  requireAdmin(c)
  limit('domains:check', 30, 10 * 60_000)
  const zone = bare(str((await body(c)).zone, 'zone', { max: 253 }))
  if (!domainOk(zone)) throw bad('Use a domain like example.com.', 'zone')
  return c.json(await checkZone(zone))
})

const server = (r: any) => ({ id: r.short_id, name: r.server })

domains.get('/admin/domains/subdomains', async (c) => {
  const { limit: n, cursor } = paging(c)
  const q = like(c.req.query('q'))
  const failed = c.req.query('state') === 'failed'
  const rows = await sql`
    select d.id::text, d.name, d.zone, d.state, d.error, d.changed_at, s.short_id, s.name as server, u.username::text as owner from subdomains d join servers s on s.id = d.server_id join users u on u.id = s.owner_id
    where (${cursor}::bigint is null or d.id < ${cursor}::bigint) and (not ${failed} or d.state = 'failed') and (${q}::text is null or d.name || '.' || d.zone ilike ${q} or s.name ilike ${q} or u.username::text ilike ${q})
    order by d.id desc limit ${n + 1}`
  return c.json(pageOf(rows.map((r: any): AdminSubdomain => ({ id: r.id, address: `${r.name}.${r.zone}`, server: server(r), owner: r.owner, state: r.state, error: r.error, changedAt: iso(r.changed_at)! })), n))
})

domains.post('/admin/domains/subdomains/:subdomain/retry', async (c) => {
  requireAdmin(c)
  const id = idParam(c, 'subdomain', 'Subdomain')
  if (!(await dnsToken())) throw conflict('Add a Cloudflare token first.')
  limit('domains:retry', 60, 10 * 60_000)
  const [d] = await sql`update subdomains set state = 'waiting', error = null, tries = 0, next_at = now() where id = ${id} returning server_id::text`
  if (!d) throw notFound('Subdomain')
  const r = await publishFor(d.server_id)
  return c.json({ state: r?.state ?? 'waiting', error: r?.error ?? null })
})

domains.delete('/admin/domains/subdomains/:subdomain', async (c) => {
  requireAdmin(c)
  const id = idParam(c, 'subdomain', 'Subdomain')
  await sql.begin(async (tx) => {
    const [d] = await tx`select d.server_id::text, d.name || '.' || d.zone as address, s.short_id from subdomains d join servers s on s.id = d.server_id where d.id = ${id} for update of d`
    if (!d) throw notFound('Subdomain')
    await queueDnsRemovals(tx as unknown as Sql, [d.server_id])
    await tx`delete from subdomains where id = ${id}`
    await audit(c, 'domains.subdomain_remove', d.address, { server: d.short_id }, null, tx)
  })
  return c.body(null, 204)
})

domains.get('/admin/domains/custom', async (c) => {
  const { limit: n, cursor } = paging(c)
  const q = like(c.req.query('q'))
  const rows = await sql`
    select d.id::text, d.domain::text, d.kind, d.status, d.error, d.created_at, s.short_id, s.name as server, u.username::text as owner from custom_domains d join servers s on s.id = d.server_id join users u on u.id = s.owner_id
    where (${cursor}::bigint is null or d.id < ${cursor}::bigint) and (${q}::text is null or d.domain::text ilike ${q} or s.name ilike ${q} or u.username::text ilike ${q}) order by d.id desc limit ${n + 1}`
  return c.json(pageOf(rows.map((r: any): AdminCustomDomain => ({ id: r.id, domain: r.domain, kind: r.kind, server: server(r), owner: r.owner, status: r.status, error: r.error, createdAt: iso(r.created_at)! })), n))
})

domains.delete('/admin/domains/custom/:domain', async (c) => {
  requireAdmin(c)
  const id = idParam(c, 'domain', 'Domain')
  await sql.begin(async (tx) => {
    const [d] = await tx`delete from custom_domains d using servers s where d.id = ${id} and s.id = d.server_id returning d.domain::text, s.short_id`
    if (!d) throw notFound('Domain')
    await audit(c, 'domains.custom_remove', d.domain, { server: d.short_id }, null, tx)
  })
  return c.body(null, 204)
})
