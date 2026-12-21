import type { Context } from 'hono'
import { accessFor, type Access } from './servers'
import type { Auth } from './auth'
import { token } from './crypto'
import { sql } from './db'
import { ApiError } from './http'
import { nodeUrl } from './server-view'
import { panelUrl } from './settings'

export type RelayKind = 'console' | 'download' | 'backup' | 'upload'

export type Ticket = { kind: RelayKind; node: string; server: string; uuid: string; token: string; auth: Auth; permissions: string[]; directory?: string; link?: { url: string; name: string; allowPrivate: boolean }; expires: number }

const TTL: Record<RelayKind, number> = { console: 60_000, download: 300_000, backup: 300_000, upload: 300_000 }
const MAX_TICKETS = 20_000
const MAX_PER_USER = 200

const tickets = new Map<string, Ticket>()
const active = new Map<string, number>()
let total = 0

export const relayLimits = { perUser: 30, total: 3000 }

function prune(now: number) {
  for (const [k, t] of tickets) if (t.expires <= now) tickets.delete(k)
}

export async function relayUrl(c: Context, a: Access, kind: RelayKind, minted: { token: string }, extra: { permissions?: string[]; directory?: string; link?: { url: string; name: string; allowPrivate: boolean } } = {}) {
  const now = Date.now()
  prune(now)
  const mine = [...tickets].filter(([, t]) => t.auth.user.id === a.user.id)
  if (mine.length >= MAX_PER_USER) tickets.delete(mine[0]![0])
  if (tickets.size >= MAX_TICKETS) throw new ApiError(503, 'busy', 'The panel is busy. Try again in a moment.')
  const key = token()
  const expires = now + TTL[kind]
  tickets.set(key, { kind, node: a.server.node_id, server: a.server.short_id, uuid: a.server.uuid, token: minted.token, auth: { ...c.get('auth')!, user: a.user }, permissions: extra.permissions ?? [], directory: extra.directory, link: extra.link, expires })
  const base = await panelUrl(new URL(c.req.url).origin)
  const path = kind === 'backup' ? 'download' : kind
  return { url: `${kind === 'console' ? base.replace(/^http/i, 'ws') : base}/api/relay/${path}?token=${key}`, token: key, expiresAt: new Date(expires).toISOString() }
}

export const relayLink = (c: Context, a: Access, url: string, name: string, allowPrivate: boolean) => relayUrl(c, a, 'backup', { token: '' }, { link: { url, name, allowPrivate } })

export function redeem(key: string | undefined, kinds: RelayKind[]): Ticket {
  const t = key ? tickets.get(key) : undefined
  if (!t || t.expires <= Date.now() || !kinds.includes(t.kind)) throw new ApiError(403, 'expired', 'This link has expired or was already used. Open it again from the panel.')
  tickets.delete(key!)
  return t
}

export function hold(user: string) {
  const n = active.get(user) ?? 0
  if (n >= relayLimits.perUser || total >= relayLimits.total) throw new ApiError(429, 'too_many', 'Too many consoles or transfers are open. Close one and try again.')
  active.set(user, n + 1)
  total++
  let held = true
  return () => {
    if (!held) return
    held = false
    total--
    const left = (active.get(user) ?? 1) - 1
    if (left > 0) active.set(user, left)
    else active.delete(user)
  }
}

export const openRelays = () => total

export async function upstream(t: Ticket): Promise<URL> {
  if (t.link) return new URL(t.link.url)
  const [n] = await sql`select maintenance from nodes where id = ${t.node}`
  if (!n) throw new ApiError(404, 'not_found', 'Node was not found.')
  if (n.maintenance) throw new ApiError(503, 'node_maintenance', 'This node is under maintenance.')
  const base = await nodeUrl(t.node)
  const path = { console: `/api/servers/${t.uuid}/ws`, download: '/download/file', backup: '/download/backup', upload: '/upload/file' }[t.kind]
  const u = new URL(`${base}${path}`)
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new ApiError(503, 'node_unlinked', 'This node has no usable address.')
  u.searchParams.set('token', t.token)
  if (t.directory !== undefined) u.searchParams.set('directory', t.directory)
  return u
}

export async function stillAllowed(t: Ticket, permissions: (a: Access) => string[]): Promise<boolean> {
  const { user, via, sessionId, keyId } = t.auth
  const [u] = await sql`select admin, suspended_at is not null as suspended from users where id = ${user.id}`
  if (!u || u.suspended) return false
  if (via === 'session') {
    const [s] = await sql`select 1 from sessions where id = ${sessionId ?? ''} and expires_at > now()`
    if (!s) return false
  }
  if (keyId) {
    const [k] = await sql`select 1 from api_keys where id = ${keyId} and (expires_at is null or expires_at > now())`
    if (!k) return false
  }
  try {
    const a = await accessFor({ ...t.auth, user: { ...user, admin: u.admin } }, t.server, 'console.read')
    return a.server.node_id === t.node && [...permissions(a)].sort().join() === [...t.permissions].sort().join()
  } catch (e) {
    if (e instanceof ApiError) return false
    throw e
  }
}
