import { createHmac } from 'node:crypto'
import { webhookEvents, type WebhookEvent } from '../../contract/webhooks'
import { isDemo } from '../demo/mode'
import { open, token } from './crypto'
import { sql, type Sql } from './db'
import { bad } from './http'
import { addressesOf, fetchAt, PrivateAddress } from './net'

export const isHookEvent = (v: unknown): v is WebhookEvent => typeof v === 'string' && (webhookEvents as readonly string[]).includes(v)

const WAITS = [1, 5, 30, 120, 360, 720]
export const MAX_TRIES = WAITS.length + 1
const MAX_WAITING = 5000
const TIMEOUT_MS = 10_000
const GIVE_UP_DAYS = 7

export const waitAfter = (tries: number) => WAITS[Math.min(tries, WAITS.length) - 1] ?? null

export const newSecret = () => `whsec_${token(32)}`

export function signature(secret: string, seconds: number, body: string) {
  return `t=${seconds},v1=${createHmac('sha256', secret).update(`${seconds}.${body}`).digest('hex')}`
}

export function hookUrl(v: unknown, field = 'url'): URL {
  let u: URL
  try {
    u = new URL(typeof v === 'string' ? v.trim() : '')
  } catch {
    throw bad('Enter a full address, like https://example.com/hooks/panel.', field)
  }
  if (u.protocol !== 'https:') throw bad('The address has to start with https.', field)
  if (u.username || u.password) throw bad('Leave the username and password out of the address.', field)
  if (u.href.length > 2000) throw bad('That address is too long.', field)
  u.hash = ''
  return u
}

export async function publicHook(v: unknown, field = 'url'): Promise<URL> {
  const u = hookUrl(v, field)
  try {
    await addressesOf(u.hostname, false)
  } catch (e) {
    throw bad(e instanceof PrivateAddress ? 'That address is on a private network. Webhooks only go to public addresses.' : `${u.hostname} could not be found. Check the spelling.`, field)
  }
  return u
}

export const outgoing = { post: async (url: string, init: RequestInit): Promise<Response> => fetchAt(url, init, await addressesOf(new URL(url).hostname, false)) }

type Job = { id: string; webhook_id: string; event_id: string; event: string; payload: unknown; tries: number; created_at: Date; url_enc: Uint8Array; secret_enc: Uint8Array }
export type Result = { ok: boolean; status: number | null; error: string | null; final?: boolean; ms: number }

export async function deliverOnce(j: Pick<Job, 'event_id' | 'event' | 'payload' | 'created_at' | 'url_enc' | 'secret_enc'>): Promise<Result> {
  const from = Date.now()
  const took = () => Date.now() - from
  let url: string
  let secret: string
  try {
    url = await open(new Uint8Array(j.url_enc))
    secret = await open(new Uint8Array(j.secret_enc))
  } catch {
    return { ok: false, status: null, error: 'The saved address or secret can not be read any more. Save them again.', final: true, ms: took() }
  }
  const text = JSON.stringify({ id: j.event_id, event: j.event, at: new Date(j.created_at).toISOString(), data: j.payload })
  try {
    const res = await outgoing.post(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'Imperium-Webhooks', 'imperium-event': j.event, 'imperium-delivery': j.event_id, 'imperium-signature': signature(secret, Math.floor(Date.now() / 1000), text) },
      body: text,
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    await res.body?.cancel().catch(() => {})
    if (res.status >= 200 && res.status < 300) return { ok: true, status: res.status, error: null, ms: took() }
    return { ok: false, status: res.status, error: res.status >= 300 && res.status < 400 ? 'It answered with a redirect. Use the final address.' : `It answered ${res.status}.`, ms: took() }
  } catch (e) {
    if (e instanceof PrivateAddress) return { ok: false, status: null, error: 'The address now points at a private network, so nothing was sent.', final: true, ms: took() }
    const name = (e as Error)?.name
    return { ok: false, status: null, error: name === 'TimeoutError' || name === 'AbortError' ? `It did not answer within ${TIMEOUT_MS / 1000} seconds.` : 'The connection failed.', ms: took() }
  }
}

