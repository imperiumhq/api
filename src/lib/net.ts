import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { privateIp } from './remote'

export class PrivateAddress extends Error {
  constructor(public host: string) {
    super(`${host} is a private address`)
  }
}

const system = async (host: string) => (await lookup(host, { all: true })).map((a) => a.address)

let find = system
export const useLookup = (fn?: typeof system) => (find = fn ?? system)

const LOOKUP_MS = 10_000

const nameOf = (host: string) => host.replace(/^\[|\]$/g, '')

export const privateAllowed = () => process.env.IMPERIUM_CLOUD !== '1'

export async function addressesOf(host: string, allowPrivate: boolean): Promise<string[]> {
  const name = nameOf(host)
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, no) => (timer = setTimeout(() => no(Object.assign(new Error(`getaddrinfo ${name}`), { code: 'ENOTFOUND' })), LOOKUP_MS)))
  const ips = isIP(name) ? [name] : await Promise.race([find(name), late]).finally(() => clearTimeout(timer))
  clearTimeout(timer)
  late.catch(() => {})
  if (!ips.length) throw Object.assign(new Error(`getaddrinfo ${name}`), { code: 'ENOTFOUND' })
  if (!allowPrivate && ips.some(privateIp)) throw new PrivateAddress(name)
  return [...ips].sort((a, b) => isIP(a) - isIP(b))
}

const UNREACHED = /^(ConnectionRefused|FailedToOpenSocket|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|EADDRNOTAVAIL)$/

export type PinnedInit = RequestInit & { tls?: { ca?: string } }

export async function fetchAt(url: string | URL, init: PinnedInit, ips: readonly string[]): Promise<Response> {
  const u = new URL(url)
  const name = nameOf(u.hostname)
  const headers = new Headers(init.headers)
  headers.set('host', u.host)
  if (!ips.length) throw new Error('No checked address to connect to.')
  const again = init.body === undefined || init.body === null || typeof init.body === 'string' || init.body instanceof Uint8Array
  for (let i = 0; ; i++) {
    const to = new URL(u)
    to.hostname = isIP(ips[i]!) === 6 ? `[${ips[i]}]` : ips[i]!
    try {
      return await fetch(to, {
        redirect: 'manual',
        ...init,
        headers,
        keepalive: false,
        ...(u.protocol === 'https:' ? { tls: { ...init.tls, rejectUnauthorized: true, ...(isIP(name) ? {} : { serverName: name }) } } : {}),
      } as RequestInit)
    } catch (e) {
      if (i + 1 >= ips.length || !again || !UNREACHED.test(String((e as { code?: unknown })?.code ?? ''))) throw e
    }
  }
}
