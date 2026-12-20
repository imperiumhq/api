const raw = process.env.APP_KEY ?? ''

let key: CryptoKey | undefined
async function appKey() {
  if (key) return key
  const bytes = Buffer.from(raw, 'base64')
  if (bytes.length !== 32) throw new Error('APP_KEY must be 32 bytes, base64 encoded')
  key = await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt'])
  return key
}

export async function seal(text: string): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const out = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await appKey(), new TextEncoder().encode(text)))
  const all = new Uint8Array(12 + out.length)
  all.set(iv)
  all.set(out, 12)
  return all
}

export async function open(blob: Uint8Array): Promise<string> {
  const iv = blob.slice(0, 12)
  const data = blob.slice(12)
  return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, await appKey(), data))
}

export const token = (bytes = 32) => Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString('base64url')

export const hash = (text: string) => new Bun.CryptoHasher('sha256').update(text).digest('hex')
