import { Hono, type Context } from 'hono'
import type { UserLimits } from '../../../contract/types'
import { admin as requireAdmin } from '../../lib/auth'
import { issue, mailInvite, mailReset, type Mailed } from '../../lib/account-mail'
import { sql, type Sql } from '../../lib/db'
import { body, conflict, forbidden, notFound } from '../../lib/http'
import { defaultLimits, isStaff, limitInput, ownLimits, saveOwnLimits, usedBy } from '../../lib/limits'
import { limit } from '../../lib/ratelimit'
import { log } from '../../lib/servers'
import { ACT_MINUTES, actAs } from '../../lib/sessions'
import { browser, meView } from '../account'
import { audit, idParam, iso } from './common'
import { one, staffOnly } from './user-view'

export const userAccess = new Hono()

const HOUR = 3_600_000

const answer = (r: Mailed, full: boolean) => (r.sent ? { sent: true as const } : { sent: false as const, reason: r.reason, ...(full ? { url: r.url } : {}) })

export async function target(c: Context) {
  const actor = requireAdmin(c)
  const id = idParam(c, 'user', 'User')
  const user = await one(id)
  if (id !== actor.id) staffOnly(actor, user)
  return { actor, id, user }
}

userAccess.post('/admin/users/:user/invite', async (c) => {
  const { actor, id, user } = await target(c)
  if (user.status !== 'invited') throw conflict(`${user.username} already has an account. Send a password reset instead.`)
  limit(`admin:invite:${id}`, 10, HOUR)
  const r = await mailInvite(user, await issue(id, 'invite'), new URL(c.req.url).origin)
  await audit(c, 'users.invite', user.username, null, { sent: r.sent })
  return c.json(answer(r, actor.admin))
})

userAccess.post('/admin/users/:user/reset', async (c) => {
  const { actor, id, user } = await target(c)
  if (user.status === 'suspended') throw conflict(`${user.username} is suspended. Lift that first.`)
  if (user.status === 'invited') throw conflict(`${user.username} has not accepted the invite yet. Send the invite again instead.`)
  limit(`admin:reset:${id}`, 10, HOUR)
  const r = await mailReset(user, await issue(id, 'reset'), new URL(c.req.url).origin)
  await audit(c, 'users.reset_link', user.username, null, { sent: r.sent })
  return c.json(answer(r, actor.admin))
})

userAccess.get('/admin/users/:user/sessions', async (c) => {
  const { id } = await target(c)
  const current = c.get('auth')?.sessionId
  const rows = await sql`
    select s.id, host(s.ip) as ip, s.user_agent, s.created_at, s.seen_at, s.expires_at, i.username::text as staff
    from sessions s left join users i on i.id = s.impersonator_id
    where s.user_id = ${id} and s.expires_at > now() and s.two_factor_ok order by s.seen_at desc limit 200`
  return c.json(rows.map((r: any) => ({ id: r.id, ip: r.ip, userAgent: r.user_agent, createdAt: iso(r.created_at), seenAt: iso(r.seen_at), expiresAt: iso(r.expires_at), staff: r.staff ?? null, current: r.id === current })))
})

userAccess.delete('/admin/users/:user/sessions/:session', async (c) => {
  const { id, user } = await target(c)
  const [gone] = await sql`delete from sessions where id = ${c.req.param('session')} and user_id = ${id} returning host(ip) as ip`
  if (!gone) throw notFound('Session')
  await audit(c, 'users.session_revoke', user.username, { ip: gone.ip }, null)
  return c.body(null, 204)
})

const limitsView = async (id: string): Promise<UserLimits> => {
  const [defaults, own, used, staff] = await Promise.all([defaultLimits(), ownLimits(id), usedBy(id), isStaff(id)])
  return { defaults, own, used, staff }
}

userAccess.get('/admin/users/:user/limits', async (c) => c.json(await limitsView((await target(c)).id)))

userAccess.put('/admin/users/:user/limits', async (c) => {
  const { actor, id, user } = await target(c)
  if (id === actor.id && !actor.admin) throw forbidden('You can not change your own limits.')
  const change = limitInput(await body(c))
  await sql.begin(async (tx) => {
    const db = tx as unknown as Sql
    const before = await ownLimits(id, db)
    const after = await saveOwnLimits(id, change, actor.id, db)
    await audit(c, 'users.limits', user.username, before, after, tx)
  })
  return c.json(await limitsView(id))
})

userAccess.post('/admin/users/:user/sign-in-as', async (c) => {
  const { user: actor, sessionId } = browser(c)
  if (!actor.admin) throw forbidden('Only full admins can sign in as someone else.')
  const id = idParam(c, 'user', 'User')
  const user = await one(id)
  if (id === actor.id) throw conflict('That is your own account.')
  if (user.admin || user.adminRole) throw forbidden('You can not sign in as staff. Take the role away first.')
  if (user.status !== 'active') throw conflict(user.status === 'suspended' ? `${user.username} is suspended.` : `${user.username} has not accepted the invite yet.`)
  limit(`admin:sign-in-as:${actor.id}`, 30, HOUR)
  await actAs(c, { actor, sessionId, userId: id })
  await audit(c, 'users.sign_in_as', user.username, null, { minutes: ACT_MINUTES })
  await log({ server: null, user: { id } }, 'auth.staff_login', '', { by: actor.username })
  return c.json({ ...(await meView(id)), staff: actor.username })
})
