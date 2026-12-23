import type { Context } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { COOKIE, fromHere, httpsPage, sessionToken } from './auth'
import { hash } from './crypto'
import { sql } from './db'
import { ApiError } from './http'
import { clientIp } from './ratelimit'

export const RETURN_COOKIE = 'imperium_return'
export const ACT_MINUTES = 60

const RETURN_PATH = '/api/auth'
const DAYS = 30
const SHORT_HOURS = 12

export const lifetime = (remember: boolean) => (remember ? `${DAYS} days` : `${SHORT_HOURS} hours`)

const agent = (c: Context) => (c.req.header('user-agent') ?? '').slice(0, 512)

export const forgetReturn = (c: Context) => void (getCookie(c, RETURN_COOKIE) && deleteCookie(c, RETURN_COOKIE, { path: RETURN_PATH }))

export async function startSession(c: Context, userId: string, pending = false, remember = true) {
  forgetReturn(c)
  const t = sessionToken(c)
  await sql`insert into sessions (id, user_id, ip, user_agent, two_factor_ok, remember, expires_at) values (${hash(t)}, ${userId}, ${clientIp(c)}, ${agent(c)}, ${!pending}, ${remember}, now() + ${pending ? '10 minutes' : lifetime(remember)}::interval)`
  setCookie(c, COOKIE, t, { httpOnly: true, sameSite: 'Lax', secure: httpsPage(c), path: '/', ...(remember ? { maxAge: DAYS * 86400 } : {}) })
}

export async function actAs(c: Context, who: { actor: { id: string }; sessionId: string; userId: string }) {
  const own = getCookie(c, COOKIE)
  if (!own || hash(own) !== who.sessionId) throw new ApiError(403, 'forbidden', 'Do this from the panel while signed in.')
  const t = sessionToken(c)
  const maxAge = ACT_MINUTES * 60
  await sql`insert into sessions (id, user_id, ip, user_agent, two_factor_ok, remember, expires_at, impersonator_id, return_id)
    values (${hash(t)}, ${who.userId}, ${clientIp(c)}, ${agent(c)}, true, false, now() + make_interval(mins => ${ACT_MINUTES}), ${who.actor.id}, ${who.sessionId})`
  setCookie(c, COOKIE, t, { httpOnly: true, sameSite: 'Lax', secure: httpsPage(c), path: '/' })
  setCookie(c, RETURN_COOKIE, own, { httpOnly: true, sameSite: 'Strict', secure: httpsPage(c), path: RETURN_PATH, maxAge: maxAge * 24 })
}

export async function comeBack(c: Context): Promise<{ admin: string; was: string | null } | null> {
  const back = getCookie(c, RETURN_COOKIE)
  const now = getCookie(c, COOKIE)
  deleteCookie(c, RETURN_COOKIE, { path: RETURN_PATH })
  if (!back) return null
  const [ended] = now
    ? await sql`delete from sessions s using users u where s.id = ${hash(now)} and s.return_id = ${hash(back)} and u.id = s.user_id returning u.username::text as was`
    : []
  const [s] = await sql`
    select s.user_id::text as id, s.remember, ceil(extract(epoch from s.expires_at - now()))::int as secs from sessions s join users u on u.id = s.user_id
    where s.id = ${hash(back)} and s.expires_at > now() and ${fromHere(c, back)} and s.impersonator_id is null and u.suspended_at is null and (s.two_factor_ok or u.totp_enabled_at is null)`
  if (!s) {
    if (ended) deleteCookie(c, COOKIE, { path: '/' })
    return null
  }
  setCookie(c, COOKIE, back, { httpOnly: true, sameSite: 'Lax', secure: httpsPage(c), path: '/', ...(s.remember ? { maxAge: s.secs } : {}) })
  return { admin: s.id, was: ended?.was ?? null }
}
