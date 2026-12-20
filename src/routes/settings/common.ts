import type { SQL } from 'bun'
import type { Context } from 'hono'
import type { Permission } from '../../../contract/permissions'
import { daemonFor, type Daemon } from '../../daemon/client'
import { sql } from '../../lib/db'
import { ApiError, bad } from '../../lib/http'
import type { Access } from '../../lib/servers'

export type Db = SQL

export const PANEL_URL = () => (process.env.PANEL_URL ?? '').replace(/\/+$/, '')

export function panelBase(c: Context) {
  return PANEL_URL() || new URL(c.req.url).origin
}

export const daemon = (a: Access) => daemonFor(a.server.node_id)

export const ip = (c: Context) => c.req.header('x-forwarded-for')?.split(',')[0]?.trim() || c.req.header('x-real-ip') || undefined

export async function powerOf(a: Access): Promise<string> {
  const r = await (await daemon(a)).call<{ state?: string } | null>('GET', `/api/servers/${a.server.uuid}`)
  return typeof r?.state === 'string' ? r.state : 'offline'
}

export const up = (state: string) => state === 'running' || state === 'starting' || state === 'stopping' || state === 'installing'

export const idParam = (v: string | undefined, what: string) => {
  if (!v || !/^\d{1,18}$/.test(v)) throw new ApiError(404, 'not_found', `${what} was not found.`)
  return v
}

export function list(v: unknown, field: string, opts: { max?: number; item?: number } = {}): string[] {
  if (v === undefined || v === null) return []
  const raw = typeof v === 'string' ? v.split(',') : v
  if (!Array.isArray(raw)) throw bad(`${field} must be a list.`, field)
  const out = raw.map((x) => {
    if (typeof x !== 'string') throw bad(`${field} can only hold text.`, field)
    return x.trim()
  }).filter(Boolean)
  if (opts.max !== undefined && out.length > opts.max) throw bad(`${field} can hold at most ${opts.max} items.`, field)
  if (opts.item !== undefined && out.some((x) => x.length > opts.item!)) throw bad(`Each item in ${field} must be at most ${opts.item} characters.`, field)
  return out
}

export function oneOf<T extends string>(v: unknown, field: string, values: readonly T[], fallback?: T): T {
  if ((v === undefined || v === null || v === '') && fallback !== undefined) return fallback
  if (typeof v !== 'string' || !values.includes(v as T)) throw bad(`${field} must be one of ${values.join(', ')}.`, field)
  return v as T
}

export const iso = (t: unknown) => (t ? new Date(t as string).toISOString() : null)

export async function webhookLog(serverId: string, event: string, subject: string, properties: Record<string, unknown>) {
  await sql`insert into activity (server_id, actor_kind, event, subject, properties) values (${serverId}, 'webhook', ${event}, ${subject}, ${properties})`
}

export function has(c: Context, a: Access, perm: Permission) {
  const auth = c.get('auth')
  if (auth?.via === 'api' && auth.scopes?.length && !auth.scopes.includes(perm) && !auth.scopes.includes('*')) return false
  return a.permissions.includes(perm)
}

const alnum = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'

export function randomText(length: number, chars = alnum) {
  let out = ''
  while (out.length < length) {
    for (const b of crypto.getRandomValues(new Uint8Array(length * 2))) {
      if (b >= 256 - (256 % chars.length)) continue
      out += chars[b % chars.length]
      if (out.length === length) break
    }
  }
  return out
}

export async function ensureDir(d: Daemon, uuid: string, path: string) {
  const parts = path.split('/').filter(Boolean)
  for (let i = 0; i < parts.length; i++) {
    await d.call('POST', `/api/servers/${uuid}/files/create-directory`, { path: '/' + parts.slice(0, i).join('/'), name: parts[i] }).catch(() => {})
  }
}
