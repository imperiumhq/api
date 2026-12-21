import type { Context, MiddlewareHandler } from 'hono'
import { getCookie } from 'hono/cookie'
import { sql } from './db'
import { hash } from './crypto'
import { ApiError, forbidden } from './http'

export type User = { id: string; uuid: string; username: string; email: string; name: string; admin: boolean; suspended: boolean; adminRoleId: string | null; plugin?: string }
export type Auth = { user: User; via: 'session' | 'api'; sessionId?: string; keyId?: string; scopes?: string[] }

declare module 'hono' {
  interface ContextVariableMap {
    auth: Auth | undefined
    adminGrant: string | undefined
  }
}

export const COOKIE = 'imperium_session'

export function cookieSecure(c: Context) {
  if (process.env.COOKIE_SECURE === '1') return true
  if (new URL(c.req.url).protocol === 'https:') return true
  const proto = c.req.header('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase()
  return !!process.env.TRUST_PROXY && proto === 'https'
}

async function fromSession(id: string): Promise<Auth | undefined> {
  const rows = await sql`
    select u.id::text, u.uuid::text, u.username, u.email, u.name, u.admin, u.suspended_at is not null as suspended, u.admin_role_id::text as admin_role_id, s.two_factor_ok, u.totp_enabled_at is not null as totp
    from sessions s join users u on u.id = s.user_id
    where s.id = ${hash(id)} and s.expires_at > now()`
  const r = rows[0]
  if (!r || (r.totp && !r.two_factor_ok)) return undefined
  await sql`update sessions set seen_at = now() where id = ${hash(id)} and seen_at < now() - interval '1 minute'`
  return { user: { id: r.id, uuid: r.uuid, username: r.username, email: r.email, name: r.name, admin: r.admin, suspended: r.suspended, adminRoleId: r.admin_role_id ?? null }, via: 'session', sessionId: hash(id) }
}

async function fromApiKey(key: string): Promise<Auth | undefined> {
  const [prefix, secret] = key.split('.')
  if (!prefix || !secret) return undefined
  const rows = await sql`
    select u.id::text, u.uuid::text, u.username, u.email, u.name, u.admin, u.suspended_at is not null as suspended, u.admin_role_id::text as admin_role_id, k.secret_hash, k.scopes, k.id::text as key_id
    from api_keys k join users u on u.id = k.user_id
    where k.prefix = ${prefix} and (k.expires_at is null or k.expires_at > now())`
  const r = rows[0]
  if (!r || r.secret_hash !== hash(secret)) return undefined
  await sql`update api_keys set used_at = now() where id = ${r.key_id}`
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
  c.set('auth', header?.startsWith('Bearer ') ? await fromApiKey(header.slice(7)) : cookie ? await fromSession(cookie) : undefined)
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
