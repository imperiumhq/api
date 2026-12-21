import { createDecipheriv, createHmac, createPublicKey, timingSafeEqual } from 'node:crypto'

export type OldKeys = Uint8Array[]

export function oldKeys(text: string): OldKeys | null {
  const out: OldKeys = []
  for (const part of text.split(',').map((p) => p.trim().replace(/^APP_KEY\s*=\s*/, '').replace(/^["']|["']$/g, '')).filter(Boolean)) {
    const bytes = part.startsWith('base64:') ? new Uint8Array(Buffer.from(part.slice(7), 'base64')) : new TextEncoder().encode(part)
    if (bytes.length !== 32 && bytes.length !== 16) return null
    out.push(bytes)
  }
  return out.length ? out : null
}

export function unserialize(text: string): string {
  const m = /^s:(\d+):"/.exec(text)
  if (!m || !text.endsWith('";')) return text
  const inner = text.slice(m[0].length, -2)
  return Buffer.byteLength(inner) === Number(m[1]) ? inner : text
}

const same = (a: Buffer, b: Buffer) => a.length === b.length && timingSafeEqual(a, b)

function openWith(key: Uint8Array, iv: string, value: string, mac: string, tag: string): string | null {
  const size = key.length === 32 ? 256 : 128
  try {
    if (tag) {
      const at = Buffer.from(tag, 'base64')
      if (at.length !== 16) return null
      const d = createDecipheriv(`aes-${size}-gcm` as 'aes-256-gcm', key, Buffer.from(iv, 'base64'))
      d.setAuthTag(at)
      return Buffer.concat([d.update(Buffer.from(value, 'base64')), d.final()]).toString('utf8')
    }
    const want = createHmac('sha256', key).update(iv + value).digest('hex')
    if (!same(Buffer.from(want), Buffer.from(mac))) return null
    const d = createDecipheriv(`aes-${size}-cbc`, key, Buffer.from(iv, 'base64'))
    return Buffer.concat([d.update(Buffer.from(value, 'base64')), d.final()]).toString('utf8')
  } catch {
    return null
  }
}

export function reveal(keys: OldKeys | null, payload: string | null | undefined): string | null {
  if (!keys || !payload) return null
  let box: { iv?: unknown; value?: unknown; mac?: unknown; tag?: unknown }
  try {
    box = JSON.parse(Buffer.from(payload, 'base64').toString('utf8'))
  } catch {
    return null
  }
  if (!box || typeof box.iv !== 'string' || typeof box.value !== 'string') return null
  for (const key of keys) {
    const text = openWith(key, box.iv, box.value, typeof box.mac === 'string' ? box.mac : '', typeof box.tag === 'string' ? box.tag : '')
    if (text !== null) return unserialize(text)
  }
  return null
}

const chunk = (b: Uint8Array) => {
  const n = Buffer.alloc(4)
  n.writeUInt32BE(b.length)
  return Buffer.concat([n, b])
}

const mpint = (b: Buffer) => {
  let i = 0
  while (i < b.length - 1 && b[i] === 0) i++
  const t = b.subarray(i)
  return chunk(t[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), t]) : t)
}

const CURVES: Record<string, string> = { 'P-256': 'nistp256', 'P-384': 'nistp384', 'P-521': 'nistp521' }

export function openssh(text: string): string | null {
  const t = text.trim()
  if (/^(ssh-(ed25519|rsa)|ecdsa-sha2-nistp(256|384|521)) [A-Za-z0-9+/=]+/.test(t)) return t
  if (!t.startsWith('-----BEGIN ') || !t.includes('PUBLIC KEY-----')) return null
  try {
    const jwk = createPublicKey(t).export({ format: 'jwk' })
    const part = (k: 'x' | 'y' | 'e' | 'n') => Buffer.from(jwk[k]!, 'base64url')
    let type: string
    let blob: Buffer
    if (jwk.kty === 'OKP' && jwk.crv === 'Ed25519') {
      type = 'ssh-ed25519'
      blob = chunk(part('x'))
    } else if (jwk.kty === 'RSA') {
      type = 'ssh-rsa'
      blob = Buffer.concat([mpint(part('e')), mpint(part('n'))])
    } else if (jwk.kty === 'EC' && jwk.crv && CURVES[jwk.crv]) {
      type = `ecdsa-sha2-${CURVES[jwk.crv]}`
      blob = Buffer.concat([chunk(Buffer.from(CURVES[jwk.crv]!)), chunk(Buffer.concat([Buffer.from([4]), part('x'), part('y')]))])
    } else return null
    return `${type} ${Buffer.concat([chunk(Buffer.from(type)), blob]).toString('base64')}`
  } catch {
    return null
  }
}
