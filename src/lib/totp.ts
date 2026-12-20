const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

export function base32(bytes: Uint8Array): string {
  let out = ''
  let bits = 0
  let value = 0
  for (const b of bytes) {
    value = (value << 8) | b
    bits += 8
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31]
  return out
}

export function unbase32(text: string): Uint8Array<ArrayBuffer> {
  const clean = text.toUpperCase().replace(/[\s=-]/g, '')
  const out: number[] = []
  let bits = 0
  let value = 0
  for (const ch of clean) {
    const i = alphabet.indexOf(ch)
    if (i < 0) throw new Error('invalid base32')
    value = (value << 5) | i
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255)
      bits -= 8
    }
  }
  return new Uint8Array(out) as Uint8Array<ArrayBuffer>
}

export const newSecret = () => base32(crypto.getRandomValues(new Uint8Array(20)))

export const stepAt = (ms = Date.now()) => Math.floor(ms / 1000 / 30)

export async function codeAt(secret: Uint8Array<ArrayBuffer>, step: number, digits = 6): Promise<string> {
  const counter = new Uint8Array(8)
  new DataView(counter.buffer).setBigUint64(0, BigInt(step))
  const key = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign'])
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, counter))
  const offset = mac[19]! & 15
  const bin = ((mac[offset]! & 127) << 24) | (mac[offset + 1]! << 16) | (mac[offset + 2]! << 8) | mac[offset + 3]!
  return String(bin % 10 ** digits).padStart(digits, '0')
}

export async function totp(secret: string, ms = Date.now()) {
  return codeAt(unbase32(secret), stepAt(ms))
}

export async function verifyTotp(secret: string, input: string, opts: { now?: number; after?: number } = {}): Promise<number | null> {
  const code = input.replace(/\s/g, '')
  if (!/^\d{6}$/.test(code)) return null
  const key = unbase32(secret)
  const now = stepAt(opts.now)
  for (const step of [now - 1, now, now + 1]) {
    if (opts.after !== undefined && step <= opts.after) continue
    if (timingSafe(await codeAt(key, step), code)) return step
  }
  return null
}

function timingSafe(a: string, b: string) {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

export function otpauthUrl(secret: string, account: string, issuer = 'Imperium') {
  const label = encodeURIComponent(`${issuer}:${account}`)
  const q = new URLSearchParams({ secret, issuer, algorithm: 'SHA1', digits: '6', period: '30' })
  return `otpauth://totp/${label}?${q}`
}

export function recoveryCodes(count = 10): string[] {
  return Array.from({ length: count }, () => {
    const s = base32(crypto.getRandomValues(new Uint8Array(7))).toLowerCase().slice(0, 10)
    return `${s.slice(0, 5)}-${s.slice(5)}`
  })
}

export const normalizeRecovery = (code: string) => code.toLowerCase().replace(/[^a-z2-7]/g, '')
