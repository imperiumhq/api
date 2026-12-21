import { Hono } from 'hono'
import { allPermissions, type Permission } from '../../../contract/permissions'
import type { Invite, Member } from '../../../contract/types'
import { hash, token } from '../../lib/crypto'
import { sql } from '../../lib/db'
import { ApiError, bad, body, conflict, forbidden, notFound, str } from '../../lib/http'
import { mails, pages, send, siteLink } from '../../lib/mail'
import { limit } from '../../lib/ratelimit'
import { access, log, type Access } from '../../lib/servers'
import { ip, iso } from './common'

export const people = new Hono()

const INVITE_DAYS = 7

function perms(v: unknown, a: Access): Permission[] {
  if (!Array.isArray(v)) throw bad('Pick the permissions to give.', 'permissions')
  const out = new Set<Permission>()
  for (const p of v) {
    if (typeof p !== 'string' || !allPermissions.includes(p as Permission)) throw bad(`${typeof p === 'string' ? p : 'That'} isn't a permission.`, 'permissions')
    out.add(p as Permission)
  }
  if (!out.size) throw bad('Pick at least one permission.', 'permissions')
  const extra = [...out].filter((p) => !a.permissions.includes(p))
  if (extra.length) throw forbidden(`You can only give access you have yourself. You don't have ${extra.join(', ')}.`)
  return allPermissions.filter((p) => out.has(p))
}

function email(v: unknown) {
  const e = str(v, 'email', { max: 254 }).toLowerCase()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw bad('Enter a valid email address.', 'email')
  return e
}

type MemberRow = { id: string; user_id: string; username: string; email: string; permissions: string[]; created_at: string }

const memberRows = (serverId: string) => sql`
  select m.id::text, u.id::text as user_id, u.username::text, u.email::text, m.permissions, m.created_at
  from server_members m join users u on u.id = m.user_id where m.server_id = ${serverId} order by m.created_at, m.id` as Promise<MemberRow[]>

const member = (r: MemberRow): Member => ({ id: r.id, user: { id: r.user_id, username: r.username, email: r.email }, permissions: r.permissions, createdAt: iso(r.created_at)! })

people.get('/servers/:id/people', async (c) => {
  const a = await access(c, 'people.read')
  const [o] = await sql`select u.id::text, u.username::text, u.email::text from users u where u.id = ${a.server.owner_id}`
  const invites = await sql`select email::text, permissions, expires_at from server_invites where server_id = ${a.server.id} and accepted_at is null and expires_at > now() order by expires_at`
  return c.json({
    owner: o ? { id: o.id, username: o.username, email: o.email } : null,
    members: (await memberRows(a.server.id)).map(member),
    invites: invites.map((i: any): Invite => ({ email: i.email, permissions: i.permissions, expiresAt: iso(i.expires_at)! })),
  })
})

