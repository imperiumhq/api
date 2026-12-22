import { X509Certificate, createHash, createHmac, randomBytes, timingSafeEqual, verify } from 'node:crypto'

export const MAC_HEADER = 'x-imperium-mac'
export const TOKEN_PREFIX = 'imp2_'
export const CLOCK_MS = 5 * 60_000

type Bytes = Uint8Array | string

const sha256 = (v: Bytes) => createHash('sha256').update(v).digest('hex')
const mac = (key: string, ...parts: string[]) => createHmac('sha256', key).update(parts.join('\n')).digest('hex')

function same(a: string, b: string) {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

export const newNonce = () => randomBytes(32).toString('hex')
export const goodNonce = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v)

export const identityFits = (key: string, nonce: string, fingerprint: string, given: unknown) => typeof given === 'string' && same(mac(key, 'imperium identity v1', nonce, fingerprint), given)

export type Call = { node: string; at: number; nonce: string; mac: string }

export function readCall(header: string): Call | null {
  const m = /^Imperium-1 ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.(\d{1,15})\.([0-9a-f]{64})\.([0-9a-f]{64})$/.exec(header)
  return m ? { node: m[1]!, at: Number(m[2]), nonce: m[3]!, mac: m[4]! } : null
}

export const callPath = (path: string) => path.replace(/^\/api(?=\/)/, '')

export const callFits = (key: string, call: Call, method: string, path: string, body: Bytes) => same(mac(key, 'imperium call v1', call.node, String(call.at), call.nonce, method, callPath(path), sha256(body)), call.mac)

export const answerMac = (key: string, nonce: string, status: number, body: Bytes) => mac(key, 'imperium answer v1', nonce, String(status), sha256(body))

export function readPairing(header: string) {
  const m = /^Imperium-Pair ([0-9a-f]{64})\.([0-9a-f]{64})$/.exec(header)
  return m ? { id: m[1]!, mac: m[2]! } : null
}

export const pairingFits = (token: string, body: Bytes, given: string) => same(mac(token, 'imperium pair v1', sha256(body)), given)
export const pairedMac = (token: string, nonce: string, body: Bytes) => mac(token, 'imperium paired v1', nonce, sha256(body))
export const nodeKey = (token: string, theirs: string, ours: string) => mac(token, 'imperium node key v1', theirs, ours)

export function vouchedFor(old: string, now: string, given: unknown): boolean {
  const v = given as { was?: unknown; signature?: unknown } | null
  if (!v || typeof v !== 'object' || typeof v.was !== 'string' || typeof v.signature !== 'string' || !/^([0-9a-f]{2}){8,80}$/.test(v.signature)) return false
  try {
    const print = (c: X509Certificate) => c.fingerprint256.replaceAll(':', '').toLowerCase()
    const before = new X509Certificate(old)
    const was = print(before)
    if (!same(was, v.was) || before.publicKey.asymmetricKeyType !== 'ec') return false
    return verify('sha256', Buffer.from(['imperium certificate v1', was, print(new X509Certificate(now))].join('\n')), before.publicKey, Buffer.from(v.signature, 'hex'))
  } catch {
    return false
  }
}

export type TakeoverCall = { id: string; at: number; nonce: string; mac: string }

export function readTakeover(header: string): TakeoverCall | null {
  const m = /^Imperium-Takeover ([0-9a-f]{64})\.(\d{1,15})\.([0-9a-f]{64})\.([0-9a-f]{64})$/.exec(header)
  return m ? { id: m[1]!, at: Number(m[2]), nonce: m[3]!, mac: m[4]! } : null
}

export const takeoverFits = (token: string, call: TakeoverCall, method: string, path: string, body: Bytes) => same(mac(token, 'imperium takeover v1', String(call.at), call.nonce, method, callPath(path), sha256(body)), call.mac)

export const takeoverAnswerMac = (token: string, nonce: string, status: number, body: Bytes) => mac(token, 'imperium takeover answer v1', nonce, String(status), sha256(body))

export type Freshness = 'fresh' | 'clock' | 'replayed'

export class Calls {
  private seen = new Map<string, number>()
  private swept = 0

  constructor(private since: number) {}

  take(call: Pick<Call, 'node' | 'at' | 'nonce'>, now: number): Freshness {
    if (Math.abs(now - call.at) > CLOCK_MS || call.at < this.since) return 'clock'
    if (now - this.swept > 60_000) {
      this.swept = now
      for (const [k, until] of this.seen) if (until < now) this.seen.delete(k)
    }
    const k = `${call.node}.${call.nonce}`
    if (this.seen.has(k)) return 'replayed'
    this.seen.set(k, now + 2 * CLOCK_MS)
    return 'fresh'
  }

  get size() {
    return this.seen.size
  }
}
