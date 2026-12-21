import { sql } from '../lib/db'
import { ApiError, conflict } from '../lib/http'
import { CssError, sanitizeCss } from './css'
import { getPlugin, type PluginRow } from './registry'
import { compareVersions, MANIFEST_FILE, parseVersion, satisfies, validateManifest, type Manifest } from './sdk/manifest'
import { readZip, ZipError } from './sdk/zip'
import { firstPartyOk, RESERVED_MESSAGE, revokedFor, verifiedOnly, verifyPackage } from './verify'
import { pruneVersions, sha256, sri, writePackage, type FileInfo } from './store'

export const PANEL_VERSION = () => process.env.IMPERIUM_VERSION || '1.0.0'

export class Refused extends ApiError {
  constructor(status: 403 | 409 | 422, code: string, message: string, public detail: Record<string, unknown>, field?: string) {
    super(status, code, message, field)
  }
}

export type Unpacked = { manifest: Manifest; files: Map<string, Uint8Array>; infos: Record<string, FileInfo>; hash: string }

export function unpack(bytes: Uint8Array): Unpacked {
  const hash = sha256(bytes)
  let files: Map<string, Uint8Array>
  try {
    files = readZip(bytes)
  } catch (e) {
    if (e instanceof ZipError) throw new ApiError(422, 'invalid_package', e.message, 'file')
    throw e
  }
  const raw = files.get(MANIFEST_FILE)
  if (!raw) throw new ApiError(422, 'invalid_package', `The package has no ${MANIFEST_FILE} at its root.`, 'file')
  let json: unknown
  try {
    json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw))
  } catch {
    throw new ApiError(422, 'invalid_package', `${MANIFEST_FILE} is not valid JSON.`, 'file')
  }
  const r = validateManifest(json, { files: files.keys(), reserved: true })
  if (!r.ok) {
    const first = r.problems[0]!
    throw new ApiError(422, 'invalid_manifest', `${MANIFEST_FILE}: ${r.problems.map((p) => p.message).join(' ')}`.slice(0, 2000), first.path ? `manifest.${first.path}` : 'manifest')
  }
  const manifest = r.manifest
  if (!satisfies(PANEL_VERSION(), manifest.engine)) throw new ApiError(422, 'incompatible', `${manifest.name} needs Imperium ${manifest.engine}, and this panel is ${PANEL_VERSION()}.`, 'manifest.engine')
  if (manifest.kind === 'theme' && manifest.css) {
    try {
      const css = new TextDecoder('utf-8', { fatal: true }).decode(files.get(manifest.css)!)
      files.set(manifest.css, new TextEncoder().encode(sanitizeCss(css, manifest.css, new Set(files.keys()))))
    } catch (e) {
      if (e instanceof CssError) throw new ApiError(422, 'invalid_css', `${manifest.css}: ${e.message}`, 'manifest.css')
      if (e instanceof TypeError) throw new ApiError(422, 'invalid_css', `${manifest.css} is not UTF-8 text.`, 'manifest.css')
      throw e
    }
  }
  const infos: Record<string, FileInfo> = {}
  for (const [k, v] of files) infos[k] = { size: v.length, sri: sri(v) }
  return { manifest, files, infos, hash }
}

export type InstallResult = { row: PluginRow; previous: PluginRow | null; added: string[] }

export async function install(bytes: Uint8Array, signature: string | null, userId: string): Promise<InstallResult> {
  const u = unpack(bytes)
  const m = u.manifest
  const detail = { id: m.id, version: m.version, sha256: u.hash }
  const sig = await verifyPackage({ id: m.id, version: m.version }, u.hash, signature)
  if (sig.status === 'invalid') throw new Refused(422, 'invalid_signature', `The signature does not check out, so ${m.name} was not installed: ${sig.reason}`, { ...detail, reason: sig.reason, keyId: sig.keyId }, 'signature')
  if (!firstPartyOk(m.id, sig)) throw new Refused(403, 'reserved_id', RESERVED_MESSAGE(m.id), { ...detail, reason: 'reserved_id', source: sig.source }, 'manifest.id')
  const revoked = await revokedFor({ id: m.id, version: m.version, sha256: u.hash, keyId: sig.keyId })
  if (revoked) throw new Refused(409, 'revoked', `Imperium revoked ${m.name} ${m.version}: ${revoked}`, { ...detail, reason: revoked })
  if (sig.status !== 'verified' && (await verifiedOnly())) throw new Refused(403, 'verified_only', 'This panel only allows plugins verified by Imperium, and this package is not signed by the registry.', { ...detail, reason: 'unverified' })
  const previous = await getPlugin(m.id)
  if (previous) {
    if (previous.kind !== m.kind) throw conflict(`${m.id} is already installed as a ${previous.kind}.`)
    if (previous.package_hash === u.hash) throw conflict(`${m.name} ${m.version} is already installed.`)
    if (compareVersions(parseVersion(m.version)!, parseVersion(previous.version)!) < 0) throw conflict(`${m.name} ${previous.version} is installed, which is newer than ${m.version}. Uninstall it first to go back.`)
  }
  await writePackage(m.id, u.hash, u.files, bytes)
  const requested = m.kind === 'plugin' ? m.permissions : []
  const added = previous ? requested.filter((p) => !previous.granted.includes(p)) : []
  const granted = previous ? previous.granted.filter((p) => requested.includes(p as never)) : []
  const keepOn = !!previous?.enabled && added.length === 0
  const reason = previous?.enabled && added.length ? `The update to ${m.version} asks for new permissions: ${added.join(', ')}. Review them and turn it on again.` : previous?.disabled_reason ?? null
  if (previous) {
    await sql`update plugins set version = ${m.version}, manifest = ${m}, files = ${u.infos}, package_hash = ${u.hash}, signature = ${sig.status}, signed_by = ${sig.keyId}, signed_at = ${sig.signedAt}, signature_json = ${sig.sigJson}, verified_at = now(), revoked_reason = null,
      granted = ${granted}, enabled = ${keepOn}, trusted = ${m.kind === 'plugin' ? previous.trusted : false}, disabled_reason = ${keepOn ? null : reason}, updated_at = now(),
      default_theme = ${m.kind === 'theme' ? previous.default_theme : false}
      where id = ${m.id}`
  } else {
    await sql`insert into plugins (id, version, kind, manifest, files, package_hash, signature, signed_by, signed_at, signature_json, verified_at, installed_by) values (${m.id}, ${m.version}, ${m.kind}, ${m}, ${u.infos}, ${u.hash}, ${sig.status}, ${sig.keyId}, ${sig.signedAt}, ${sig.sigJson}, now(), ${userId})`
  }
  await pruneVersions(m.id, u.hash)
  return { row: (await getPlugin(m.id))!, previous, added }
}
