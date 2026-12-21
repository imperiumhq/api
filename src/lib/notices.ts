import type { NoticeKind, NotificationSettings, QuietHours } from '../../contract/types'
import { isDemo } from '../demo/mode'
import { open, seal } from './crypto'
import { sql, type Sql } from './db'
import { brand, mails, siteLink, trySend } from './mail'
import { addressesOf, fetchAt } from './net'
import { GAP_MINUTES, MAX_TRIES, noticeKinds, prefOf, quietUntil, retryIn, staffKinds } from './notice-rules'
import { mailReady } from './settings'

export type Channel = 'email' | 'discord'

export const DISCORD_HOOK = /^https:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/api\/webhooks\/\d{5,25}\/[A-Za-z0-9_-]{20,128}$/

export const discord = {
  post: async (url: string, payload: unknown): Promise<Response> =>
    fetchAt(`${url}?wait=true`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(15_000) }, await addressesOf(new URL(url).hostname, false)),
}

export type Item = { title: string; body: string; link: string }
type Outcome = { ok: true } | { ok: false; gone: boolean; waitSecs?: number; error: string }

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

export async function toDiscord(url: string, items: Item[]): Promise<Outcome> {
  const b = await brand()
  const color = parseInt((b.accent || '#2563ff').slice(1), 16)
  let res: Response
  try {
    res = await discord.post(url, { username: clip(b.name.replace(/discord|clyde/gi, '').trim() || 'Panel', 80), allowed_mentions: { parse: [] }, embeds: items.slice(0, 10).map((i) => ({ title: clip(i.title, 250), description: clip(i.body, 1500), url: i.link, color })) })
  } catch {
    return { ok: false, gone: false, error: 'Discord could not be reached.' }
  }
  const wait = Number(res.headers.get('retry-after'))
  await res.body?.cancel().catch(() => {})
  if (res.status >= 200 && res.status < 300) return { ok: true }
  if ([401, 403, 404].includes(res.status)) return { ok: false, gone: true, error: 'Discord says this webhook does not exist any more. Make a new one and save it here.' }
  return { ok: false, gone: false, error: `Discord answered ${res.status}.`, ...(res.status === 429 && wait > 0 ? { waitSecs: Math.min(3600, Math.ceil(wait)) } : {}) }
}

export async function toEmail(to: string, items: Item[]): Promise<Outcome> {
  const r = await trySend(mails.notices(to, items, await siteLink('/account/notifications')))
  return r.sent ? { ok: true } : { ok: false, gone: r.code === 'mail_unconfigured', error: r.reason }
}

export async function hookOf(u: { notify_webhook_enc: Uint8Array | null; notify_webhook_url: string | null }) {
  if (!u.notify_webhook_enc) return u.notify_webhook_url
  try {
    return await open(new Uint8Array(u.notify_webhook_enc))
  } catch {
    return null
  }
}

export async function noticeSettings(userId: string): Promise<NotificationSettings> {
  const [u] = await sql`select admin, email_verified_at is not null as verified, quiet_hours, notify_webhook_url, notify_webhook_enc, notify_webhook_error from users where id = ${userId}`
  const rows = (await sql`select event, email, push, discord from notification_prefs where user_id = ${userId}`) as { event: string; email: boolean; push: boolean; discord: boolean }[]
  const kinds: readonly NoticeKind[] = u?.admin ? [...noticeKinds, ...staffKinds] : noticeKinds
  const ready = await mailReady()
  return {
    prefs: kinds.map((k) => prefOf(k, rows.find((r) => r.event === k))),
    email: { ready: ready && !!u?.verified, reason: !ready ? 'off' : u?.verified ? null : 'unverified' },
    discord: { set: !!(u?.notify_webhook_enc || u?.notify_webhook_url), error: u?.notify_webhook_error ?? null },
    quietHours: (u?.quiet_hours as QuietHours | null) ?? null,
  }
}

export async function saveHook(userId: string, url: string | null, db: Sql = sql) {
  await db`update users set notify_webhook_url = null, notify_webhook_enc = ${url === null ? null : await seal(url)}, notify_webhook_error = null where id = ${userId}`
}

type Fresh = { id: string; user_id: string; kind: NoticeKind; mailed: boolean; old: boolean; suspended: boolean; verified: boolean; hook: boolean; quiet_hours: QuietHours | null; pref: { email: boolean; push: boolean; discord: boolean } | null }

