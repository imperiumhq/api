import type { AdminAnnouncement, Announcement } from '../../contract/platform'
import { sql } from './db'
import { bad, bool, str } from './http'
import { httpUrl } from './settings'

const iso = (t: Date | string) => new Date(t).toISOString()

export const announcement = (r: any): Announcement => ({ id: r.id, title: r.title, body: r.body, tone: r.tone, link: r.link_url ? { label: r.link_label || 'Read more', url: r.link_url } : null, dismissible: r.dismissible })

export const stateOf = (startsAt: Date | string, endsAt: Date | string | null, now = Date.now()): AdminAnnouncement['state'] => (new Date(startsAt).getTime() > now ? 'planned' : endsAt && new Date(endsAt).getTime() <= now ? 'over' : 'showing')

export const adminAnnouncement = (r: any): AdminAnnouncement => ({ ...announcement(r), audience: r.audience, nodes: r.nodes, games: r.games, startsAt: iso(r.starts_at), endsAt: r.ends_at ? iso(r.ends_at) : null, state: stateOf(r.starts_at, r.ends_at), dismissed: r.dismissed, createdBy: r.created_by ?? null, createdAt: iso(r.created_at) })

export const announcementsFor = async (u: { id: string; admin: boolean; adminRoleId: string | null }) =>
  (await sql`
    select a.id::text, a.title, a.body, a.tone, a.link_label, a.link_url, a.dismissible from announcements a
    where a.starts_at <= now() and (a.ends_at is null or a.ends_at > now())
      and not (a.dismissible and exists (select 1 from announcement_dismissals d where d.announcement_id = a.id and d.user_id = ${u.id}))
      and (a.audience = 'everyone' or (a.audience = 'staff' and ${u.admin || !!u.adminRoleId})
        or (a.audience = 'servers' and exists (select 1 from servers s where (s.owner_id = ${u.id} or exists (select 1 from server_members m where m.server_id = s.id and m.user_id = ${u.id}))
          and (cardinality(a.nodes) = 0 or s.node_id = any(a.nodes)) and (cardinality(a.games) = 0 or s.game = any(a.games)))))
    order by case a.tone when 'bad' then 0 when 'warn' then 1 else 2 end, a.starts_at desc limit 5`).map(announcement)

const TONES = ['info', 'warn', 'bad']
const AUDIENCES = ['everyone', 'servers', 'staff']

function when(v: unknown, field: string) {
  const d = new Date(typeof v === 'string' ? v : NaN)
  if (Number.isNaN(d.getTime())) throw bad(`${field} must be a date.`, field)
  return d
}

function ids(v: unknown, field: string, ok: RegExp) {
  if (v === undefined || v === null) return []
  if (!Array.isArray(v) || v.length > 200) throw bad(`${field} must be a list.`, field)
  return [...new Set(v)].map((x) => {
    if (typeof x !== 'string' || !ok.test(x)) throw bad(`${field} has an entry that is not valid.`, field)
    return x
  })
}

export function announcementInput(b: Record<string, unknown>) {
  const tone = b.tone === undefined ? 'info' : String(b.tone)
  if (!TONES.includes(tone)) throw bad('tone must be info, warn or bad.', 'tone')
  const audience = b.audience === undefined ? 'everyone' : String(b.audience)
  if (!AUDIENCES.includes(audience)) throw bad('audience must be everyone, servers or staff.', 'audience')
  const link = (b.link ?? null) as { label?: unknown; url?: unknown } | null
  const url = link ? str(link.url, 'link.url', { max: 500, optional: true }) : ''
  if (url && !httpUrl(url)) throw bad('Use a full address, like https://example.com.', 'link.url')
  const startsAt = b.startsAt ? when(b.startsAt, 'startsAt') : new Date()
  const endsAt = b.endsAt ? when(b.endsAt, 'endsAt') : null
  if (endsAt && endsAt <= startsAt) throw bad('It has to end after it starts.', 'endsAt')
  const mine = audience === 'servers'
  return {
    title: str(b.title, 'title', { max: 120 }),
    body: str(b.body, 'body', { max: 1000, optional: true }),
    tone,
    audience,
    linkUrl: url,
    linkLabel: url ? str(link!.label, 'link.label', { max: 40, optional: true }) : '',
    nodes: mine ? ids(b.nodes, 'nodes', /^\d{1,18}$/) : [],
    games: mine ? ids(b.games, 'games', /^[a-z0-9_-]{1,64}$/) : [],
    dismissible: b.dismissible === undefined ? true : bool(b.dismissible, 'dismissible'),
    startsAt,
    endsAt,
  }
}
