import { Hono } from 'hono'
import { admin as requireAdmin } from '../../lib/auth'
import { sql, type Sql } from '../../lib/db'
import { ApiError, bad, body, bool, conflict, forbidden, str } from '../../lib/http'
import { issue, mailInvite } from '../../lib/account-mail'
import { later, mails, send } from '../../lib/mail'
import { people, peopleCounts, peopleFilter } from '../../lib/people-list'
import { onWings } from '../../lib/on-wings'
import { deleteServers } from '../../lib/removal'
import { audit, idParam, needRight, optId, pageOf, paging } from './common'
import { hook } from '../../lib/webhooks'
import { emit } from '../../plugins/events'
import { password as newPassword } from '../account'
import { freeUsername } from '../auth'
import { userAccess } from './user-access'
import { userKeys } from './user-keys'
import { mayServers, mayTakeOver, one, staffOnly, userRow } from './user-view'

export const users = new Hono()

users.route('/', userAccess)
users.route('/', userKeys)

const USERNAME = /^[a-zA-Z0-9_.-]{2,32}$/
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

const extId = (v: unknown) => (v === null || v === '' ? null : str(v, 'externalId', { max: 191 }))

async function extFree(id: string | null, except: string | null) {
  if (id === null) return
  const [t] = await sql`select username::text from users where external_id = ${id} and (${except}::bigint is null or id <> ${except}::bigint)`
  if (t) throw new ApiError(409, 'conflict', `${t.username} already has that external id.`, 'externalId')
}

users.get('/admin/users', async (c) => {
  const { limit, cursor } = paging(c, 500)
  const filter = peopleFilter((name) => c.req.query(name))
  const [rows, counts] = await Promise.all([people({ cursor, filter, limit: limit + 1 }), cursor ? null : peopleCounts(filter)])
  return c.json({ ...pageOf(rows.map(userRow), limit), ...(counts ? { counts } : {}) })
})

const owned = async (id: string) => {
  const rows = (await sql`
    with recursive tree as (select id from servers where owner_id = ${id} union select s.id from servers s join tree t on s.parent_id = t.id)
    select id::text from tree`) as { id: string }[]
  return onWings(rows.map((r) => r.id))
}

users.get('/admin/users/:user', async (c) => {
  const id = idParam(c, 'user', 'User')
  const u = await one(id)
  return c.json({ ...u, onWings: (await owned(id)).map((s) => s.name) })
})