export async function routeNotices(db: Sql = sql, now = new Date()) {
  const ready = !isDemo() && (await mailReady(db))
  return db.begin(async (tx) => {
    const rows = (await tx`
      select n.id::text, n.user_id::text, n.kind, n.mailed, n.created_at < now() - interval '1 day' as old, u.suspended_at is not null as suspended, u.email_verified_at is not null as verified,
        (u.notify_webhook_enc is not null or u.notify_webhook_url is not null) and u.notify_webhook_error is null as hook, u.quiet_hours,
        (select jsonb_build_object('email', p.email, 'push', p.push, 'discord', p.discord) from notification_prefs p where p.user_id = n.user_id and p.event = n.kind) as pref
      from notifications n join users u on u.id = n.user_id where n.routed_at is null order by n.id limit 500 for update of n skip locked`) as Fresh[]
    let made = 0
    for (const n of rows) {
      if (n.old || n.suspended || isDemo()) continue
      const want = prefOf(n.kind, n.pref ?? undefined)
      const at = quietUntil(n.quiet_hours, now) ?? now
      const channels: Channel[] = [...(want.email && ready && n.verified && !n.mailed ? (['email'] as const) : []), ...(want.discord && n.hook ? (['discord'] as const) : [])]
      for (const ch of channels) {
        await tx`insert into notification_sends (notification_id, user_id, channel, next_at) values (${n.id}, ${n.user_id}, ${ch}, ${at}) on conflict do nothing`
        made++
      }
    }
    if (rows.length) await tx`update notifications set routed_at = now() where id = any(${sql.array(rows.map((r) => r.id), 'TEXT')}::bigint[])`
    return made
  })
}

type Due = { user_id: string; channel: Channel }
type Taken = { id: string; tries: number; title: string; body: string; short_id: string | null }

async function sendGroup(db: Sql, g: Due) {
  const [soon] = await db`select max(done_at) + make_interval(mins => ${GAP_MINUTES}) as at from notification_sends where user_id = ${g.user_id} and channel = ${g.channel} and state = 'sent' having max(done_at) > now() - make_interval(mins => ${GAP_MINUTES})`
  if (soon) {
    await db`update notification_sends set next_at = ${soon.at} where user_id = ${g.user_id} and channel = ${g.channel} and state = 'waiting' and next_at < ${soon.at}`
    return 0
  }
  const taken = (await db`
    with mine as (select id from notification_sends where user_id = ${g.user_id} and channel = ${g.channel} and state = 'waiting' and next_at <= now() order by id limit 10 for update skip locked)
    update notification_sends s set tries = s.tries + 1, next_at = now() + interval '5 minutes'
    from mine, notifications n left join servers v on v.id = n.server_id where s.id = mine.id and n.id = s.notification_id returning s.id::text, s.tries, n.title, n.body, v.short_id`) as Taken[]
  if (!taken.length) return 0
  taken.sort((a, b) => Number(a.id) - Number(b.id))
  const ids = sql.array(taken.map((t) => t.id), 'TEXT')
  const [u] = await db`select email::text, notify_webhook_url, notify_webhook_enc from users where id = ${g.user_id} and suspended_at is null`
  const items = await Promise.all(taken.map(async (t) => ({ title: t.title, body: t.body, link: await siteLink(t.short_id ? `/servers/${t.short_id}` : '/notifications') })))
  const url = u && g.channel === 'discord' ? await hookOf(u as never) : null
  const r: Outcome = !u || (g.channel === 'discord' && !url) ? { ok: false, gone: true, error: 'There is nowhere to send it.' } : g.channel === 'email' ? await toEmail(u.email, items) : await toDiscord(url!, items)
  if (r.ok) {
    await db`update notification_sends set state = 'sent', done_at = now(), error = null where id = any(${ids}::bigint[])`
    return taken.length
  }
  if (r.gone && g.channel === 'discord' && url) await db`update users set notify_webhook_error = ${r.error} where id = ${g.user_id}`
  for (const t of taken) {
    const last = r.gone || t.tries >= MAX_TRIES
    await db`update notification_sends set state = ${last ? 'failed' : 'waiting'}, error = ${r.error}, done_at = ${last ? new Date() : null}, next_at = now() + make_interval(secs => ${r.waitSecs ?? retryIn(t.tries) * 60}) where id = ${t.id}`
  }
  return 0
}

export async function sendNotices(db: Sql = sql) {
  if (isDemo()) return 0
  const due = (await db`select user_id::text, channel, min(next_at) as at from notification_sends where state = 'waiting' and next_at <= now() group by 1, 2 order by at limit 200`) as Due[]
  let sent = 0
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(4, due.length) }, async () => {
      while (next < due.length) sent += await sendGroup(db, due[next++]!)
    }),
  )
  return sent
}

async function sealHooks(db: Sql) {
  const rows = (await db`select id::text, notify_webhook_url as url from users where notify_webhook_url is not null limit 200`) as { id: string; url: string }[]
  for (const r of rows) await db`update users set notify_webhook_enc = ${await seal(r.url)}, notify_webhook_url = null where id = ${r.id} and notify_webhook_url = ${r.url}`
}

export async function notices(db: Sql = sql) {
  await sealHooks(db)
  const routed = await routeNotices(db)
  const sent = await sendNotices(db)
  await db`delete from notification_sends where state <> 'waiting' and done_at < now() - interval '7 days'`
  return { routed, sent }
}

export async function notify(n: { user: string; kind: NoticeKind; title: string; body: string; server?: string | null }, db: Sql = sql) {
  await db`insert into notifications (user_id, server_id, kind, title, body) values (${n.user}, ${n.server ?? null}, ${n.kind}, ${n.title.slice(0, 200)}, ${n.body.slice(0, 2000)})`
}
