import type { Context } from 'hono'
import { getConnInfo } from 'hono/bun'
import { isIP } from 'node:net'
import { ApiError } from './http'

const hits = new Map<string, number[]>()

export function limit(key: string, max: number, windowMs: number) {
  const now = Date.now()
  const recent = (hits.get(key) ?? []).filter((t) => t > now - windowMs)
  if (recent.length >= max) {
    hits.set(key, recent)
    throw new ApiError(429, 'rate_limited', 'Too many attempts. Wait a few minutes and try again.')
  }
  recent.push(now)
  hits.set(key, recent)
  if (hits.size > 50_000) prune(now)
}

function prune(now: number) {
  for (const [k, v] of hits) if (!v.length || v[v.length - 1]! < now - 3_600_000) hits.delete(k)
}

export const resetLimits = () => hits.clear()

export function clientIp(c: Context): string | null {
  const forwarded = c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? c.req.header('x-real-ip')?.trim()
  let ip: string | undefined
  if (process.env.TRUST_PROXY) ip = forwarded
  if (!ip) {
    try {
      ip = getConnInfo(c).remote.address
    } catch {
      ip = forwarded
    }
  }
  if (!ip) return null
  if (ip.startsWith('::ffff:') && isIP(ip.slice(7)) === 4) ip = ip.slice(7)
  return isIP(ip) ? ip : null
}

export function strikes(key: string, windowMs: number) {
  const since = Date.now() - windowMs
  return (hits.get(key) ?? []).filter((t) => t > since).length
}

export function strike(key: string, windowMs: number) {
  const now = Date.now()
  hits.set(key, [...(hits.get(key) ?? []).filter((t) => t > now - windowMs), now])
  if (hits.size > 50_000) prune(now)
}
