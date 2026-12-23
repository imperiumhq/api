import type { Context, MiddlewareHandler } from 'hono'
import { timingSafeEqual } from 'node:crypto'
import { getCookie } from 'hono/cookie'
import type { AdminPermission } from '../../contract/permissions'
import { sql } from './db'
import { hash, token } from './crypto'
import { ApiError, forbidden } from './http'
import { clientIp, strike, strikes } from './ratelimit'

export type User = { id: string; uuid: string; username: string; email: string; name: string; admin: boolean; suspended: boolean; adminRoleId: string | null; plugin?: string; by?: string }
export type Auth = { user: User; via: 'session' | 'api'; sessionId?: string; keyId?: string; scopes?: string[]; staff?: { id: string; username: string } }

declare module 'hono' {
  interface ContextVariableMap {
    auth: Auth | undefined
    adminGrant: string | undefined
    adminMay: ((perm: AdminPermission) => boolean) | undefined
  }
}

export const COOKIE = 'imperium_session'

export function cookieSecure(c: Context) {
  if (process.env.COOKIE_SECURE === '1') return true
  if (new URL(c.req.url).protocol === 'https:') return true
  const proto = c.req.header('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase()
  return !!process.env.TRUST_PROXY && proto === 'https'
}

const FREE = 's.'
const TIED = 'h.'

export const httpsPage = (c: Context) => cookieSecure(c) || !!c.req.header('origin')?.toLowerCase().startsWith('https://')

export const sessionToken = (c: Context) => `${httpsPage(c) ? FREE : TIED}${token()}`

export function fromHere(c: Context, cookie: string) {
  if (cookie.startsWith(FREE)) return sql`true`
  const ip = clientIp(c)
  return sql`(case when s.ip is null then ${!cookie.startsWith(TIED) || ip === null} when family(s.ip) = 6 and family(${ip}::inet) = 6 then ${ip}::inet << set_masklen(s.ip, 64) else s.ip = ${ip}::inet end)`
}

async function fromSession(c: Context, id: string): Promise<Auth | undefined> {
  const rows = await sql`
    select u.id::text, u.uuid::text, u.username, u.email, u.name, u.admin, u.suspended_at is not null as suspended, u.admin_role_id::text as admin_role_id, s.two_factor_ok, u.totp_enabled_at is not null as totp,
      s.impersonator_id::text as staff_id, i.username::text as staff_name
    from sessions s join users u on u.id = s.user_id left join users i on i.id = s.impersonator_id
    where s.id = ${hash(id)} and s.expires_at > now() and (s.impersonator_id is null or (i.admin and i.suspended_at is null))
      and ${fromHere(c, id)}`
  const r = rows[0]
  if (!r || (r.totp && !r.two_factor_ok)) return undefined
  await sql`update sessions set seen_at = now() where id = ${hash(id)} and seen_at < now() - interval '1 minute'`
  return { user: { id: r.id, uuid: r.uuid, username: r.username, email: r.email, name: r.name, admin: r.admin, suspended: r.suspended, adminRoleId: r.admin_role_id ?? null, ...(r.staff_id ? { by: r.staff_name } : {}) }, via: 'session', sessionId: hash(id), ...(r.staff_id ? { staff: { id: r.staff_id, username: r.staff_name } } : {}) }
}

const KEY_MINUTES = 15
const KEY_FAILS = 60

function sameHash(a: string, b: string) {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

async function fromApiKey(key: string, ip: string | null): Promise<Auth | undefined> {
  if (!key.startsWith('imp_') || key.length > 256) return undefined
  const [prefix, secret, more] = key.split('.')
  if (!prefix || !secret || more !== undefined) return undefined
  const from = `key:ip:${ip ?? 'unknown'}`
  if (strikes(from, KEY_MINUTES * 60_000) >= KEY_FAILS) throw new ApiError(429, 'rate_limited', 'Too many wrong API keys from this address. Wait a few minutes and try again.')
  const rows = await sql`
    select u.id::text, u.uuid::text, u.username, u.email, u.name, u.admin, u.suspended_at is not null as suspended, u.admin_role_id::text as admin_role_id, k.secret_hash, k.scopes, k.id::text as key_id, (cardinality(k.allowed_ips) = 0 or exists (select 1 from unnest(k.allowed_ips) a where ${ip}::inet <<= a)) as here
    from api_keys k join users u on u.id = k.user_id
    where k.prefix = ${prefix} and (k.expires_at is null or k.expires_at > now())`
  const r = rows[0]
  if (!sameHash(r?.secret_hash ?? hash(''), hash(secret)) || !r) {
    strike(from, KEY_MINUTES * 60_000)
    return undefined
  }
  if (!r.here) throw new ApiError(403, 'key_address', 'This API key can not be used from this address.')
  await sql`update api_keys set used_at = now(), used_ip = ${ip} where id = ${r.key_id} and (used_at is null or used_at < now() - interval '1 minute' or used_ip is distinct from ${ip}::inet)`
  return { user: { id: r.id, uuid: r.uuid, username: r.username, email: r.email, name: r.name, admin: r.admin, suspended: r.suspended, adminRoleId: r.admin_role_id ?? null }, via: 'api', keyId: r.key_id, scopes: r.scopes }
}

export const INTERNAL = Symbol('imperium.internal-auth')

export const authenticate: MiddlewareHandler = async (c, next) => {
  const internal = (c.env as Record<symbol, Auth | undefined> | undefined)?.[INTERNAL]
  if (internal) {
    c.set('auth', internal)
    return next()
  }
  const header = c.req.header('authorization')
  const cookie = getCookie(c, COOKIE)
  c.set('auth', header?.startsWith('Bearer ') ? await fromApiKey(header.slice(7), clientIp(c)) : cookie ? await fromSession(c, cookie) : undefined)
  await next()
}

export function me(c: Context): User {
  const a = c.get('auth')
  if (!a) throw new ApiError(401, 'unauthenticated', 'Sign in to continue.')
  if (a.user.suspended) throw new ApiError(403, 'suspended', 'This account is suspended.')
  return a.user
}

export function admin(c: Context): User {
  const u = me(c)
  if (!u.admin && !c.get('adminGrant')) throw forbidden('Only admins can do that.')
  if (c.get('auth')?.via === 'api' && !c.get('adminGrant')) throw forbidden('This API key cannot do that.')
  return u
}
