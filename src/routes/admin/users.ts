import { Hono } from 'hono'
import { admin as requireAdmin } from '../../lib/auth'
import { hash, token } from '../../lib/crypto'
import { sql } from '../../lib/db'
import { bad, body, bool, conflict, forbidden, notFound, str } from '../../lib/http'
import { panelLink } from '../../lib/mail'
import { mailReady, panelUrl, sendMail } from '../../lib/settings'
import { audit, idParam, iso, like, optId, pageOf, paging } from './common'
import { emit } from '../../plugins/events'

export const users = new Hono()

const userRow = (r: any) => ({
  id: r.id,
  uuid: r.uuid,
  username: r.username,
  email: r.email,
  name: r.name,
  admin: r.admin,
  adminRole: r.role_id ? { id: r.role_id, name: r.role_name } : null,
  status: r.suspended_at ? 'suspended' : r.invited ? 'invited' : 'active',
  suspendedAt: iso(r.suspended_at),
  suspendedReason: r.suspended_reason,
  twoFactor: !!r.totp_enabled_at,
  passkeys: r.passkeys,
  emailVerified: !!r.email_verified_at,
  oauth: r.oauth ?? [],
  servers: r.servers,
  lastSeenAt: iso(r.seen_at),
  createdAt: iso(r.created_at),
})

const select = (id: string | null, cursor: string | null, q: string | null, status: string | null, limit: number) => sql`
  select u.id::text, u.uuid::text, u.username::text, u.email::text, u.name, u.admin, u.suspended_at, u.suspended_reason, u.totp_enabled_at, u.email_verified_at, u.created_at,
    u.admin_role_id::text as role_id, (select ar.name::text from admin_roles ar where ar.id = u.admin_role_id) as role_name,
    (u.password_hash is null and u.email_verified_at is null and not exists (select 1 from oauth_links o where o.user_id = u.id) and not exists (select 1 from passkeys p where p.user_id = u.id)) as invited,
    (select count(*)::int from passkeys p where p.user_id = u.id) as passkeys,
    (select coalesce(array_agg(o.provider), '{}') from oauth_links o where o.user_id = u.id) as oauth,
    (select count(*)::int from servers s where s.owner_id = u.id) as servers,
    (select max(seen_at) from sessions se where se.user_id = u.id) as seen_at
  from users u
  where (${id}::bigint is null or u.id = ${id}::bigint)
    and (${cursor}::bigint is null or u.id < ${cursor}::bigint)
    and (${q}::text is null or u.username::text ilike ${q} or u.email::text ilike ${q} or u.name ilike ${q})
    and (${status}::text is null or (${status} = 'suspended' and u.suspended_at is not null) or (${status} = 'admin' and u.admin) or (${status} = 'active' and u.suspended_at is null))
  order by u.id desc limit ${limit}`

async function one(id: string) {
  const [r] = await select(id, null, null, null, 1)
  if (!r) throw notFound('User')
  return userRow(r)
}

function staffOnly(actor: { admin: boolean }, target?: { admin: boolean; adminRole: unknown }) {
  if (!actor.admin && target && (target.admin || target.adminRole)) throw forbidden('Only full admins can change admins and staff.')
}

const USERNAME = /^[a-zA-Z0-9_.-]{2,32}$/
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

users.get('/admin/users', async (c) => {
  const { limit, cursor } = paging(c)
  const status = c.req.query('status') || null
  if (status && !['suspended', 'admin', 'active'].includes(status)) throw bad('status must be active, suspended or admin.', 'status')
  const rows = await select(null, cursor, like(c.req.query('q')), status, limit + 1)
  return c.json(pageOf(rows.map(userRow), limit))
})

