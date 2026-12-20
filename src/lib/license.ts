import type { MiddlewareHandler } from 'hono'
import { enterpriseFeatures, type EnterpriseFeature } from '../../contract/permissions'
import type { LicensePayload, LicenseStatus } from '../../contract/types'
import { sql, type Sql } from './db'
import { ApiError } from './http'

export const LICENSE_PUBLIC_KEY = 'MCowBQYDK2VwAyEAD3wI4+kl4ehdFkEknGMD3ZArf0Eh1Grq7WPT9ZTwp0w='
export const LICENSE_PREFIX = 'IMPERIUM-LICENSE-v1.'
export const GRACE_DAYS = 14
const DAY = 86_400_000

const names: Record<EnterpriseFeature, string> = {
  saml: 'SAML single sign-on',
  oidc: 'OIDC single sign-on',
  scim: 'SCIM provisioning',
  audit: 'Audit log export and retention',
  'white-label': 'Hiding the Powered by Imperium label',
}

export class LicenseError extends Error {}

const keyText = () => process.env.LICENSE_PUBLIC_KEY?.trim() || LICENSE_PUBLIC_KEY

let imported: { text: string; key: Promise<CryptoKey | null> } | undefined

function publicKey() {
  const text = keyText()
  if (!text) return Promise.resolve(null)
  if (imported?.text !== text) {
    const key = crypto.subtle.importKey('spki', Buffer.from(text, 'base64'), { name: 'Ed25519' }, false, ['verify']).catch(() => null)
    imported = { text, key }
  }
  return imported.key
}

const isText = (v: unknown, max = 512): v is string => typeof v === 'string' && v.trim() !== '' && v.length <= max
const isDate = (v: unknown): v is string => typeof v === 'string' && !Number.isNaN(Date.parse(v))

function shape(p: unknown): LicensePayload {
  const bad = () => new LicenseError('The license is signed but its contents are not in a shape this panel understands. Update the panel or ask for a new key.')
  if (!p || typeof p !== 'object' || Array.isArray(p)) throw bad()
  const o = p as Record<string, unknown>
  if (!isText(o.id, 128) || !isText(o.customer) || !isText(o.email, 254) || o.plan !== 'enterprise') throw bad()
  if (!Array.isArray(o.features) || !o.features.every((f) => typeof f === 'string')) throw bad()
  if (typeof o.seats !== 'number' || !Number.isInteger(o.seats) || o.seats < 0) throw bad()
  if (!isDate(o.issuedAt) || !isDate(o.expiresAt)) throw bad()
  return {
    id: o.id,
    customer: o.customer,
    email: o.email,
    plan: 'enterprise',
    features: [...new Set(o.features as string[])],
    seats: o.seats,
    issuedAt: new Date(o.issuedAt).toISOString(),
    expiresAt: new Date(o.expiresAt).toISOString(),
  }
}

export async function verifyLicense(text: string): Promise<LicensePayload> {
  const t = text.replace(/\s+/g, '')
  if (!t.startsWith(LICENSE_PREFIX)) throw new LicenseError('That is not an Imperium license key. It starts with IMPERIUM-LICENSE-v1.')
  const parts = t.slice(LICENSE_PREFIX.length).split('.')
  if (parts.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(parts[0]!) || !/^[A-Za-z0-9_-]+$/.test(parts[1]!)) throw new LicenseError('That license key is cut short or has extra characters. Paste the whole key.')
  const key = await publicKey()
  if (!key) throw new LicenseError('This panel has no license public key set, so it cannot check any license.')
  const payload = Buffer.from(parts[0]!, 'base64url')
  const signature = Buffer.from(parts[1]!, 'base64url')
  const ok = await crypto.subtle.verify({ name: 'Ed25519' }, key, signature, Buffer.from(`${LICENSE_PREFIX}${parts[0]}`, 'ascii')).catch(() => false)
  if (!ok) throw new LicenseError('The license signature does not match. Paste the key exactly as you got it.')
  let parsed: unknown
  try {
    parsed = JSON.parse(payload.toString('utf8'))
  } catch {
    throw new LicenseError('The license is signed but not readable. Ask for a new key.')
  }
  return shape(parsed)
}

