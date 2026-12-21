import { Hono, type Context } from 'hono'
import type { Webhook, WebhookDelivery } from '../../../contract/webhooks'
import { admin as requireAdmin } from '../../lib/auth'
import { seal } from '../../lib/crypto'
import { sql } from '../../lib/db'
import { bad, body, bool, conflict, notFound, str } from '../../lib/http'
import { limit } from '../../lib/ratelimit'
import { isHookEvent, kickHooks, newSecret, publicHook, sendHooks } from '../../lib/webhooks'
import { audit, idParam, iso, pageOf, paging } from './common'

export const webhooks = new Hono()

const MAX_HOOKS = 20

const view = (r: any): Webhook => ({ id: r.id, name: r.name, host: r.host, events: r.events, enabled: r.enabled, createdBy: r.created_by ?? null, createdAt: iso(r.created_at)!, lastOkAt: iso(r.last_ok_at), failingSince: iso(r.failing_since), lastError: r.last_error, waiting: r.waiting })

const rows = (id: string | null) => sql`
  select w.id::text, w.name, w.host, w.events, w.enabled, u.username::text as created_by, w.created_at, w.last_ok_at, w.failing_since, w.last_error,
    (select count(*)::int from webhook_deliveries d where d.webhook_id = w.id and d.state = 'waiting') as waiting
  from webhooks w left join users u on u.id = w.created_by where (${id}::bigint is null or w.id = ${id}::bigint) order by w.id`

async function one(c: Context) {
  const [r] = await rows(idParam(c, 'webhook', 'Webhook'))
  if (!r) throw notFound('Webhook')
  return view(r)
}

function events(v: unknown) {
  if (!Array.isArray(v) || !v.length) throw bad('Pick at least one event.', 'events')
  return [...new Set(v)].map((e) => {
    if (!isHookEvent(e)) throw bad(`${String(e).slice(0, 60)} is not an event.`, 'events')
    return e
  })
}

webhooks.get('/admin/webhooks', async (c) => c.json((await rows(null)).map(view)))

webhooks.post('/admin/webhooks', async (c) => {
  const actor = requireAdmin(c)
  const b = await body(c)
  const name = str(b.name, 'name', { max: 64 })
  const on = events(b.events)
  const url = await publicHook(b.url)
  const [{ n }] = await sql`select count(*)::int as n from webhooks`
  if (n >= MAX_HOOKS) throw conflict(`A panel can have at most ${MAX_HOOKS} webhooks.`)
  const secret = newSecret()
  const [made] = await sql.begin(async (tx) => {
    const r = await tx`insert into webhooks (name, url_enc, host, secret_enc, events, created_by) values (${name}, ${await seal(url.href)}, ${url.host}, ${await seal(secret)}, ${sql.array(on, 'TEXT')}, ${actor.id}) returning id::text`
    await audit(c, 'webhooks.create', name, null, { host: url.host, events: on }, tx)
    return r
  })
  return c.json({ webhook: view((await rows(made!.id))[0]), secret }, 201)
})

webhooks.patch('/admin/webhooks/:webhook', async (c) => {
  requireAdmin(c)
  const was = await one(c)
  const b = await body(c)
  const name = b.name === undefined ? was.name : str(b.name, 'name', { max: 64 })
  const on = b.events === undefined ? was.events : events(b.events)
  const enabled = b.enabled === undefined ? was.enabled : bool(b.enabled, 'enabled')
  const url = b.url === undefined || b.url === '' ? null : await publicHook(b.url)
  await sql.begin(async (tx) => {
    await tx`update webhooks set name = ${name}, events = ${sql.array(on, 'TEXT')}, enabled = ${enabled}, updated_at = now(),
      failing_since = case when ${enabled && !was.enabled} then null else failing_since end where id = ${was.id}`
    if (url) await tx`update webhooks set url_enc = ${await seal(url.href)}, host = ${url.host}, failing_since = null, last_error = null where id = ${was.id}`
    if (!enabled) await tx`update webhook_deliveries set state = 'failed', error = 'The webhook was turned off.', done_at = now() where webhook_id = ${was.id} and state = 'waiting'`
    await audit(c, 'webhooks.update', was.name, { name: was.name, host: was.host, events: was.events, enabled: was.enabled }, { name, host: url?.host ?? was.host, events: on, enabled, ...(url ? { address: 'changed' } : {}) }, tx)
  })
  return c.json(await one(c))
})

