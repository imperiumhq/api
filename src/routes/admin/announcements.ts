import { Hono } from 'hono'
import { admin as requireAdmin, me } from '../../lib/auth'
import { adminAnnouncement, announcementInput, announcementsFor } from '../../lib/announcements'
import { sql } from '../../lib/db'
import { body, conflict, notFound } from '../../lib/http'
import { browser } from '../account'
import { audit, idParam } from './common'

export const announcements = new Hono()

const rows = (id: string | null) => sql`
  select a.id::text, a.title, a.body, a.tone, a.link_label, a.link_url, a.audience, a.nodes::text[] as nodes, a.games, a.dismissible, a.starts_at, a.ends_at, a.created_at, u.username::text as created_by,
    (select count(*)::int from announcement_dismissals d where d.announcement_id = a.id) as dismissed
  from announcements a left join users u on u.id = a.created_by where (${id}::bigint is null or a.id = ${id}::bigint) order by a.starts_at desc, a.id desc limit 200`

async function one(id: string) {
  const [r] = await rows(id)
  if (!r) throw notFound('Announcement')
  return adminAnnouncement(r)
}

const brief = (a: { title: string; audience: string; startsAt: string | Date; endsAt: string | Date | null }) => ({ title: a.title, audience: a.audience, startsAt: new Date(a.startsAt).toISOString(), endsAt: a.endsAt ? new Date(a.endsAt).toISOString() : null })

announcements.get('/announcements', async (c) => c.json(await announcementsFor(me(c))))

announcements.post('/announcements/:announcement/dismiss', async (c) => {
  const { user } = browser(c)
  const id = idParam(c, 'announcement', 'Announcement')
  const [a] = await sql`select dismissible from announcements where id = ${id} and starts_at <= now()`
  if (!a) throw notFound('Announcement')
  if (!a.dismissible) throw conflict('This announcement stays until it ends.')
  await sql`insert into announcement_dismissals (announcement_id, user_id) values (${id}, ${user.id}) on conflict do nothing`
  return c.body(null, 204)
})

announcements.get('/admin/announcements', async (c) => c.json((await rows(null)).map(adminAnnouncement)))

announcements.post('/admin/announcements', async (c) => {
  const actor = requireAdmin(c)
  const a = announcementInput(await body(c))
  const id = await sql.begin(async (tx) => {
    const [r] = await tx`insert into announcements (title, body, tone, link_label, link_url, audience, nodes, games, dismissible, starts_at, ends_at, created_by)
      values (${a.title}, ${a.body}, ${a.tone}, ${a.linkLabel}, ${a.linkUrl}, ${a.audience}, ${sql.array(a.nodes, 'TEXT')}::bigint[], ${sql.array(a.games, 'TEXT')}, ${a.dismissible}, ${a.startsAt}, ${a.endsAt}, ${actor.id}) returning id::text`
    await audit(c, 'announcements.create', a.title, null, brief(a), tx)
    return r.id as string
  })
  return c.json(await one(id), 201)
})

announcements.put('/admin/announcements/:announcement', async (c) => {
  requireAdmin(c)
  const was = await one(idParam(c, 'announcement', 'Announcement'))
  const b = await body(c)
  const a = announcementInput({ ...b, startsAt: b.startsAt ?? was.startsAt })
  await sql.begin(async (tx) => {
    await tx`update announcements set title = ${a.title}, body = ${a.body}, tone = ${a.tone}, link_label = ${a.linkLabel}, link_url = ${a.linkUrl}, audience = ${a.audience}, nodes = ${sql.array(a.nodes, 'TEXT')}::bigint[], games = ${sql.array(a.games, 'TEXT')},
      dismissible = ${a.dismissible}, starts_at = ${a.startsAt}, ends_at = ${a.endsAt}, updated_at = now() where id = ${was.id}`
    if (b.showAgain === true) await tx`delete from announcement_dismissals where announcement_id = ${was.id}`
    await audit(c, 'announcements.update', was.title, brief(was), brief(a), tx)
  })
  return c.json(await one(was.id))
})

announcements.delete('/admin/announcements/:announcement', async (c) => {
  requireAdmin(c)
  const was = await one(idParam(c, 'announcement', 'Announcement'))
  await sql.begin(async (tx) => {
    await tx`delete from announcements where id = ${was.id}`
    await audit(c, 'announcements.delete', was.title, brief(was), null, tx)
  })
  return c.body(null, 204)
})
