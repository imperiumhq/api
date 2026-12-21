import { Hono } from 'hono'
import type { AdminApiKey } from '../../../contract/types'
import { sql } from '../../lib/db'
import { bad, body, forbidden, notFound, str } from '../../lib/http'
import { addresses, everyKey, keyInput, keyView, makeKey } from '../../lib/keys'
import { browser } from '../account'
import { audit, idParam, like, pageOf, paging } from './common'

export const apiKeys = new Hono()

const adminKey = (r: any): AdminApiKey => ({ ...keyView(r), application: r.application, owner: { id: r.owner_id, username: r.owner, suspended: r.suspended } })

apiKeys.get('/admin/api-keys', async (c) => {
  const asked = c.req.query('kind') || null
  const kind = asked === 'application' || asked === 'personal' ? asked : null
  if (asked && !kind) throw bad('kind must be application or personal.', 'kind')
  const { limit, cursor } = paging(c)
  return c.json(pageOf((await everyKey({ kind, q: like(c.req.query('q')), cursor, limit })).map(adminKey), limit))
})

apiKeys.post('/admin/api-keys', async (c) => {
  const { user } = browser(c)
  if (!user.admin) throw forbidden('Only full admins can make keys for the panel.')
  const want = await keyInput(await body(c), user)
  const made = await makeKey(user.id, want, true)
  await audit(c, 'api_keys.create', want.name, null, { prefix: made.key.prefix, scopes: want.scopes, allowedIps: made.key.allowedIps, expiresAt: made.key.expiresAt })
  return c.json({ key: { ...made.key, application: true, owner: { id: user.id, username: user.username, suspended: false } } satisfies AdminApiKey, token: made.token }, 201)
})

apiKeys.patch('/admin/api-keys/:key', async (c) => {
  browser(c)
  const id = idParam(c, 'key', 'API key')
  const b = await body(c)
  const name = b.name === undefined ? null : str(b.name, 'name', { max: 64 })
  const allowed = b.allowedIps === undefined ? null : addresses(b.allowedIps)
  if (name === null && allowed === null) throw bad('Send a name or allowedIps.')
  const [was] = await sql`select name, allowed_ips::text[] as allowed_ips from api_keys where id = ${id} and application`
  if (!was) throw notFound('API key')
  await sql.begin(async (tx) => {
    await tx`update api_keys set name = coalesce(${name}::text, name),
      allowed_ips = case when ${allowed !== null} then (select coalesce(array_agg(network(x::inet)), '{}') from unnest(${sql.array(allowed ?? [], 'TEXT')}) x) else allowed_ips end where id = ${id}`
    await audit(c, 'api_keys.update', was.name, { name: was.name, allowedIps: was.allowed_ips }, { name: name ?? was.name, allowedIps: allowed ?? was.allowed_ips }, tx)
  })
  const [r] = await sql`select k.id::text, k.name, k.prefix, k.scopes, k.allowed_ips::text[] as allowed_ips, k.created_at, k.used_at, host(k.used_ip) as used_ip, k.expires_at, k.application, u.id::text as owner_id, u.username::text as owner, u.suspended_at is not null as suspended from api_keys k join users u on u.id = k.user_id where k.id = ${id}`
  return c.json(adminKey(r))
})

apiKeys.delete('/admin/api-keys/:key', async (c) => {
  browser(c)
  const id = idParam(c, 'key', 'API key')
  await sql.begin(async (tx) => {
    const [k] = await tx`delete from api_keys k using users u where k.id = ${id} and u.id = k.user_id returning k.name, k.prefix, k.application, u.username::text as owner`
    if (!k) throw notFound('API key')
    await audit(c, 'api_keys.delete', k.name, { prefix: k.prefix, owner: k.owner, application: k.application }, null, tx)
  })
  return c.body(null, 204)
})