export function graceEnd(p: LicensePayload) {
  return new Date(Date.parse(p.expiresAt) + GRACE_DAYS * DAY)
}

export function stateOf(p: LicensePayload, now = new Date()): 'active' | 'grace' | 'expired' {
  if (now.getTime() <= Date.parse(p.expiresAt)) return 'active'
  return now <= graceEnd(p) ? 'grace' : 'expired'
}

let verified: { text: string; key: string; result: LicensePayload | LicenseError } | undefined

async function cachedVerify(text: string) {
  const key = keyText()
  if (verified?.text !== text || verified.key !== key) {
    let result: LicensePayload | LicenseError
    try {
      result = await verifyLicense(text)
    } catch (e) {
      result = e instanceof LicenseError ? e : new LicenseError('That license could not be read.')
    }
    verified = { text, key, result }
  }
  return verified.result
}

export async function storedLicense(db: Sql = sql): Promise<string | null> {
  const [row] = await db`select value from panel_settings where key = 'license'`
  const v = row?.value
  const text = v && typeof v === 'object' && typeof v.text === 'string' ? v.text : null
  return text || null
}

export async function saveLicense(text: string | null, userId: string, db: Sql = sql) {
  if (text === null) await db`delete from panel_settings where key = 'license'`
  else
    await db`insert into panel_settings (key, value, updated_at, updated_by) values ('license', ${{ text }}, now(), ${userId})
      on conflict (key) do update set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`
}

const known = (f: string): f is EnterpriseFeature => (enterpriseFeatures as readonly string[]).includes(f)

export async function features(db: Sql = sql, now = new Date()): Promise<EnterpriseFeature[]> {
  const text = await storedLicense(db)
  if (!text) return []
  const r = await cachedVerify(text)
  if (r instanceof LicenseError || stateOf(r, now) === 'expired') return []
  return r.features.filter(known)
}

export async function hasFeature(name: EnterpriseFeature, db: Sql = sql) {
  return (await features(db)).includes(name)
}

export async function licenseStatus(db: Sql = sql, now = new Date()): Promise<LicenseStatus> {
  const text = await storedLicense(db)
  const [n] = await db`select count(*)::int as n from nodes`
  const used = Number(n?.n ?? 0)
  const keyConfigured = !!keyText()
  if (!text) return { state: 'none', license: null, error: null, keyConfigured, features: [], graceEndsAt: null, nodes: { used, seats: null, over: false } }
  const r = await cachedVerify(text)
  if (r instanceof LicenseError) return { state: 'invalid', license: null, error: r.message, keyConfigured, features: [], graceEndsAt: null, nodes: { used, seats: null, over: false } }
  const state = stateOf(r, now)
  return {
    state,
    license: r,
    error: null,
    keyConfigured,
    features: state === 'expired' ? [] : r.features.filter(known),
    graceEndsAt: graceEnd(r).toISOString(),
    nodes: { used, seats: r.seats, over: used > r.seats },
  }
}

export const enterpriseRequired = (name: EnterpriseFeature) =>
  new ApiError(402, 'enterprise_required', `${names[name]} is part of Imperium Enterprise. Add a license under Admin, License to turn it on.`)

export const feature =
  (name: EnterpriseFeature): MiddlewareHandler =>
  async (_c, next) => {
    if (!(await hasFeature(name))) throw enterpriseRequired(name)
    await next()
  }

export const enterprise = {
  loginBlocked: async (_userId: string, _method: string): Promise<string | null> => null,
  ssoMethods: async (): Promise<{ id: 'oidc' | 'saml'; name: string }[]> => [],
  auditRetentionDays: async (_db: Sql): Promise<number | null> => null,
}
