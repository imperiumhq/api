import { satisfies } from './manifest'

export const SIG_PREFIX = 'imperium-plugin-v1'
export const REVOKED_PREFIX = 'imperium-revoked-v1'

export type PublicKeys = Record<string, string>

export type SigFile = { keyId: string; id: string; version: string; sha256: string; sig: string; signedAt?: string; source?: string }

export type RevocationEntry = { sha256?: string; id?: string; versions?: string; keyId?: string; reason: string }

export type Revocations = { issuedAt: string; entries: RevocationEntry[] }

export type SignedRevocations = { keyId: string; payload: string; sig: string }

const enc = new TextEncoder()
const KEY_ID = /^[a-z0-9][a-z0-9.-]{0,63}$/
const HEX64 = /^[0-9a-f]{64}$/
const B64 = /^[A-Za-z0-9+/]{86}==$/
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

export const signedMessage = (id: string, version: string, sha256: string, source?: string) => enc.encode(`${SIG_PREFIX}\n${id}\n${version}\n${sha256}${source === undefined ? '' : `\nsource ${source}`}`)

export const revocationMessage = (payload: string) => enc.encode(`${REVOKED_PREFIX}\n${payload}`)

export function parseSig(text: string): SigFile | null {
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    return null
  }
  if (!isObj(v)) return null
  for (const k of Object.keys(v)) if (!['keyId', 'id', 'version', 'sha256', 'sig', 'signedAt', 'source'].includes(k)) return null
  const { keyId, id, version, sha256, sig, signedAt, source } = v
  if (typeof keyId !== 'string' || !KEY_ID.test(keyId)) return null
  if (typeof id !== 'string' || id.length > 64 || typeof version !== 'string' || version.length > 64) return null
  if (typeof sha256 !== 'string' || !HEX64.test(sha256) || typeof sig !== 'string' || !B64.test(sig)) return null
  if (signedAt !== undefined && (typeof signedAt !== 'string' || Number.isNaN(Date.parse(signedAt)))) return null
  if (source !== undefined && (typeof source !== 'string' || !source || source.length > 300 || /[\u0000-\u001f\u007f\s]/.test(source))) return null
  return { keyId, id, version, sha256, sig, ...(typeof signedAt === 'string' ? { signedAt: new Date(signedAt).toISOString() } : {}), ...(typeof source === 'string' ? { source } : {}) }
}

const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
const tob64 = (b: Uint8Array) => btoa(String.fromCharCode(...b))

const imported = new Map<string, Promise<CryptoKey | null>>()

function publicKey(spki: string) {
  let k = imported.get(spki)
  if (!k) {
    k = crypto.subtle.importKey('spki', b64(spki), { name: 'Ed25519' }, false, ['verify']).catch(() => null)
    imported.set(spki, k)
  }
  return k
}

async function check(keys: PublicKeys, keyId: string, sig: string, message: Uint8Array<ArrayBuffer>) {
  const spki = Object.hasOwn(keys, keyId) ? keys[keyId] : undefined
  if (!spki) return `The signing key ${keyId} is not one this panel knows.`
  const key = await publicKey(spki)
  if (!key) return `The signing key ${keyId} is broken.`
  const ok = await crypto.subtle.verify({ name: 'Ed25519' }, key, b64(sig), message).catch(() => false)
  return ok ? null : 'The signature does not match.'
}

export type SigCheck = { ok: true } | { ok: false; reason: string }

export async function verifySig(sig: SigFile, expect: { id: string; version: string; sha256: string }, keys: PublicKeys): Promise<SigCheck> {
  if (sig.id !== expect.id || sig.version !== expect.version) return { ok: false, reason: `The signature is for ${sig.id} ${sig.version}, not ${expect.id} ${expect.version}.` }
  if (sig.sha256 !== expect.sha256) return { ok: false, reason: 'The package has changed since it was signed.' }
  const problem = await check(keys, sig.keyId, sig.sig, signedMessage(sig.id, sig.version, sig.sha256, sig.source))
  return problem ? { ok: false, reason: problem } : { ok: true }
}

export async function signPackage(privateKey: CryptoKey, keyId: string, id: string, version: string, sha256: string, signedAt = new Date(), source?: string): Promise<SigFile> {
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, privateKey, signedMessage(id, version, sha256, source)))
  return { keyId, id, version, sha256, sig: tob64(sig), signedAt: signedAt.toISOString(), ...(source === undefined ? {} : { source }) }
}

export async function signRevocations(privateKey: CryptoKey, keyId: string, list: Revocations): Promise<SignedRevocations> {
  const payload = JSON.stringify(list)
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, privateKey, revocationMessage(payload)))
  return { keyId, payload, sig: tob64(sig) }
}

export async function verifyRevocations(text: string, keys: PublicKeys): Promise<Revocations> {
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    throw new Error('revoked.json is not JSON.')
  }
  if (!isObj(v) || typeof v.keyId !== 'string' || typeof v.payload !== 'string' || typeof v.sig !== 'string' || !B64.test(v.sig)) throw new Error('revoked.json is not in the expected shape.')
  const problem = await check(keys, v.keyId, v.sig, revocationMessage(v.payload))
  if (problem) throw new Error(`revoked.json: ${problem}`)
  const p = JSON.parse(v.payload) as unknown
  if (!isObj(p) || typeof p.issuedAt !== 'string' || Number.isNaN(Date.parse(p.issuedAt)) || !Array.isArray(p.entries)) throw new Error('revoked.json has no issuedAt or entries.')
  const entries: RevocationEntry[] = []
  for (const e of p.entries) {
    if (!isObj(e) || typeof e.reason !== 'string' || !e.reason.trim()) continue
    const out: RevocationEntry = { reason: e.reason.trim().slice(0, 500) }
    if (typeof e.sha256 === 'string' && HEX64.test(e.sha256)) out.sha256 = e.sha256
    if (typeof e.id === 'string') out.id = e.id
    if (typeof e.versions === 'string') out.versions = e.versions
    if (typeof e.keyId === 'string') out.keyId = e.keyId
    if (out.sha256 || out.id || out.keyId) entries.push(out)
  }
  return { issuedAt: new Date(p.issuedAt).toISOString(), entries }
}

export function revokedReason(entries: RevocationEntry[], pkg: { id: string; version: string; sha256: string; keyId: string | null }) {
  for (const e of entries) {
    if (e.sha256 && e.sha256 === pkg.sha256) return e.reason
    if (e.keyId && !e.id && !e.sha256 && pkg.keyId === e.keyId) return e.reason
    if (e.id && e.id === pkg.id && !e.sha256 && (!e.versions || satisfies(pkg.version, e.versions))) return e.reason
  }
  return null
}
