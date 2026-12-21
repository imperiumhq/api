import { timingSafeEqual } from 'node:crypto'
import { ApiError, notFound } from '../lib/http'
import { limit } from '../lib/ratelimit'
import { settingHosts, usesHosts } from './hosts'
import type { PluginRow } from './registry'
import { domainAllowed, type PluginManifest } from './sdk/manifest'
import { network } from './supervisor'

export const IMAGE_MAX = 5 * 1024 * 1024
export const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif'] as const

const HOPS = 3
const TTL = 3_600_000
const CACHE_MAX = 64 * 1024 * 1024

type Cached = { type: string; data: Uint8Array; at: number }

const cache = new Map<string, Cached>()
let cached = 0

export function clearImageCache() {
  cache.clear()
  cached = 0
}

function remember(key: string, v: Cached) {
  const old = cache.get(key)
  if (old) cached -= old.data.length
  cache.set(key, v)
  cached += v.data.length
  for (const [k, e] of cache) {
    if (cached <= CACHE_MAX) break
    cache.delete(k)
    cached -= e.data.length
  }
}

function recall(key: string) {
  const v = cache.get(key)
  if (!v) return null
  if (Date.now() - v.at > TTL) {
    cache.delete(key)
    cached -= v.data.length
    return null
  }
  cache.delete(key)
  cache.set(key, v)
  return v
}

export function sniff(b: Uint8Array): (typeof IMAGE_TYPES)[number] | null {
  const at = (i: number, s: string) => [...s].every((ch, j) => b[i + j] === ch.charCodeAt(0))
  if (b.length >= 8 && b[0] === 0x89 && at(1, 'PNG\r\n\u001a\n')) return 'image/png'
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (b.length >= 6 && (at(0, 'GIF87a') || at(0, 'GIF89a'))) return 'image/gif'
  if (b.length >= 12 && at(0, 'RIFF') && at(8, 'WEBP')) return 'image/webp'
  if (b.length >= 12 && at(4, 'ftyp') && (at(8, 'avif') || at(8, 'avis'))) return 'image/avif'
  return null
}

const allowedHost = (row: PluginRow, host: string) => domainAllowed(host, [...((row.manifest as PluginManifest).images ?? []), ...settingHosts(row, 'images')])

export function imageUrl(row: PluginRow, raw: unknown): URL {
  if (typeof raw !== 'string' || !raw || raw.length > 2048) throw new ApiError(422, 'invalid', 'url must be an https address up to 2048 characters.', 'url')
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    throw new ApiError(422, 'invalid', 'url must be a full https address.', 'url')
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) throw new ApiError(422, 'invalid', 'url must be an https address on the normal port, without a user name or password.', 'url')
  if (!allowedHost(row, u.hostname)) throw new ApiError(403, 'plugin_permission', `${u.hostname} is not in this plugin's images list.`)
  u.hash = ''
  return u
}

const keyBytes = () => new Bun.CryptoHasher('sha256').update(`imperium-plugin-images:${process.env.APP_KEY ?? ''}`).digest()

const mac = (id: string, url: string, exp: number) => new Bun.CryptoHasher('sha256', keyBytes()).update(`${id}\n${url}\n${exp}`).digest('base64url')

export function signImage(row: PluginRow, raw: unknown, now = Date.now()) {
  const u = imageUrl(row, raw).toString()
  const exp = Math.ceil(now / TTL) * (TTL / 1000) + TTL / 1000
  return `/api/plugins/${encodeURIComponent(row.id)}/img?${new URLSearchParams({ url: u, exp: String(exp), sig: mac(row.id, u, exp) })}`
}

export function signatureOk(id: string, url: string, exp: unknown, sig: unknown, now = Date.now()) {
  const e = Number(exp)
  if (!Number.isInteger(e) || e * 1000 < now || typeof sig !== 'string' || sig.length > 100) return false
  const want = Buffer.from(mac(id, url, e))
  const got = Buffer.from(sig)
  return want.length === got.length && timingSafeEqual(want, got)
}

async function read(res: Response) {
  const len = Number(res.headers.get('content-length') ?? 0)
  if (len > IMAGE_MAX) throw new ApiError(502, 'image_too_large', 'That image is over 5 MB.')
  const reader = res.body?.getReader()
  if (!reader) return new Uint8Array()
  const parts: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > IMAGE_MAX) {
      await reader.cancel().catch(() => {})
      throw new ApiError(502, 'image_too_large', 'That image is over 5 MB.')
    }
    parts.push(value)
  }
  const out = new Uint8Array(size)
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

export async function fetchImage(row: PluginRow, start: URL): Promise<Cached> {
  const key = `${row.id}\n${start}`
  const hit = recall(key)
  if (hit) return hit
  limit(`plugin-img-fetch:${row.id}`, 300, 60_000)
  let u = start
  for (let hop = 0; ; hop++) {
    if (!allowedHost(row, u.hostname)) throw new ApiError(403, 'plugin_permission', `${u.hostname} is not in this plugin's images list.`)
    try {
      await network.check(u.toString())
    } catch {
      throw new ApiError(403, 'plugin_permission', `${u.hostname} is not a public address.`)
    }
    let res: Response
    try {
      res = await network.fetch(u.toString(), { method: 'GET', headers: { accept: IMAGE_TYPES.join(', '), 'user-agent': `imperium-plugin/${row.id}` }, redirect: 'manual', signal: AbortSignal.timeout(10_000) })
    } catch {
      throw new ApiError(502, 'image_unreachable', `Could not reach ${u.hostname}.`)
    }
    const loc = [301, 302, 303, 307, 308].includes(res.status) ? res.headers.get('location') : null
    if (loc) {
      await res.body?.cancel().catch(() => {})
      if (hop + 1 >= HOPS) throw new ApiError(502, 'image_unreachable', 'The image redirected too many times.')
      let next: URL
      try {
        next = new URL(loc, u)
      } catch {
        throw new ApiError(502, 'image_unreachable', 'The image redirected to something that is not an address.')
      }
      if (next.protocol !== 'https:' || next.username || next.password || next.port) throw new ApiError(502, 'image_unreachable', 'The image redirected to an address that is not plain https.')
      u = next
      continue
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      throw new ApiError(502, 'image_unreachable', `${u.hostname} answered ${res.status}.`)
    }
    const declared = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
    if (!IMAGE_TYPES.includes(declared as never)) {
      await res.body?.cancel().catch(() => {})
      throw new ApiError(422, 'not_an_image', 'Only png, jpeg, webp, gif and avif images can be shown.')
    }
    const data = await read(res)
    const type = sniff(data)
    if (!type) throw new ApiError(422, 'not_an_image', 'Only png, jpeg, webp, gif and avif images can be shown.')
    const out = { type, data, at: Date.now() }
    remember(key, out)
    return out
  }
}

export function needImages(row: PluginRow | null) {
  if (!row || row.kind !== 'plugin' || (!(row.manifest as PluginManifest).images?.length && !usesHosts(row.manifest, 'images'))) throw notFound('Plugin images')
  return row
}