async function settle(db: Sql, j: Job, r: Result) {
  if (r.ok) {
    await db`update webhook_deliveries set state = 'sent', status = ${r.status}, error = null, took_ms = ${r.ms}, done_at = now() where id = ${j.id}`
    await db`update webhooks set last_ok_at = now(), failing_since = null, last_error = null where id = ${j.webhook_id}`
    return
  }
  const wait = r.final ? null : waitAfter(j.tries)
  const over = wait === null || j.tries >= MAX_TRIES
  await db`update webhook_deliveries set state = ${over ? 'failed' : 'waiting'}, status = ${r.status}, error = ${r.error}, took_ms = ${r.ms}, done_at = ${over ? new Date() : null}, next_at = now() + make_interval(mins => ${wait ?? 0}) where id = ${j.id}`
  await db`update webhooks set failing_since = coalesce(failing_since, now()), last_error = ${r.error} where id = ${j.webhook_id}`
}

async function claim(db: Sql, only?: string) {
  return (await db`
    with due as (
      select d.id from webhook_deliveries d join webhooks w on w.id = d.webhook_id
      where d.state = 'waiting' and d.next_at <= now() and w.enabled and (${only ?? null}::bigint is null or d.id = ${only ?? null}::bigint)
      order by d.next_at, d.id limit 20 for update of d skip locked)
    update webhook_deliveries d set tries = d.tries + 1, next_at = now() + interval '2 minutes' from due, webhooks w
    where d.id = due.id and w.id = d.webhook_id
    returning d.id::text, d.webhook_id::text, d.event_id::text, d.event, d.payload, d.tries, d.created_at, w.url_enc, w.secret_enc`) as Job[]
}

export async function sendHooks(db: Sql = sql, only?: string) {
  if (isDemo()) return 0
  let sent = 0
  for (let round = 0; round < 50; round++) {
    const jobs = await claim(db, only)
    if (!jobs.length) break
    await Promise.all(
      jobs.map(async (j) => {
        const r = await deliverOnce(j)
        await settle(db, j, r)
        if (r.ok) sent++
      }),
    )
    if (only) break
  }
  return sent
}

let busy: Promise<unknown> | null = null
let again = false

export function kickHooks() {
  if (busy) return void (again = true)
  busy = sendHooks()
    .catch((e) => console.error(`webhooks: ${e instanceof Error ? e.message : e}`))
    .finally(() => {
      busy = null
      if (again) {
        again = false
        kickHooks()
      }
    })
}

export async function hooksSettled() {
  while (busy) await busy
}

export async function queueHook(event: WebhookEvent, data: Record<string, unknown>, db: Sql = sql) {
  if (isDemo()) return 0
  const rows = await db`
    insert into webhook_deliveries (webhook_id, event, payload) select w.id, ${event}, ${data} from webhooks w
    where w.enabled and ${event} = any(w.events) and (select count(*) from webhook_deliveries d where d.webhook_id = w.id and d.state = 'waiting') < ${MAX_WAITING} returning 1`
  if (rows.length && db === sql) kickHooks()
  return rows.length
}

const queued = new Set<Promise<unknown>>()

export function hook(event: WebhookEvent, data: Record<string, unknown>) {
  const p = queueHook(event, data).catch((e) => console.error(`webhook ${event} was not queued: ${e instanceof Error ? e.message : e}`))
  queued.add(p)
  void p.finally(() => queued.delete(p))
}

export async function hooksQueued() {
  while (queued.size) await Promise.allSettled([...queued])
  await hooksSettled()
}

export async function webhookJobs(db: Sql = sql) {
  const sent = await sendHooks(db)
  const off = await db`update webhooks set enabled = false, updated_at = now() where enabled and failing_since < now() - make_interval(days => ${GIVE_UP_DAYS}) returning id::text, name, host, created_by::text`
  for (const w of off) await db`insert into notifications (user_id, kind, title, body) select id, 'plugin', ${`The webhook ${w.name} was turned off`}, ${`${w.host} has not taken anything for ${GIVE_UP_DAYS} days. Check it under Admin, Webhooks.`} from users where admin and suspended_at is null`
  await db`delete from webhook_deliveries where state <> 'waiting' and created_at < now() - interval '30 days'`
  return { sent, turnedOff: off.length }
}
