import { readFile } from 'node:fs/promises'
import { sql, type Sql } from '../lib/db'
import { ApiError } from '../lib/http'
import { setting, updateSettings } from '../lib/settings'
import { registryKeys, signerName } from './keys'
import { MAX_HOPS, nextHop } from './redirects'
import { getPlugin, type PluginRow } from './registry'
import { firstPartyAllowed, isReservedId, reservedMessage } from './sdk/manifest'
import { parseSig, revokedReason, verifyRevocations, verifySig, type RevocationEntry } from './sdk/signature'
import { assetPath, packageFile, sha256, sri } from './store'
import { network, stop } from './supervisor'

export type Status = 'verified' | 'unverified' | 'invalid'

export type Verification = { status: Status; keyId: string | null; signedAt: string | null; reason: string | null; sigJson: string | null; source: string | null }

export const LABELS: Record<Status, string> = {
  verified: 'Verified by Imperium',
  unverified: 'Unverified, not reviewed by Imperium',
  invalid: 'Signature invalid',
}

export async function verifyPackage(pkg: { id: string; version: string }, hash: string, sigText: string | null): Promise<Verification> {
  if (!sigText || !sigText.trim()) return { status: 'unverified', keyId: null, signedAt: null, reason: null, sigJson: null, source: null }
  const sig = parseSig(sigText)
  if (!sig) return { status: 'invalid', keyId: null, signedAt: null, reason: 'The signature file is not an Imperium signature.', sigJson: null, source: null }
  const r = await verifySig(sig, { id: pkg.id, version: pkg.version, sha256: hash }, registryKeys())
  const base = { keyId: sig.keyId, signedAt: sig.signedAt ?? null, sigJson: JSON.stringify(sig), source: sig.source ?? null }
  return r.ok ? { status: 'verified', reason: null, ...base } : { status: 'invalid', reason: r.reason, ...base }
}

export function verificationView(row: PluginRow) {
  const status = row.signature as Status
  return {
    status,
    label: LABELS[status],
    keyId: row.signed_by,
    signer: status === 'verified' ? signerName(row.signed_by) : null,
    signedAt: row.signed_at ? row.signed_at.toISOString() : null,
    verifiedAt: row.verified_at ? row.verified_at.toISOString() : null,
    revoked: row.revoked_reason,
  }
}

export const verifiedOnlyForced = () => process.env.PLUGINS_VERIFIED_ONLY === '1' || process.env.PLUGINS_VERIFIED_ONLY === 'true'

export async function verifiedOnly(db: Sql = sql) {
  if (verifiedOnlyForced()) return true
  return !!(await setting<{ verifiedOnly: boolean }>('plugins', db)).verifiedOnly
}

export async function setVerifiedOnly(on: boolean, userId: string, db: Sql = sql) {
  return updateSettings({ plugins: { verifiedOnly: on } }, userId, db, true)
}

export async function revocationEntries(db: Sql = sql): Promise<RevocationEntry[]> {
  const [r] = await db`select entries from plugin_revocations where id = 1`
  return (r?.entries as RevocationEntry[] | undefined) ?? []
}

export async function revokedFor(pkg: { id: string; version: string; sha256: string; keyId: string | null }) {
  return revokedReason(await revocationEntries(), pkg)
}

export const firstPartyOk = (id: string, v: Pick<Verification, 'status' | 'source'>) => firstPartyAllowed(id, { verified: v.status === 'verified', source: v.source })

export const RESERVED_MESSAGE = reservedMessage

export class IntegrityError extends Error {
  constructor(message: string, public kind: 'integrity' | 'signature' | 'revoked' = 'integrity', public detail = '') {
    super(message)
  }
}

export async function recheck(row: PluginRow) {
  let bytes: Uint8Array
  try {
    bytes = new Uint8Array(await readFile(packageFile(row.id, row.package_hash)))
  } catch {
    throw new IntegrityError('The package file is missing from disk.')
  }
  if (sha256(bytes) !== row.package_hash) throw new IntegrityError('The package on disk no longer matches what was installed.')
  for (const [rel, info] of Object.entries(row.files)) {
    let data: Uint8Array
    try {
      data = new Uint8Array(await readFile(assetPath(row.id, row.package_hash, rel)))
    } catch {
      throw new IntegrityError(`${rel} is missing from disk.`)
    }
    if (sri(data) !== info.sri) throw new IntegrityError(`${rel} was changed on disk after install.`)
  }
  if (row.signature_json) {
    const v = await verifyPackage({ id: row.id, version: row.version }, row.package_hash, row.signature_json)
    if (v.status !== 'verified') throw new IntegrityError(`The signature no longer checks out: ${v.reason}`, 'signature')
    if (!firstPartyOk(row.id, v)) throw new IntegrityError(RESERVED_MESSAGE(row.id), 'signature')
  } else if (row.signature === 'invalid') throw new IntegrityError('The signature is invalid.', 'signature')
  else if (isReservedId(row.id)) throw new IntegrityError(RESERVED_MESSAGE(row.id), 'signature')
  const revoked = await revokedFor({ id: row.id, version: row.version, sha256: row.package_hash, keyId: row.signed_by })
  if (revoked) throw new IntegrityError(`Revoked by Imperium: ${revoked}`, 'revoked', revoked)
  await sql`update plugins set verified_at = now() where id = ${row.id}`
}

async function notifyAdmins(tx: Sql, title: string, body: string) {
  await tx`insert into notifications (user_id, kind, title, body) select id, 'plugin', ${title.slice(0, 200)}, ${body.slice(0, 1000)} from users where admin and suspended_at is null`
}

