import type { Context } from 'hono'
import type { AdminPermission } from '../../../contract/permissions'
import { sql, type Sql } from '../../lib/db'
import { bad, forbidden, notFound } from '../../lib/http'
import { clientIp } from '../../lib/settings'

const hidden = /(pass(word)?|secret|token|private_?key|access_?key|application_?key|api_?key|^key)$/i

export function redact(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(redact)
  if (v && typeof v === 'object' && !(v instanceof Uint8Array)) {
    const out: Record<string, unknown> = {}
    for (const [k, x] of Object.entries(v)) out[k] = hidden.test(k) && (typeof x === 'string' || x instanceof Uint8Array) ? (x ? '[redacted]' : '') : redact(x)
    return out
  }
  if (v instanceof Uint8Array) return '[redacted]'
  return v
}

export async function audit(c: Context, action: string, target: string, before: unknown, after: unknown, db: Sql = sql) {
  const actor = c.get('auth')?.user.id ?? null
  const ip = clientIp(c.req.header('x-forwarded-for') ?? c.req.header('x-real-ip'))
  await db`insert into audit_log (actor_id, action, target, before, after, ip) values (${actor}, ${action}, ${target}, ${before === undefined ? null : redact(before)}, ${after === undefined ? null : redact(after)}, ${ip})`
}

export const mayDo = (c: Context, perm: AdminPermission) => !!c.get('adminMay')?.(perm)

export function needRight(c: Context, perm: AdminPermission) {
  if (!mayDo(c, perm)) throw forbidden(c.get('auth')?.via === 'api' ? 'This API key cannot do that.' : 'Your role does not allow that.')
}

export function paging(c: Context, max = 100) {
  const l = c.req.query('limit')
  const limit = l === undefined ? 50 : Number(l)
  if (!Number.isInteger(limit) || limit < 1 || limit > max) throw bad(`limit must be a whole number from 1 to ${max}.`, 'limit')
  const cur = c.req.query('cursor')
  if (cur !== undefined && cur !== '' && !/^\d{1,18}$/.test(cur)) throw bad('That page cursor is not valid.', 'cursor')
  return { limit, cursor: cur ? cur : null }
}

export function pageOf<T extends { id: string }>(rows: T[], limit: number) {
  const items = rows.slice(0, limit)
  return { items, next: rows.length > limit ? items[items.length - 1].id : null }
}

export function like(q: string | undefined) {
  const s = q?.trim()
  if (!s) return null
  return `%${s.replace(/[\\%_]/g, (m) => `\\${m}`)}%`
}

export function idParam(c: Context, name: string, what: string) {
  const v = c.req.param(name)
  if (!v || !/^\d{1,18}$/.test(v)) throw notFound(what)
  return v
}

export const iso = (t: Date | string | null | undefined) => (t ? new Date(t).toISOString() : null)

export const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)

export function list(v: unknown, field: string) {
  if (!Array.isArray(v)) throw bad(`${field} must be a list.`, field)
  return v as unknown[]
}

export function optId(v: unknown, field: string) {
  if (v === undefined || v === null || v === '') return null
  const s = typeof v === 'number' ? String(v) : v
  if (typeof s !== 'string' || !/^\d{1,18}$/.test(s)) throw bad(`${field} must be an id.`, field)
  return s
}
