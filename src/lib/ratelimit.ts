import type { Context } from 'hono'
import { getConnInfo } from 'hono/bun'
import { BlockList, isIP } from 'node:net'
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

const inside = new BlockList()
for (const [net, bits] of [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['127.0.0.0', 8], ['169.254.0.0', 16], ['100.64.0.0', 10]] as const) inside.addSubnet(net, bits, 'ipv4')
for (const [net, bits] of [['::1', 128], ['fc00::', 7], ['fe80::', 10]] as const) inside.addSubnet(net, bits, 'ipv6')

const CLOUDFLARE =
  '173.245.48.0/20,103.21.244.0/22,103.22.200.0/22,103.31.4.0/22,141.101.64.0/18,108.162.192.0/18,190.93.240.0/20,188.114.96.0/20,197.234.240.0/22,198.41.128.0/17,162.158.0.0/15,104.16.0.0/13,104.24.0.0/14,172.64.0.0/13,131.0.72.0/22,2400:cb00::/32,2606:4700::/32,2803:f800::/32,2405:b500::/32,2405:8100::/32,2a06:98c0::/29,2c0f:f248::/32'

let known: { from: string; list: BlockList } | undefined

function named(setting: string) {
  if (known?.from === setting) return known.list
  const list = new BlockList()
  for (const part of setting.replace(/\bcloudflare\b/i, CLOUDFLARE).split(',')) {
    const [net = '', bits] = part.trim().split('/')
    const kind = isIP(net)
    if (!kind) continue
    const most = kind === 6 ? 128 : 32
    const n = bits === undefined ? most : Number(bits)
    if (Number.isInteger(n) && n >= 0 && n <= most) list.addSubnet(net, n, kind === 6 ? 'ipv6' : 'ipv4')
  }
  known = { from: setting, list }
  return list
}

const tidy = (v: string | undefined) => {
  let ip = v?.trim() ?? ''
  if (/^::ffff:/i.test(ip) && isIP(ip.slice(7)) === 4) ip = ip.slice(7)
  return isIP(ip) && !ip.includes('%') ? ip : null
}

export function forwardedIp(header: string, setting: string): string | null {
  const chain = header.split(',').map(tidy)
  let last: string | null = null
  for (let i = chain.length - 1; i >= 0; i--) {
    const ip = chain[i]
    if (!ip) return last
    last ??= ip
    const kind = isIP(ip) === 6 ? 'ipv6' : 'ipv4'
    if (named(setting).check(ip, kind)) {
      last = ip
      continue
    }
    if (!inside.check(ip, kind)) return ip
  }
  return last
}

export function keepPeer(c: Context<any>) {
  try {
    c.set('peer', getConnInfo(c).remote.address)
  } catch {}
}

export function clientIp(c: Context<any>): string | null {
  const chain = c.req.header('x-forwarded-for')
  const setting = process.env.TRUST_PROXY
  const forwarded = () => (chain ? forwardedIp(chain, setting ?? '') : tidy(c.req.header('x-real-ip')))
  if (setting) {
    const ip = forwarded()
    if (ip) return ip
  }
  try {
    return tidy(c.get('peer') ?? getConnInfo(c).remote.address)
  } catch {
    return forwarded()
  }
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
