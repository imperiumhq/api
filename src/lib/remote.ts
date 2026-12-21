import { isIP } from 'node:net'
import { bad } from './http'
import { quiet, resolver } from './dns'

function v4(ip: string): number[] {
  return ip.split('.').map(Number)
}

function privateV4(ip: string): boolean {
  const [a, b, c] = v4(ip) as [number, number, number, number]
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  if (a === 198 && b === 51 && c === 100) return true
  if (a === 203 && b === 0 && c === 113) return true
  if (a >= 224) return true
  return false
}

function expand6(ip: string): number[] | null {
  let s = ip.toLowerCase().split('%')[0]!
  const dotted = s.match(/(\d+\.\d+\.\d+\.\d+)$/)
  if (dotted) {
    const [a, b, c, d] = v4(dotted[1]!) as [number, number, number, number]
    s = s.slice(0, -dotted[1]!.length) + ((a << 8) | b).toString(16) + ':' + ((c << 8) | d).toString(16)
  }
  const halves = s.split('::')
  if (halves.length > 2) return null
  const head = halves[0] ? halves[0].split(':') : []
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0
  if (fill < 0) return null
  const words = [...head, ...Array(fill).fill('0'), ...rest].map((x) => parseInt(x, 16))
  return words.length === 8 && words.every((w) => Number.isInteger(w) && w >= 0 && w <= 0xffff) ? words : null
}

function privateV6(ip: string): boolean {
  const w = expand6(ip)
  if (!w) return true
  if (w.every((x) => x === 0)) return true
  if (w.slice(0, 7).every((x) => x === 0) && w[7] === 1) return true
  const embedded = () => `${w[6]! >> 8}.${w[6]! & 255}.${w[7]! >> 8}.${w[7]! & 255}`
  if (w.slice(0, 5).every((x) => x === 0) && w[5] === 0xffff) return privateV4(embedded())
  if (w.slice(0, 6).every((x) => x === 0)) return privateV4(embedded())
  if (w[0] === 0x64 && w[1] === 0xff9b) return privateV4(embedded())
  if ((w[0]! & 0xfe00) === 0xfc00) return true
  if ((w[0]! & 0xffc0) === 0xfe80) return true
  if ((w[0]! & 0xffc0) === 0xfec0) return true
  if ((w[0]! & 0xff00) === 0xff00) return true
  if (w[0] === 0x2001 && w[1] === 0xdb8) return true
  if (w[0] === 0x2002) return privateV4(`${w[1]! >> 8}.${w[1]! & 255}.${w[2]! >> 8}.${w[2]! & 255}`)
  return false
}

export function privateIp(ip: string): boolean {
  const kind = isIP(ip)
  if (kind === 4) return privateV4(ip)
  if (kind === 6) return privateV6(ip)
  return true
}

const message = 'That address is on a private network. Use the public address of the old host.'

export async function publicHost(raw: string, field = 'host'): Promise<string[]> {
  const host = raw.trim().replace(/^\[|\]$/g, '').toLowerCase()
  if (!host) throw bad('Enter the address of the old host.', field)
  if (isIP(host)) {
    if (privateIp(host)) throw bad(message, field)
    return [host]
  }
  if (!/^[a-z0-9.-]+$/.test(host) || !host.includes('.') || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) throw bad(host.includes('.') ? message : `${raw.trim()} isn't a full address. Try something like files.oldhost.com.`, field)
  const r = resolver()
  const ips = [...(await quiet(r.resolve4(host))), ...(await quiet(r.resolve6(host)))]
  if (!ips.length) throw bad(`We couldn't find ${host}. Check the spelling.`, field)
  if (ips.some(privateIp)) throw bad(message, field)
  return ips
}

export const publicUrl = async (raw: string, field = 'url'): Promise<URL> => (await publicTarget(raw, field)).url

export async function publicTarget(raw: string, field = 'url'): Promise<{ url: URL; ips: string[] }> {
  let u: URL
  try {
    u = new URL(raw.trim())
  } catch {
    throw bad('That is not a web address.', field)
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw bad('Only http and https links can be imported.', field)
  if (u.username || u.password) throw bad('Leave the username and password out of the link.', field)
  return { url: u, ips: await publicHost(u.hostname, field) }
}
