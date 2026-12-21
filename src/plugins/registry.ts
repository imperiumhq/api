import { open, seal } from '../lib/crypto'
import { sql, type Sql } from '../lib/db'
import { bad } from '../lib/http'
import { checkSetting, settingScope, type Manifest, type PluginManifest, type SettingDef } from './sdk/manifest'
import { hostViews } from './hosts'
import type { FileInfo } from './store'
import { versionKey } from './store'
import { verificationView } from './verify'

export type PluginRow = {
  id: string
  version: string
  kind: 'plugin' | 'theme'
  manifest: Manifest
  files: Record<string, FileInfo>
  enabled: boolean
  trusted: boolean
  granted: string[]
  settings: Record<string, unknown>
  secrets_enc: Record<string, string>
  package_hash: string
  signature: 'verified' | 'unverified' | 'invalid'
  signed_by: string | null
  signed_at: Date | null
  verified_at: Date | null
  signature_json: string | null
  revoked_reason: string | null
  default_theme: boolean
  disabled_reason: string | null
  installed_by: string | null
  enabled_by: string | null
  installed_at: Date
  updated_at: Date
  enabled_at: Date | null
}

export async function getPlugin(id: string, db: Sql = sql): Promise<PluginRow | null> {
  const [r] = await db`select id, version, kind, manifest, files, enabled, trusted, granted, settings, secrets_enc, package_hash, signature, signed_by, signed_at, verified_at, signature_json, revoked_reason, default_theme, disabled_reason, installed_by::text, enabled_by::text, installed_at, updated_at, enabled_at from plugins where id = ${id}`
  return (r as PluginRow) ?? null
}

export async function allPlugins(db: Sql = sql): Promise<PluginRow[]> {
  return (await db`select id, version, kind, manifest, files, enabled, trusted, granted, settings, secrets_enc, package_hash, signature, signed_by, signed_at, verified_at, signature_json, revoked_reason, default_theme, disabled_reason, installed_by::text, enabled_by::text, installed_at, updated_at, enabled_at from plugins order by kind, id`) as PluginRow[]
}

export const settingDefs = (m: Manifest): SettingDef[] => (m.kind === 'plugin' ? m.settings.filter((d) => settingScope(d) === 'panel') : [])

export const serverSettingDefs = (m: Manifest): SettingDef[] => (m.kind === 'plugin' ? m.settings.filter((d) => settingScope(d) === 'server') : [])

export function publicSettings(row: PluginRow) {
  const out: Record<string, unknown> = {}
  for (const d of settingDefs(row.manifest)) {
    if (d.type === 'secret') continue
    out[d.key] = d.key in row.settings ? row.settings[d.key] : 'default' in d ? (d.default ?? null) : null
  }
  return out
}

export function adminSettings(row: PluginRow) {
  const out: Record<string, unknown> = publicSettings(row)
  for (const d of settingDefs(row.manifest)) if (d.type === 'secret') out[d.key] = { set: !!row.secrets_enc[d.key] }
  return out
}

export async function revealSettings(row: PluginRow) {
  const out: Record<string, unknown> = publicSettings(row)
  for (const d of settingDefs(row.manifest)) {
    if (d.type !== 'secret') continue
    const v = row.secrets_enc[d.key]
    out[d.key] = v ? await open(new Uint8Array(Buffer.from(v, 'base64'))) : null
  }
  return out
}

export async function applySettings(row: PluginRow, input: Record<string, unknown>) {
  const defs = new Map(settingDefs(row.manifest).map((d) => [d.key, d]))
  const settings = { ...row.settings }
  const secrets = { ...row.secrets_enc }
  for (const [k, v] of Object.entries(input)) {
    const d = defs.get(k)
    if (!d) throw bad(`${k} is not a setting of this plugin.`, k)
    if (d.type === 'secret') {
      if (v && typeof v === 'object' && !Array.isArray(v) && (v as { set?: unknown }).set === true) continue
      if (v === null || v === '') {
        delete secrets[k]
        continue
      }
    }
    const r = checkSetting(d, v)
    if (!r.ok) throw bad(r.message, k)
    if (d.type === 'secret') secrets[k] = Buffer.from(await seal(String(r.value))).toString('base64')
    else if (r.value === null) delete settings[k]
    else settings[k] = r.value
  }
  for (const k of Object.keys(settings)) if (!defs.has(k) || defs.get(k)!.type === 'secret') delete settings[k]
  for (const k of Object.keys(secrets)) if (defs.get(k)?.type !== 'secret') delete secrets[k]
  return { settings, secrets }
}

export const assetUrl = (row: Pick<PluginRow, 'id' | 'package_hash'>, path: string) => `/api/plugins/${row.id}/asset/${path.split('/').map(encodeURIComponent).join('/')}?v=${versionKey(row.package_hash)}`

const asset = (row: PluginRow, path: string | undefined) => (path && row.files[path] ? { url: assetUrl(row, path), integrity: row.files[path]!.sri } : null)

function manifestHosts(p: PluginManifest) {
  let home: string[] = []
  try {
    if (p.homepage) home = [new URL(p.homepage).hostname.toLowerCase()]
  } catch {}
  return [...new Set([...p.network, ...(p.images ?? []), ...home])]
}

export function clientView(row: PluginRow) {
  const m = row.manifest
  const base = { id: row.id, name: m.name, version: row.version, kind: row.kind, description: m.description ?? '', author: m.author ?? null, icon: asset(row, m.icon), signature: row.signature, verification: verificationView(row) }
  if (m.kind === 'theme') {
    return {
      ...base,
      defaultTheme: row.default_theme,
      theme: { tweaks: m.tweaks, tokens: m.tokens, css: asset(row, m.css), logo: asset(row, m.logo), fonts: m.fonts.map((f) => ({ family: f.family, weight: f.weight ?? null, style: f.style ?? null, ...asset(row, f.file)! })) },
    }
  }
  const p = m as PluginManifest
  return { ...base, trusted: row.trusted, permissions: row.granted, client: asset(row, p.client), settings: publicSettings(row), hosts: manifestHosts(p), games: p.games ?? null, match: p.match ?? null }
}

export function adminView(row: PluginRow, runtime: { state: string; isolation: string | null; logs: string[] }) {
  const m = row.manifest
  return {
    ...clientView(row),
    manifest: m,
    enabled: row.enabled,
    trusted: row.trusted,
    requested: m.kind === 'plugin' ? m.permissions : [],
    permissions: row.granted,
    network: m.kind === 'plugin' ? m.network : [],
    images: m.kind === 'plugin' ? (m.images ?? []) : [],
    extraHosts: hostViews(row),
    settingsSchema: settingDefs(m),
    serverSettingsSchema: serverSettingDefs(m),
    settings: adminSettings(row),
    packageHash: row.package_hash,
    signature: row.signature,
    signedBy: row.signed_by,
    disabledReason: row.disabled_reason,
    installedAt: row.installed_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    enabledAt: row.enabled_at ? row.enabled_at.toISOString() : null,
    runtime,
  }
}