users.post('/admin/users', async (c) => {
  const actor = requireAdmin(c)
  const b = await body(c)
  const username = str(b.username, 'username', { max: 32 })
  if (!USERNAME.test(username)) throw bad('Usernames are 2 to 32 letters, numbers, dots, dashes or underscores.', 'username')
  const email = str(b.email, 'email', { max: 254 }).toLowerCase()
  if (!EMAIL.test(email)) throw bad('That email address does not look right.', 'email')
  const name = str(b.name, 'name', { max: 100, optional: true }) || username
  const isAdmin = b.admin === undefined ? false : bool(b.admin, 'admin')
  if (isAdmin && !actor.admin) throw forbidden('Only full admins can make admins.')
  const password = b.password === undefined || b.password === null || b.password === '' ? null : str(b.password, 'password', { min: 8, max: 256 })
  const taken = await sql`select username::text, email::text from users where username = ${username} or email = ${email}`
  if (taken.some((t: { username: string }) => t.username.toLowerCase() === username.toLowerCase())) throw conflict('That username is taken.')
  if (taken.length) throw conflict('Someone already uses that email address.')
  const pw = password ? await Bun.password.hash(password) : null
  const invite = password ? null : token()
  const id = await sql.begin(async (tx) => {
    const [u] = await tx`insert into users (username, email, name, password_hash, admin, email_verified_at) values (${username}, ${email}, ${name}, ${pw}, ${isAdmin}, ${password ? new Date() : null}) returning id::text`
    if (invite) await tx`insert into email_tokens (token_hash, user_id, purpose, expires_at) values (${hash(invite)}, ${u.id}, 'reset', now() + interval '7 days')`
    await audit(c, 'users.create', username, null, { username, email, name, admin: isAdmin, invited: !password }, tx)
    return u.id as string
  })
  emit('user.created', { user: id, username })
  let inviteInfo: { sent: boolean; url?: string } | null = null
  if (invite) {
    const url = panelLink(`/reset?token=${encodeURIComponent(invite)}`, await panelUrl(new URL(c.req.url).origin))
    if (await mailReady()) {
      try {
        await sendMail({ to: email, subject: 'You have been invited to Imperium', text: `Hi ${name},\n\nAn admin made you an account. Choose a password here within 7 days:\n\n${url}\n` })
        inviteInfo = { sent: true }
      } catch {
        inviteInfo = { sent: false, url }
      }
    } else inviteInfo = { sent: false, url }
  }
  return c.json({ user: await one(id), invite: inviteInfo }, 201)
})

users.patch('/admin/users/:user', async (c) => {
  const actor = requireAdmin(c)
  const id = idParam(c, 'user', 'User')
  const before = await one(id)
  const b = await body(c)
  const self = id === actor.id
  if (!self) staffOnly(actor, before)
  if (!actor.admin && b.admin !== undefined) throw forbidden('Only full admins can make admins.')
  const name = b.name === undefined ? undefined : str(b.name, 'name', { max: 100 })
  let email: string | undefined
  if (b.email !== undefined) {
    email = str(b.email, 'email', { max: 254 }).toLowerCase()
    if (!EMAIL.test(email)) throw bad('That email address does not look right.', 'email')
    const [t] = await sql`select 1 from users where email = ${email} and id <> ${id}`
    if (t) throw conflict('Someone already uses that email address.')
  }
  let username: string | undefined
  if (b.username !== undefined) {
    username = str(b.username, 'username', { max: 32 })
    if (!USERNAME.test(username)) throw bad('Usernames are 2 to 32 letters, numbers, dots, dashes or underscores.', 'username')
    const [t] = await sql`select 1 from users where username = ${username} and id <> ${id}`
    if (t) throw conflict('That username is taken.')
  }
  const isAdmin = b.admin === undefined ? undefined : bool(b.admin, 'admin')
  if (self && isAdmin === false) throw forbidden('You cannot remove your own admin access. Ask another admin.')
  const suspend = b.suspended === undefined ? undefined : bool(b.suspended, 'suspended')
  if (self && suspend) throw forbidden('You cannot suspend yourself.')
  const reason = suspend ? str(b.reason, 'reason', { max: 500, optional: true }) || null : null
  if (isAdmin === false && before.admin) {
    const [n] = await sql`select count(*)::int as n from users where admin and suspended_at is null and id <> ${id}`
    if (n.n === 0) throw conflict('This is the last admin. Make someone else an admin first.')
  }
  await sql.begin(async (tx) => {
    await tx`update users set
      name = coalesce(${name ?? null}, name),
      email = coalesce(${email ?? null}::citext, email),
      email_verified_at = case when ${email ?? null}::citext is not null and ${email ?? null}::citext <> email then null else email_verified_at end,
      username = coalesce(${username ?? null}::citext, username),
      admin = coalesce(${isAdmin ?? null}::boolean, admin),
      suspended_at = case when ${suspend ?? null}::boolean is null then suspended_at when ${suspend ?? null}::boolean then coalesce(suspended_at, now()) else null end,
      suspended_reason = case when ${suspend ?? null}::boolean is null then suspended_reason when ${suspend ?? null}::boolean then ${reason} else null end,
      updated_at = now()
      where id = ${id}`
    if (suspend) await tx`delete from sessions where user_id = ${id}`
    const [a] = await tx`select username::text, email::text, name, admin, suspended_at is not null as suspended, suspended_reason from users where id = ${id}`
    const action = suspend ? 'users.suspend' : suspend === false && before.status === 'suspended' ? 'users.unsuspend' : 'users.update'
    await audit(
      c,
      action,
      before.username,
      { username: before.username, email: before.email, name: before.name, admin: before.admin, suspended: before.status === 'suspended', suspendedReason: before.suspendedReason },
      { username: a.username, email: a.email, name: a.name, admin: a.admin, suspended: a.suspended, suspendedReason: a.suspended_reason },
      tx,
    )
  })
  return c.json(await one(id))
})

