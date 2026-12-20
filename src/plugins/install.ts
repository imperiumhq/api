import { sql } from '../lib/db'
import { ApiError, bad, conflict } from '../lib/http'
import { CssError, sanitizeCss } from './css'
import { getPlugin, type PluginRow } from './registry'
import { compareVersions, MANIFEST_FILE, parseVersion, satisfies, validateManifest, type Manifest } from './sdk/manifest'
import { readZip, ZipError } from './sdk/zip'
import { pruneVersions, sha256, sri, writePackage, type FileInfo } from './store'

export const PANEL_VERSION = () => process.env.IMPERIUM_VERSION || '1.0.0'

export const signingKeys = () =>
  (process.env.PLUGIN_SIGNING_KEYS ?? '')
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean)

const fingerprint = (spki: string) => new Bun.CryptoHasher('sha256').update(Buffer.from(spki, 'base64')).digest('hex').slice(0, 16)

export async function checkSignature(hashHex: string, signature: string | null): Promise<{ status: 'verified' | 'unverified'; by: string | null }> {
  if (!signature) return { status: 'unverified', by: null }
  if (!/^[A-Za-z0-9+/=_-]{40,200}$/.test(signature.trim())) throw bad('The signature must be the base64 text from the .imp.sig file.', 'signature')
  const sig = Buffer.from(signature.trim(), 'base64')
  const digest = Buffer.from(hashHex, 'hex')
  const keys = signingKeys()
  if (!keys.length) return { status: 'unverified', by: null }
  for (const k of keys) {
    const key = await crypto.subtle.importKey('spki', Buffer.from(k, 'base64'), { name: 'Ed25519' }, false, ['verify']).catch(() => null)
    if (key && (await crypto.subtle.verify({ name: 'Ed25519' }, key, sig, digest).catch(() => false))) return { status: 'verified', by: fingerprint(k) }
  }
  throw bad('The signature does not match this package or any trusted publisher key. Download the package again, or install it without the signature.', 'signature')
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
  const r = validateManifest(json, { files: files.keys() })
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
  const sig = await checkSignature(u.hash, signature)
  const m = u.manifest
  const previous = await getPlugin(m.id)
  if (previous) {
    if (previous.kind !== m.kind) throw conflict(`${m.id} is already installed as a ${previous.kind}.`)
    if (previous.package_hash === u.hash) throw conflict(`${m.name} ${m.version} is already installed.`)
    if (compareVersions(parseVersion(m.version)!, parseVersion(previous.version)!) < 0) throw conflict(`${m.name} ${previous.version} is installed, which is newer than ${m.version}. Uninstall it first to go back.`)
  }
  await writePackage(m.id, u.hash, u.files)
  const requested = m.kind === 'plugin' ? m.permissions : []
  const added = previous ? requested.filter((p) => !previous.granted.includes(p)) : []
  const granted = previous ? previous.granted.filter((p) => requested.includes(p as never)) : []
  const keepOn = !!previous?.enabled && added.length === 0
  const reason = previous?.enabled && added.length ? `The update to ${m.version} asks for new permissions: ${added.join(', ')}. Review them and turn it on again.` : previous?.disabled_reason ?? null
  if (previous) {
    await sql`update plugins set version = ${m.version}, manifest = ${m}, files = ${u.infos}, package_hash = ${u.hash}, signature = ${sig.status}, signed_by = ${sig.by},
      granted = ${granted}, enabled = ${keepOn}, trusted = ${m.kind === 'plugin' ? previous.trusted : false}, disabled_reason = ${keepOn ? null : reason}, updated_at = now(),
      default_theme = ${m.kind === 'theme' ? previous.default_theme : false}
      where id = ${m.id}`
  } else {
    await sql`insert into plugins (id, version, kind, manifest, files, package_hash, signature, signed_by, installed_by) values (${m.id}, ${m.version}, ${m.kind}, ${m}, ${u.infos}, ${u.hash}, ${sig.status}, ${sig.by}, ${userId})`
  }
  await pruneVersions(m.id, u.hash)
  return { row: (await getPlugin(m.id))!, previous, added }
}
