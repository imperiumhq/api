import { X509Certificate } from 'node:crypto'
import { isIP } from 'node:net'

export type Place = { url: string; cert: string | null }

const NOT_PINNED = 'That is not the certificate of this node.'

export function readCertificate(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > 16_384) return null
  try {
    return new X509Certificate(v).toString()
  } catch {
    return null
  }
}

export const fingerprintOf = (cert: string) => new X509Certificate(cert).fingerprint256.replaceAll(':', '').toLowerCase()

export function pinned(cert: string) {
  const want = new X509Certificate(cert).fingerprint256
  return {
    ca: cert,
    rejectUnauthorized: true,
    checkServerIdentity: (_host: string, shown: { fingerprint256?: string }) => (shown.fingerprint256 === want ? undefined : new Error(NOT_PINNED)),
  }
}

export const placeOf = (url: string, cert: string | null): Place => {
  const base = url.replace(/\/+$/, '')
  return { url: cert ? base.replace(/^http:/i, 'https:') : base, cert }
}

export const plainOf = (url: string) => url.replace(/\/+$/, '').replace(/^https:/i, 'http:')

export function nodeFetch(place: Place, url: string | URL, init: RequestInit): Promise<Response> {
  if (!place.cert) return fetch(url, init)
  if (new URL(url).protocol !== 'https:') return Promise.reject(new Error('This node is only reached over TLS.'))
  return fetch(url, { ...init, redirect: 'error', tls: pinned(place.cert) } as RequestInit)
}

export function certificateTrouble(e: unknown) {
  const { code, message } = (e ?? {}) as { code?: unknown; message?: unknown }
  return message === NOT_PINNED || (typeof code === 'string' && /CERT|ISSUER|SELF_SIGNED/.test(code))
}

export function onThisMachine(url: string) {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, '')
    return host === 'localhost' || (isIP(host) === 4 && host.startsWith('127.')) || host === '::1'
  } catch {
    return false
  }
}

export type Connection = 'encrypted' | 'certificate' | 'local' | 'open'

export function connectionOf(url: string | null, cert: string | null): Connection | null {
  if (!url) return null
  if (cert) return 'encrypted'
  if (/^https:/i.test(url)) return 'certificate'
  return onThisMachine(url) ? 'local' : 'open'
}
