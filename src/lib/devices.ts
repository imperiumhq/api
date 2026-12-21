import type { Context } from 'hono'
import { getCookie, setCookie } from 'hono/cookie'
import { isDemo } from '../demo/mode'
import { cookieSecure } from './auth'
import { hash, token } from './crypto'
import { sql } from './db'
import { browserName } from './notice-rules'
import { notify } from './notices'
import { clientIp } from './ratelimit'

const DEVICE_COOKIE = 'imperium_device'
const KEEP_DAYS = 400

export async function noteDevice(c: Context, userId: string) {
  if (isDemo()) return
  const had = getCookie(c, DEVICE_COOKIE)
  const mine = had && /^[A-Za-z0-9_-]{43}$/.test(had) ? had : token()
  setCookie(c, DEVICE_COOKIE, mine, { httpOnly: true, sameSite: 'Lax', secure: cookieSecure(c), path: '/api/auth', maxAge: KEEP_DAYS * 86400 })
  const [known] = await sql`update login_devices set seen_at = now() where user_id = ${userId} and token_hash = ${hash(mine)} returning 1`
  if (known) return
  const [{ others }] = await sql`select exists (select 1 from login_devices where user_id = ${userId}) as others`
  await sql`insert into login_devices (user_id, token_hash) values (${userId}, ${hash(mine)}) on conflict do nothing`
  if (!others) return
  const ip = clientIp(c)
  await notify({ user: userId, kind: 'login', title: 'New sign-in', body: `${browserName(c.req.header('user-agent') ?? '')}${ip ? `, from ${ip}` : ''}. If this was not you, change your password and sign out your other devices.` })
}
