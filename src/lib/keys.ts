import { isIP } from 'node:net'
import { adminPermissions, allPermissions, holdsAdmin, type AdminPermission } from '../../contract/permissions'
import type { ApiKey } from '../../contract/types'
import type { User } from './auth'
import { hash, token } from './crypto'
import { allOf, sql } from './db'
import { bad, str } from './http'
import { myAdminRole } from './roles'

export const MAX_KEYS = 25
const MAX_ADDRESSES = 50

const iso = (t: Date | string | null | undefined) => (t ? new Date(t).toISOString() : null)

export const keyView = (r: any): ApiKey => ({ id: r.id, name: r.name, prefix: r.prefix, scopes: r.scopes, allowedIps: (r.allowed_ips ?? []).map((a: string) => a.replace(/^([\d.]+)\/32$|^([\da-f:.]+)\/128$/i, '$1$2')), createdAt: iso(r.created_at)!, usedAt: iso(r.used_at), usedIp: r.used_ip ?? null, expiresAt: iso(r.expires_at) })

export function address(v: unknown): string {
  const s = typeof v === 'string' ? v.trim() : ''
  const [ip = '', bits, more] = s.split('/')
  const kind = isIP(ip)
  const most = kind === 6 ? 128 : 32
  if (!kind || ip.includes('%') || more !== undefined || (bits !== undefined && (!/^\d{1,3}$/.test(bits) || Number(bits) > most))) throw bad(`${s ? `"${s.slice(0, 60)}"` : 'An empty line'} is not an address. Use one like 203.0.113.4 or a range like 203.0.113.0/24.`, 'allowedIps')
  return `${ip}/${bits ?? most}`
}

export function addresses(v: unknown): string[] {
  if (v === undefined || v === null) return []
  if (!Array.isArray(v)) throw bad('allowedIps must be a list.', 'allowedIps')
  if (v.length > MAX_ADDRESSES) throw bad(`A key can have at most ${MAX_ADDRESSES} addresses.`, 'allowedIps')
  return [...new Set(v.map(address))]
}

export function expiry(v: unknown): Date | null {
  if (v === undefined || v === null || v === '') return null
  const d = new Date(str(v, 'expiresAt'))
  if (Number.isNaN(d.getTime())) throw bad('expiresAt must be a date.', 'expiresAt')
  if (d.getTime() <= Date.now()) throw bad('Pick an expiry date in the future.', 'expiresAt')
  return d
}

export function scopesFor(v: unknown, who: { admin: boolean; perms: readonly string[] }): string[] {
  if (!Array.isArray(v) || !v.length) throw bad('Pick at least one scope, or * for everything.', 'scopes')
  const valid = new Set<string>(['*', 'admin', ...allPermissions, ...adminPermissions])
  return [...new Set(v as unknown[])].map((s) => {
    if (typeof s !== 'string' || !valid.has(s)) throw bad(`${String(s).slice(0, 60)} is not a permission.`, 'scopes')
    if (!who.admin && (s === 'admin' || (s.startsWith('admin.') && !holdsAdmin(who.perms, s as AdminPermission)))) throw bad(`You can not give a key ${s}, because you do not have it yourself.`, 'scopes')
    return s
  })
}

export type KeyInput = { name: string; scopes: string[]; expires: Date | null; allowed: string[] }

export async function keyInput(b: Record<string, unknown>, user: User): Promise<KeyInput> {
  const name = str(b.name, 'name', { max: 64 })
  const perms = user.admin ? [] : ((await myAdminRole(user.id))?.permissions ?? [])
  return { name, scopes: scopesFor(b.scopes, { admin: user.admin, perms }), expires: expiry(b.expiresAt), allowed: addresses(b.allowedIps) }
}

const columns = () => sql`k.id::text, k.name, k.prefix, k.scopes, k.allowed_ips::text[] as allowed_ips, k.created_at, k.used_at, host(k.used_ip) as used_ip, k.expires_at`

export const keysOf = async (userId: string) => (await sql`select ${columns()} from api_keys k where k.user_id = ${userId} and not k.application order by k.created_at desc`).map(keyView)

export const everyKeyOf = async (userId: string) => (await sql`select ${columns()}, k.application from api_keys k where k.user_id = ${userId} order by k.created_at desc`).map((r: any) => ({ ...keyView(r), application: r.application as boolean }))

const chars = 'abcdefghijklmnopqrstuvwxyz0123456789'
const newPrefix = () => 'imp_' + Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => chars[b % chars.length]).join('')

export async function makeKey(userId: string, want: KeyInput, application: boolean): Promise<{ key: ApiKey; token: string }> {
  const [{ n }] = await sql`select count(*)::int as n from api_keys where user_id = ${userId} and application = ${application}`
  if (n >= MAX_KEYS) throw bad(`You can have at most ${MAX_KEYS} API keys. Delete one first.`)
  const secret = token()
  for (let attempt = 0; ; attempt++) {
    const [row] = await sql`
      insert into api_keys as k (user_id, name, prefix, secret_hash, scopes, expires_at, allowed_ips, application)
      values (${userId}, ${want.name}, ${newPrefix()}, ${hash(secret)}, ${sql.array(want.scopes, 'TEXT')}, ${want.expires}, (select coalesce(array_agg(network(x::inet)), '{}') from unnest(${sql.array(want.allowed, 'TEXT')}) x), ${application})
      on conflict (prefix) do nothing returning ${columns()}`
    if (row) return { key: keyView(row), token: `${row.prefix}.${secret}` }
    if (attempt >= 4) throw new Error('could not make a key prefix')
  }
}

export async function everyKey(f: { kind: 'application' | 'personal' | null; q: string | null; cursor: string | null; limit: number }) {
  return (await sql`
    select ${columns()}, k.application, u.id::text as owner_id, u.username::text as owner, u.suspended_at is not null as suspended from api_keys k join users u on u.id = k.user_id
    where ${allOf([f.kind && sql`k.application = ${f.kind === 'application'}`, f.cursor && sql`k.id < ${f.cursor}::bigint`, f.q && sql`(k.name ilike ${f.q} or k.prefix ilike ${f.q} or u.username::text ilike ${f.q})`])}
    order by k.id desc limit ${f.limit + 1}`) as any[]
}
