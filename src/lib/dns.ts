import * as dns from 'node:dns/promises'
import type { DnsRecord } from '../../contract/types'

export type Srv = { name: string; port: number; priority: number; weight: number }

export interface Resolver {
  resolve4(host: string): Promise<string[]>
  resolve6(host: string): Promise<string[]>
  resolveCname(host: string): Promise<string[]>
  resolveSrv(host: string): Promise<Srv[]>
  resolveTxt(host: string): Promise<string[][]>
}

const system: Resolver = {
  resolve4: (h) => dns.resolve4(h),
  resolve6: (h) => dns.resolve6(h),
  resolveCname: (h) => dns.resolveCname(h),
  resolveSrv: (h) => dns.resolveSrv(h),
  resolveTxt: (h) => dns.resolveTxt(h),
}

let current: Resolver = system
export const useResolver = (r?: Resolver) => (current = r ?? system)
export const resolver = () => current

export async function quiet<T>(p: Promise<T[]>): Promise<T[]> {
  try {
    return await p
  } catch {
    return []
  }
}

export const srvGames: Record<string, string> = { minecraft: '_minecraft._tcp' }

export const bare = (h: string) => h.trim().toLowerCase().replace(/\.$/, '')

export const labelOk = (n: string) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(n)

export function domainOk(d: string) {
  if (d.length > 253 || !d.includes('.')) return false
  const parts = d.split('.')
  if (!/^[a-z]{2,63}$/.test(parts[parts.length - 1]!) && !/^xn--[a-z0-9-]+$/.test(parts[parts.length - 1]!)) return false
  return parts.every(labelOk)
}

export function subdomainRecords(name: string, zone: string, game: string, ip: string, port: number): DnsRecord[] {
  const out: DnsRecord[] = [{ type: ip.includes(':') ? 'AAAA' : 'A', name: `${name}.${zone}`, value: ip }]
  const srv = srvGames[game]
  if (srv) out.push({ type: 'SRV', name: `${srv}.${name}.${zone}`, value: `0 5 ${port} ${name}.${zone}` })
  return out
}

export function domainRecords(d: { domain: string; kind: 'game' | 'web'; port: number; token: string }, game: string, node: { fqdn: string; ip: string }): DnsRecord[] {
  const out: DnsRecord[] = [
    { type: 'CNAME', name: d.domain, value: node.fqdn },
    { type: node.ip.includes(':') ? 'AAAA' : 'A', name: d.domain, value: node.ip, optional: true },
  ]
  const srv = srvGames[game]
  if (d.kind === 'game' && srv) out.push({ type: 'SRV', name: `${srv}.${d.domain}`, value: `0 5 ${d.port} ${node.fqdn}`, optional: true })
  if (d.kind === 'web') out.push({ type: 'TXT', name: `_imperium.${d.domain}`, value: `imperium-verify=${d.token}` })
  return out
}

export async function pointsAt(host: string, node: { fqdn: string; ips: string[] }): Promise<boolean> {
  const r = resolver()
  const fqdn = bare(node.fqdn)
  const cname = (await quiet(r.resolveCname(host))).map(bare)
  if (cname.includes(fqdn)) return true
  const ips = [...(await quiet(r.resolve4(host))), ...(await quiet(r.resolve6(host)))]
  return ips.some((ip) => node.ips.includes(ip))
}

export async function nodeIps(fqdn: string, known: string[]): Promise<string[]> {
  const r = resolver()
  return [...new Set([...known, ...(await quiet(r.resolve4(fqdn))), ...(await quiet(r.resolve6(fqdn)))])]
}

export async function verifyDomain(d: { domain: string; kind: 'game' | 'web'; token: string }, game: string, node: { fqdn: string; ips: string[] }): Promise<string | null> {
  const r = resolver()
  let pointed = await pointsAt(d.domain, node)
  const srv = srvGames[game]
  if (!pointed && d.kind === 'game' && srv) {
    for (const s of await quiet(r.resolveSrv(`${srv}.${d.domain}`))) {
      const target = bare(s.name)
      if (target === bare(node.fqdn) || (await pointsAt(target, node))) {
        pointed = true
        break
      }
    }
  }
  if (!pointed) return `${d.domain} doesn't point at ${node.fqdn} yet. Add the records below, then check again. DNS changes can take a few minutes.`
  if (d.kind === 'web') {
    const txt = (await quiet(r.resolveTxt(`_imperium.${d.domain}`))).map((parts) => parts.join(''))
    if (!txt.includes(`imperium-verify=${d.token}`)) return `The TXT record on _imperium.${d.domain} is missing or doesn't match yet.`
  }
  return null
}