users.post('/admin/users', async (c) => {
  const actor = requireAdmin(c)
  const b = await body(c)
  const email = str(b.email, 'email', { max: 254 }).toLowerCase()
  if (!EMAIL.test(email)) throw bad('That email address does not look right.', 'email')
  const username = b.username === undefined ? await freeUsername(email.split('@')[0] ?? '') : str(b.username, 'username', { max: 32 })
  if (!USERNAME.test(username)) throw bad('Usernames are 2 to 32 letters, numbers, dots, dashes or underscores.', 'username')
  const name = str(b.name, 'name', { max: 100, optional: true }) || username
  const isAdmin = b.admin === undefined ? false : bool(b.admin, 'admin')
  if (isAdmin && !actor.admin) throw forbidden('Only full admins can make admins.')
  const password = b.password === undefined || b.password === null || b.password === '' ? null : newPassword(b.password)
  const externalId = b.externalId === undefined ? null : extId(b.externalId)
  await extFree(externalId, null)
  const taken = await sql`select username::text, email::text from users where username = ${username} or email = ${email}`
  if (taken.some((t: { username: string }) => t.username.toLowerCase() === username.toLowerCase())) throw conflict('That username is taken.', 'conflict', 'username')
  if (taken.length) throw conflict('Someone already uses that email address.', 'conflict', 'email')
  const pw = password ? await Bun.password.hash(password) : null
  const made = await sql.begin(async (tx) => {
    const [u] = await tx`insert into users (username, email, name, password_hash, admin, email_verified_at, external_id) values (${username}, ${email}, ${name}, ${pw}, ${isAdmin}, ${password && actor.admin ? new Date() : null}, ${externalId}) returning id::text`
    const invite = password ? null : await issue(u.id, 'invite', tx as unknown as Sql)
    await audit(c, 'users.create', username, null, { username, email, name, admin: isAdmin, invited: !password }, tx)
    return { id: u.id as string, invite }
  })
  emit('user.created', { user: made.id, username })
  if (!made.invite) return c.json({ user: await one(made.id), invite: null }, 201)
  const r = await mailInvite({ id: made.id, username, name, email }, made.invite, new URL(c.req.url).origin)
  return c.json({ user: await one(made.id), invite: r.sent ? { sent: true } : { sent: false, reason: r.reason, ...(actor.admin ? { url: r.url } : {}) } }, 201)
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
    if (t) throw conflict('Someone already uses that email address.', 'conflict', 'email')
    if (!self && email !== before.email.toLowerCase()) await mayTakeOver(c, before)
  }
  let username: string | undefined
  if (b.username !== undefined) {
    username = str(b.username, 'username', { max: 32 })
    if (!USERNAME.test(username)) throw bad('Usernames are 2 to 32 letters, numbers, dots, dashes or underscores.', 'username')
    const [t] = await sql`select 1 from users where username = ${username} and id <> ${id}`
    if (t) throw conflict('That username is taken.', 'conflict', 'username')
  }
  const externalId = b.externalId === undefined ? undefined : extId(b.externalId)
  if (externalId !== undefined) await extFree(externalId, id)
  const note = b.note === undefined ? undefined : str(b.note, 'note', { max: 2000, optional: true })
  if ((email !== undefined && email !== before.email.toLowerCase()) || b.emailVerified !== undefined) needRight(c, 'admin.users.access')
  const verified = b.emailVerified === undefined ? undefined : bool(b.emailVerified, 'emailVerified')
  if (verified && !actor.admin) throw forbidden('Only full admins can mark an address as confirmed.')
  if (verified && before.status === 'invited') throw conflict(`${before.username} has not accepted the invite yet. Accepting it confirms the address.`)
  if (verified === false) throw bad('An address can only be marked as confirmed.', 'emailVerified')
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
      external_id = case when ${externalId !== undefined} then ${externalId ?? null}::text else external_id end,
      note = coalesce(${note ?? null}::text, note),
      username = coalesce(${username ?? null}::citext, username),
      admin = coalesce(${isAdmin ?? null}::boolean, admin),
      suspended_at = case when ${suspend ?? null}::boolean is null then suspended_at when ${suspend ?? null}::boolean then coalesce(suspended_at, now()) else null end,
      suspended_reason = case when ${suspend ?? null}::boolean is null then suspended_reason when ${suspend ?? null}::boolean then ${reason} else null end,
      updated_at = now()
      where id = ${id}`
    if (verified) await tx`update users set email_verified_at = coalesce(email_verified_at, now()) where id = ${id}`
    if (email && email !== before.email.toLowerCase()) await tx`delete from email_tokens where user_id = ${id}`
    if (suspend) {
      await tx`delete from sessions where user_id = ${id}`
      await tx`delete from email_tokens where user_id = ${id} and purpose in ('change', 'reset')`
    }
    const [a] = await tx`select username::text, email::text, name, admin, suspended_at is not null as suspended, suspended_reason, email_verified_at is not null as verified, external_id, note from users where id = ${id}`
    const action = suspend ? 'users.suspend' : suspend === false && before.status === 'suspended' ? 'users.unsuspend' : 'users.update'
    await audit(
      c,
      action,
      before.username,
      { username: before.username, email: before.email, name: before.name, admin: before.admin, suspended: before.status === 'suspended', suspendedReason: before.suspendedReason, emailVerified: before.emailVerified, externalId: before.externalId, note: before.note },
      { username: a.username, email: a.email, name: a.name, admin: a.admin, suspended: a.suspended, suspendedReason: a.suspended_reason, emailVerified: a.verified, externalId: a.external_id, note: a.note },
      tx,
    )
  })
  if (email && email !== before.email.toLowerCase() && before.status !== 'invited') await later(() => send(mails.emailMoved(before.email, before.username)))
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
  const wipe = b.deleteServers === undefined ? false : bool(b.deleteServers, 'deleteServers')
  if (wipe && transferTo) throw bad('Hand the servers to someone or delete them, not both.', 'transferTo')
  if (transferTo === id) throw bad('Pick someone else to take over the servers.', 'transferTo')
  if (transferTo) {
    const [t] = await sql`select admin, admin_role_id::text as role from users where id = ${transferTo} and suspended_at is null`
    if (!t) throw bad('The user to hand the servers to was not found.', 'transferTo')
  }
  if (before.servers > 0 && !transferTo && !wipe) throw conflict(`${before.username} owns ${before.servers} server${before.servers === 1 ? '' : 's'}. Pick someone to hand them to, or say that the servers go too.`)
  if (before.servers > 0 && !mayServers(c)) throw forbidden(`${before.username} owns servers, and your role can not hand them over or delete them. Ask someone who manages servers.`)
  const gone: string[] = []
  const stayed: string[] = []
  let waiting = 0
  if (wipe) {
    const going = (await owned(id)).find((s) => s.moving)
    if (going) throw conflict(`${going.name} is on its way from Wings to Imperium, so nothing was deleted. Wait until that is done.`)
  }
  if (wipe)
    for (;;) {
      const [s] = await sql`select s.id::text, s.short_id, s.name from servers s where s.owner_id = ${id} and (s.parent_id is null or not exists (select 1 from servers p where p.id = s.parent_id and p.owner_id = ${id})) order by s.id limit 1`
      if (!s) break
      try {
        const r = await deleteServers(s.id, { force: true, locked: true, write: (tx) => audit(c, 'servers.delete', s.short_id, { name: s.name, owner: before.username }, { withAccount: true }, tx) })
        waiting += r.waiting
        stayed.push(...r.onWings)
      } catch (e) {
        if (!gone.length || !(e instanceof ApiError)) throw e
        throw conflict(`${gone.join(', ')} ${gone.length === 1 ? 'is' : 'are'} deleted. ${s.name} could not be deleted: ${e.message} The account and the rest are still there.`, 'partly_deleted')
      }
      gone.push(s.name)
    }
  await sql.begin(async (tx) => {
    let moved = 0
    if (transferTo) {
      const r = await tx`update servers set owner_id = ${transferTo}, updated_at = now() where owner_id = ${id} returning id`
      moved = r.length
      await tx`delete from server_members m using servers s where m.server_id = s.id and s.owner_id = ${transferTo} and m.user_id = ${transferTo}`
    }
    await tx`delete from users where id = ${id}`
    await audit(c, 'users.delete', before.username, { username: before.username, email: before.email, admin: before.admin, servers: before.servers }, transferTo ? { transferTo, moved } : gone.length ? { deletedServers: gone } : null, tx)
  })
  hook('user.deleted', { user: id, username: before.username, at: new Date().toISOString() })
  return stayed.length || waiting ? c.json({ deleted: gone, onWings: stayed, waiting }) : c.body(null, 204)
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
    await tx`delete from email_tokens where user_id = ${id} and purpose in ('change', 'reset')`
    await audit(c, 'users.sessions_revoke', before.username, null, { ended: gone.length }, tx)
    return gone.length as number
  })
  return c.json({ ended })
})