webhooks.delete('/admin/webhooks/:webhook', async (c) => {
  requireAdmin(c)
  const was = await one(c)
  await sql.begin(async (tx) => {
    await tx`delete from webhooks where id = ${was.id}`
    await audit(c, 'webhooks.delete', was.name, { host: was.host, events: was.events }, null, tx)
  })
  return c.body(null, 204)
})

webhooks.post('/admin/webhooks/:webhook/secret', async (c) => {
  requireAdmin(c)
  const was = await one(c)
  const secret = newSecret()
  await sql.begin(async (tx) => {
    await tx`update webhooks set secret_enc = ${await seal(secret)}, updated_at = now() where id = ${was.id}`
    await audit(c, 'webhooks.secret', was.name, null, null, tx)
  })
  return c.json({ secret })
})

const delivery = (r: any): WebhookDelivery => ({ id: r.id, eventId: r.event_id, event: r.event, state: r.state, tries: r.tries, status: r.status, error: r.error, tookMs: r.took_ms, nextAt: r.state === 'waiting' ? iso(r.next_at) : null, at: iso(r.created_at)!, doneAt: iso(r.done_at), payload: r.payload })

const deliveries = (hook: string, id: string | null, cursor: string | null, state: string | null, n: number) => sql`
  select id::text, event_id::text, event, state, tries, status, error, took_ms, next_at, created_at, done_at, payload from webhook_deliveries
  where webhook_id = ${hook} and (${id}::bigint is null or id = ${id}::bigint) and (${cursor}::bigint is null or id < ${cursor}::bigint) and (${state}::text is null or state = ${state}) order by webhook_deliveries.id desc limit ${n}`

webhooks.get('/admin/webhooks/:webhook/deliveries', async (c) => {
  const w = await one(c)
  const { limit: n, cursor } = paging(c)
  const state = c.req.query('state') || null
  if (state && !['waiting', 'sent', 'failed'].includes(state)) throw bad('state must be waiting, sent or failed.', 'state')
  return c.json(pageOf((await deliveries(w.id, null, cursor, state, n + 1)).map(delivery), n))
})

webhooks.post('/admin/webhooks/:webhook/test', async (c) => {
  requireAdmin(c)
  const w = await one(c)
  if (!w.enabled) throw conflict('Turn the webhook on first.')
  limit(`webhook:test:${w.id}`, 20, 10 * 60_000)
  const [d] = await sql`insert into webhook_deliveries (webhook_id, event, payload, tries) values (${w.id}, 'ping', ${{ message: 'It works.' }}, 0) returning id::text`
  await sendHooks(sql, d.id)
  await sql`update webhook_deliveries set state = 'failed', done_at = now() where id = ${d.id} and state = 'waiting'`
  return c.json(delivery((await deliveries(w.id, d.id, null, null, 1))[0]))
})

webhooks.post('/admin/webhooks/:webhook/deliveries/:delivery/retry', async (c) => {
  requireAdmin(c)
  const w = await one(c)
  if (!w.enabled) throw conflict('Turn the webhook on first.')
  limit(`webhook:retry:${w.id}`, 60, 10 * 60_000)
  const [d] = await sql`update webhook_deliveries set state = 'waiting', tries = 0, next_at = now(), done_at = null where id = ${idParam(c, 'delivery', 'Delivery')} and webhook_id = ${w.id} and event <> 'ping' returning id::text`
  if (!d) throw notFound('Delivery')
  kickHooks()
  return c.json({ queued: true }, 202)
})
