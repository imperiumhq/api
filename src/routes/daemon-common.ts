import type { Context } from 'hono'
import { sql } from '../lib/db'
import { onThisMachine, openPanel } from '../daemon/place'
import { ApiError, bad } from '../lib/http'
import { panelUrl } from '../lib/settings'

export type LinkedNode = { id: string; uuid: string; name: string }
export type LinkEnv = { Variables: { node: LinkedNode } }
export type LinkContext = Context<LinkEnv>

const KIB = 1024
const MIB = 1024 * KIB
const LIMITS = new Map(Object.entries({
  enrol: 64 * KIB,
  pair: 64 * KIB,
  state: 2 * MIB,
  usage: 4 * MIB,
  activity: 8 * MIB,
  schedules: 2 * MIB,
  crashes: 8 * MIB,
  takeover: 4 * MIB,
  'sftp/auth': 64 * KIB,
  'sftp/check': 256 * KIB,
}))

export const bodyLimit = (path: string) => LIMITS.get(path.slice(path.indexOf('/daemon/') + 8)) ?? MIB

export async function readBody(c: Context<any>, max: number): Promise<Uint8Array> {
  const tooLarge = () => new ApiError(413, 'too_large', 'That is too much data.')
  if (Number(c.req.header('content-length') ?? 0) > max) throw tooLarge()
  const parts: Uint8Array[] = []
  let size = 0
  const reader = c.req.raw.body?.getReader()
  while (reader) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > max) {
      await reader.cancel().catch(() => {})
      throw tooLarge()
    }
    parts.push(value)
  }
  const all = new Uint8Array(size)
  let at = 0
  for (const p of parts) {
    all.set(p, at)
    at += p.length
  }
  c.req.bodyCache.arrayBuffer = Promise.resolve(all.buffer) as unknown as ArrayBuffer
  return all
}

export async function readable(c: Context<any>) {
  const asked = new URL(c.req.url).origin
  if (onThisMachine(asked) || c.req.header('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase() === 'https') return false
  return openPanel(await panelUrl(asked))
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)

export const pick = (o: Record<string, any>, ...keys: string[]) => {
  for (const k of keys) if (o[k] !== undefined) return o[k]
  return undefined
}

export const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
export const whole = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null)

const INT4 = 2_147_483_647
export const count = (v: unknown, max = INT4) => {
  const n = whole(v)
  return n === null || n < 0 || n > max ? null : n
}

export const serverOf = (o: Record<string, any>) => String(pick(o, 'server', 'serverUuid', 'server_uuid') ?? '').toLowerCase()

export function batch(b: Record<string, unknown>, key: string, max: number) {
  const v = Array.isArray(b) ? b : b[key]
  if (!Array.isArray(v)) throw bad(`${key} must be a list.`, key)
  if (v.length > max) throw bad(`Send at most ${max} ${key} at a time.`, key)
  return v.filter(isObj)
}

const AHEAD_MS = 5 * 60_000

export function when(v: unknown) {
  const t = typeof v === 'number' ? new Date(v < 1e12 ? v * 1000 : v) : typeof v === 'string' ? new Date(v) : new Date()
  return Number.isNaN(t.getTime()) || t.getTime() > Date.now() + AHEAD_MS ? new Date() : t
}

export type Known = { id: string; owner_id: string; name: string; short_id: string; game: string; status: string | null }

export async function serversOn(nodeId: string, uuids: string[]) {
  const valid = [...new Set(uuids.filter((u) => UUID.test(u)).map((u) => u.toLowerCase()))]
  if (!valid.length) return new Map<string, Known>()
  const rows = await sql`select id::text, uuid::text, owner_id::text, name, short_id, game, status from servers where node_id = ${nodeId} and uuid = any(${valid}::uuid[])`
  return new Map<string, Known>(rows.map((r: any) => [r.uuid, r]))
}
