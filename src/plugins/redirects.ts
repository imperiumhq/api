import { ApiError } from '../lib/http'
import type { PluginRow } from './registry'
import { liveHosts } from './hosts'
import { domainAllowed, type PluginManifest } from './sdk/manifest'
import { network } from './supervisor'

const GITHUB_ASSETS = ['objects.githubusercontent.com', 'release-assets.githubusercontent.com', 'codeload.github.com']

export const ASSET_CDNS: Record<string, readonly string[]> = {
  'github.com': GITHUB_ASSETS,
  'api.github.com': GITHUB_ASSETS,
}

export const MAX_HOPS = 5

const REDIRECTS = new Set([301, 302, 303, 307, 308])

const deny = (message: string) => new ApiError(403, 'plugin_permission', message)

export function hopAllowed(row: Pick<PluginRow, 'trusted' | 'granted' | 'manifest'>, host: string, seen: readonly string[], extra: readonly string[] = []) {
  if (row.trusted) return true
  if (!row.granted.includes('network')) return false
  const allow = [...((row.manifest as PluginManifest).network ?? []), ...extra]
  if (domainAllowed(host, allow)) return true
  const h = host.toLowerCase()
  return seen.some((origin) => domainAllowed(origin, allow) && (ASSET_CDNS[origin] ?? []).includes(h))
}

export function parseHop(raw: string, field = 'url') {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    throw new ApiError(422, 'invalid', `${field} must be a full https address.`, field)
  }
  if (u.protocol !== 'https:' || u.username || u.password || raw.length > 4096) throw new ApiError(422, 'invalid', `${field} must be an https address without a user name or password.`, field)
  return u
}

export async function checkHop(row: Pick<PluginRow, 'id' | 'trusted' | 'granted' | 'manifest'>, u: URL, seen: readonly string[]) {
  const given = hopAllowed(row, u.hostname, seen)
  if (!given && !hopAllowed(row, u.hostname, seen, await liveHosts(row, 'network'))) throw deny(`${u.hostname} is not in this plugin's network list.`)
  if (!given && u.protocol !== 'https:') throw deny(`Plugins can only reach ${u.hostname} over https.`)
  try {
    return (await network.check(u.toString())).ips
  } catch {
    throw deny(`Plugins cannot reach ${u.hostname} because it is not a public address.`)
  }
}

export function nextHop(res: Response, from: URL) {
  if (!REDIRECTS.has(res.status)) return null
  const loc = res.headers.get('location')
  if (!loc) return null
  try {
    return new URL(loc, from).toString()
  } catch {
    throw new ApiError(502, 'fetch_failed', `${from.hostname} sent a redirect that is not an address.`)
  }
}

export async function resolveDownload(row: PluginRow, raw: string): Promise<{ url: URL; hops: string[] }> {
  let u = parseHop(raw)
  const seen: string[] = []
  const hops: string[] = []
  for (let i = 0; ; i++) {
    const ips = await checkHop(row, u, seen)
    seen.push(u.hostname.toLowerCase())
    hops.push(u.toString())
    let res: Response
    try {
      res = await network.fetch(u.toString(), { method: 'GET', headers: { 'user-agent': `imperium-plugin/${row.id}` }, redirect: 'manual', signal: AbortSignal.timeout(15_000) }, ips)
    } catch {
      throw new ApiError(502, 'fetch_failed', `Could not reach ${u.hostname}.`)
    }
    const next = nextHop(res, u)
    await res.body?.cancel().catch(() => {})
    if (!next) {
      if (res.status >= 400) throw new ApiError(502, 'fetch_failed', `${u.hostname} answered ${res.status} for that download.`)
      return { url: u, hops }
    }
    if (i + 1 >= MAX_HOPS) throw new ApiError(502, 'fetch_failed', `The download redirected more than ${MAX_HOPS} times.`)
    u = parseHop(next, 'redirect')
  }
}