people.post('/servers/:id/people', async (c) => {
  const a = await access(c, 'people.invite')
  const b = await body(c)
  const mail = email(b.email)
  limit(`people:invite:${a.user.id}`, 60, 3_600_000)
  const given = perms(b.permissions, a)
  const [u] = await sql`select id::text, username::text, email::text from users where email = ${mail}::citext`
  if (u) {
    if (u.id === a.server.owner_id) throw conflict('That person owns this server.')
    const added = await sql`insert into server_members (server_id, user_id, permissions) values (${a.server.id}, ${u.id}, ${given}) on conflict (server_id, user_id) do nothing returning id::text`
    if (!added.length) throw conflict(`${u.username} already has access to this server.`)
    await sql`insert into notifications (user_id, server_id, kind, title, body, mailed) values (${u.id}, ${a.server.id}, 'invite', ${`You were added to ${a.server.name}`}, ${`${a.user.username} gave you access.`}, true)`
    const [no] = await sql`select 1 from notification_prefs where user_id = ${u.id} and event = 'invite' and not email`
    if (!no) await send(mails.serverAccess(u.email, a.user.username, a.server.name, await siteLink(`/servers/${a.server.short_id}`)))
    await log(a, 'people.add', u.username, { permissions: given }, ip(c))
    const row = (await memberRows(a.server.id)).find((m) => m.id === added[0].id)!
    return c.json({ member: member(row) }, 201)
  }
  const t = token()
  const [inv] = await sql.begin(async (tx) => {
    await tx`delete from server_invites where server_id = ${a.server.id} and email = ${mail}::citext and accepted_at is null`
    return tx`insert into server_invites (token_hash, server_id, email, permissions, invited_by, expires_at) values (${hash(t)}, ${a.server.id}, ${mail}, ${given}, ${a.user.id}, now() + make_interval(days => ${INVITE_DAYS})) returning email::text, permissions, expires_at`
  })
  const sent = await send(mails.serverInvite(mail, a.user.username, a.server.name, INVITE_DAYS, await siteLink(pages.signup(t, mail))))
  if (!sent.sent) {
    await sql`delete from server_invites where token_hash = ${hash(t)}`
    throw new ApiError(502, sent.code, sent.code === 'mail_unconfigured' ? 'This panel can not send email yet, so the invite was not made. Ask an admin to set up mail.' : 'The invite email could not be sent, so the invite was not made. Ask an admin to check the mail settings.')
  }
  await log(a, 'people.invite', mail, { permissions: given }, ip(c))
  return c.json({ invite: { email: inv.email, permissions: inv.permissions, expiresAt: iso(inv.expires_at)! } satisfies Invite }, 201)
})

async function target(a: Access, ref: string) {
  if (!/^\d{1,18}$/.test(ref)) throw notFound('Person')
  const [m] = await sql`select m.id::text, m.user_id::text, u.username::text, m.permissions from server_members m join users u on u.id = m.user_id where m.id = ${ref} and m.server_id = ${a.server.id}`
  if (!m) throw notFound('Person')
  if (m.user_id === a.server.owner_id) throw forbidden("Nobody can change the owner's access.")
  return m as { id: string; user_id: string; username: string; permissions: string[] }
}

const outranks = (a: Access, perms: string[]) => perms.some((p) => !a.permissions.includes(p as Permission))

people.put('/servers/:id/people/:member', async (c) => {
  const a = await access(c, 'people.edit')
  const m = await target(a, c.req.param('member'))
  if (m.user_id === a.user.id && !a.owner && !a.user.admin) throw forbidden("You can't change your own access. Ask the owner.")
  if (outranks(a, m.permissions)) throw forbidden(`${m.username} has access you don't, so only the owner can change it.`)
  const b = await body(c)
  const given = perms(b.permissions, a)
  const [row] = await sql`update server_members set permissions = ${given} where id = ${m.id} returning id::text`
  await log(a, 'people.edit', m.username, { before: m.permissions, after: given }, ip(c))
  return c.json({ member: member((await memberRows(a.server.id)).find((x) => x.id === row.id)!) })
})

people.delete('/servers/:id/people/:member', async (c) => {
  const a = await access(c, 'people.remove')
  const ref = decodeURIComponent(c.req.param('member'))
  if (ref.includes('@')) {
    const gone = await sql`delete from server_invites where server_id = ${a.server.id} and email = ${ref.toLowerCase()}::citext and accepted_at is null returning email::text`
    if (!gone.length) throw notFound('Invite')
    await log(a, 'people.invite.cancel', gone[0].email, {}, ip(c))
    return c.body(null, 204)
  }
  const m = await target(a, ref)
  if (m.user_id !== a.user.id && outranks(a, m.permissions)) throw forbidden(`${m.username} has access you don't, so only the owner can remove them.`)
  await sql`delete from server_members where id = ${m.id}`
  await log(a, m.user_id === a.user.id ? 'people.leave' : 'people.remove', m.username, {}, ip(c))
  return c.body(null, 204)
})