users.delete('/admin/users/:user', async (c) => {
  const actor = requireAdmin(c)
  const id = idParam(c, 'user', 'User')
  const before = await one(id)
  if (id === actor.id) throw forbidden('You cannot delete your own account from here.')
  staffOnly(actor, before)
  const b = await body(c)
  const transferTo = optId(b.transferTo ?? c.req.query('transferTo'), 'transferTo')
  if (transferTo === id) throw bad('Pick someone else to take over the servers.', 'transferTo')
  if (transferTo) {
    const [t] = await sql`select id from users where id = ${transferTo}`
    if (!t) throw bad('The user to hand the servers to was not found.', 'transferTo')
  }
  if (before.servers > 0 && !transferTo) throw conflict(`${before.username} owns ${before.servers} server${before.servers === 1 ? '' : 's'}. Pick someone to hand them to with transferTo, or delete the servers first.`)
  await sql.begin(async (tx) => {
    let moved = 0
    if (transferTo) {
      const r = await tx`update servers set owner_id = ${transferTo}, updated_at = now() where owner_id = ${id} returning id`
      moved = r.length
      await tx`delete from server_members m using servers s where m.server_id = s.id and s.owner_id = ${transferTo} and m.user_id = ${transferTo}`
    }
    await tx`delete from users where id = ${id}`
    await audit(c, 'users.delete', before.username, { username: before.username, email: before.email, admin: before.admin, servers: before.servers }, transferTo ? { transferTo, moved } : null, tx)
  })
  return c.body(null, 204)
})

users.post('/admin/users/:user/reset-2fa', async (c) => {
  const actor = requireAdmin(c)
  const id = idParam(c, 'user', 'User')
  const before = await one(id)
  if (id !== actor.id) staffOnly(actor, before)
  if (!before.twoFactor) throw conflict(`${before.username} does not have two-factor turned on.`)
  await sql.begin(async (tx) => {
    await tx`update users set totp_secret = null, totp_pending = null, totp_enabled_at = null, totp_last_step = 0, updated_at = now() where id = ${id}`
    await tx`delete from recovery_codes where user_id = ${id}`
    await audit(c, 'users.reset_2fa', before.username, { twoFactor: true }, { twoFactor: false }, tx)
  })
  return c.json(await one(id))
})

users.delete('/admin/users/:user/sessions', async (c) => {
  const actor = requireAdmin(c)
  const id = idParam(c, 'user', 'User')
  const before = await one(id)
  if (id !== actor.id) staffOnly(actor, before)
  const current = c.get('auth')?.sessionId ?? null
  const ended = await sql.begin(async (tx) => {
    const gone = await tx`delete from sessions where user_id = ${id} and (${id !== actor.id} or ${current}::text is null or id <> ${current}) returning id`
    await audit(c, 'users.sessions_revoke', before.username, null, { ended: gone.length }, tx)
    return gone.length as number
  })
  return c.json({ ended })
})