export async function turnOff(id: string, opts: { reason: string; action: string; revoked?: string; invalid?: boolean; title: string }) {
  const row = await getPlugin(id)
  if (!row) return
  await sql.begin(async (tx) => {
    await tx`update plugins set enabled = false, default_theme = false, disabled_reason = ${opts.reason}, updated_at = now(),
      revoked_reason = coalesce(${opts.revoked ?? null}, revoked_reason), signature = case when ${!!opts.invalid} then 'invalid' else signature end where id = ${id}`
    await tx`insert into audit_log (actor_id, action, target, before, after) values (null, ${opts.action}, ${id}, ${{ enabled: row.enabled, version: row.version }}, ${{ enabled: false, reason: opts.reason }})`
    if (row.enabled) await notifyAdmins(tx, opts.title, `${opts.reason} It has been turned off.`)
  })
  await stop(id)
}

const DEFAULT_REVOCATION_URL = 'https://github.com/imperiumhq/registry/releases/latest/download/revoked.json'

export function revocationUrl() {
  const v = process.env.PLUGIN_REVOCATION_URL
  if (v === undefined) return process.env.NODE_ENV === 'test' ? null : DEFAULT_REVOCATION_URL
  return v === '' || v === 'off' ? null : v
}

export async function revocationStatus() {
  const [r] = await sql`select issued_at, checked_at, last_error, jsonb_array_length(entries)::int as entries from plugin_revocations where id = 1`
  return { enabled: revocationUrl() !== null, url: revocationUrl(), issuedAt: r?.issued_at ? new Date(r.issued_at).toISOString() : null, checkedAt: r?.checked_at ? new Date(r.checked_at).toISOString() : null, entries: r?.entries ?? 0, error: r?.last_error ?? null }
}

export async function applyRevocations() {
  const entries = await revocationEntries()
  const rows = await sql`select id, version, package_hash, signed_by, revoked_reason, manifest->>'name' as name from plugins`
  const revoked: string[] = []
  for (const r of rows) {
    const reason = revokedReason(entries, { id: r.id, version: r.version, sha256: r.package_hash, keyId: r.signed_by })
    if (!reason || r.revoked_reason) continue
    revoked.push(r.id)
    await turnOff(r.id, { reason: `Revoked by Imperium: ${reason}`, action: 'plugins.revoked', revoked: reason, title: `${r.name ?? r.id} was revoked` })
  }
  return revoked
}

async function fetchPublic(start: string) {
  const signal = AbortSignal.timeout(20_000)
  let at = start
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    const { url, ips } = await network.check(at)
    const res = await network.fetch(url.toString(), { redirect: 'manual', headers: { accept: 'application/json' }, signal }, ips)
    const next = nextHop(res, url)
    if (!next) return res
    await res.body?.cancel().catch(() => {})
    if (url.protocol === 'https:' && !next.startsWith('https:')) throw new Error('The revocation list redirected to an address that is not https.')
    at = next
  }
  throw new Error('The revocation list redirected too many times.')
}

export async function checkRevocations(opts: { force?: boolean } = {}) {
  const url = revocationUrl()
  if (!url) return { checked: false, revoked: [] as string[] }
  const [cur] = await sql`select issued_at, fetched_at from plugin_revocations where id = 1`
  if (!opts.force && cur && new Date(cur.fetched_at).getTime() > Date.now() - 86_400_000) return { checked: false, revoked: [] as string[] }
  try {
    const res = await fetchPublic(url)
    if (!res.ok) throw new Error(`The revocation list answered ${res.status}.`)
    const text = await res.text()
    if (text.length > 1024 * 1024) throw new Error('The revocation list is over 1 MB.')
    const list = await verifyRevocations(text, registryKeys())
    if (cur?.issued_at && Date.parse(list.issuedAt) < new Date(cur.issued_at).getTime()) throw new Error('The revocation list is older than the one this panel already has.')
    await sql`insert into plugin_revocations (id, issued_at, entries, fetched_at, checked_at, last_error) values (1, ${list.issuedAt}, ${JSON.stringify(list.entries)}::text::jsonb, now(), now(), null)
      on conflict (id) do update set issued_at = excluded.issued_at, entries = excluded.entries, fetched_at = now(), checked_at = now(), last_error = null`
  } catch (e) {
    const message = (e instanceof Error ? e.message : String(e)).slice(0, 500)
    await sql`insert into plugin_revocations (id, fetched_at, last_error) values (1, now() - interval '23 hours', ${message})
      on conflict (id) do update set fetched_at = now() - interval '23 hours', last_error = ${message}`
    return { checked: false, revoked: [] as string[], error: message }
  }
  return { checked: true, revoked: await applyRevocations() }
}

export async function guard(row: PluginRow) {
  try {
    await recheck(row)
  } catch (e) {
    if (!(e instanceof IntegrityError)) throw e
    const name = row.manifest.name ?? row.id
    const action = e.kind === 'revoked' ? 'plugins.revoked' : e.kind === 'signature' ? 'plugins.signature_failed' : 'plugins.integrity_failed'
    await turnOff(row.id, { reason: e.message, action, revoked: e.kind === 'revoked' ? e.detail : undefined, invalid: e.kind === 'signature', title: e.kind === 'revoked' ? `${name} was revoked` : `${name} failed its integrity check` })
    throw new ApiError(409, e.kind === 'revoked' ? 'revoked' : e.kind === 'signature' ? 'invalid_signature' : 'integrity_failed', e.message)
  }
  if (row.signature !== 'verified' && (await verifiedOnly())) {
    await turnOff(row.id, { reason: 'This panel only allows plugins verified by Imperium.', action: 'plugins.unverified_blocked', title: `${row.manifest.name ?? row.id} is not verified` })
    throw new ApiError(403, 'verified_only', 'This panel only allows plugins verified by Imperium, and this one is not.')
  }
}
