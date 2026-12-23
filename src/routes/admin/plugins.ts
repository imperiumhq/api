import { Hono, type Context } from 'hono'
import { me } from '../../lib/auth'
import { sql } from '../../lib/db'
import { ApiError, bad, body, bool, forbidden, notFound, str } from '../../lib/http'
import { dropRole } from '../../plugins/db'
import { install, Refused } from '../../plugins/install'
import { checkRevocations, guard, revocationStatus, setVerifiedOnly, turnOff, verificationView, verifiedOnly, verifiedOnlyForced } from '../../plugins/verify'
import { hostViews } from '../../plugins/hosts'
import { adminSettings, adminView, applySettings, getPlugin } from '../../plugins/registry'
import { LIMITS } from '../../plugins/sdk/zip'
import { removePackage } from '../../plugins/store'
import { network, restart, runtimeState, stop } from '../../plugins/supervisor'
import { audit } from './common'
import { confirmed, confirmOptions } from './confirm'

export const plugins = new Hono()

function fullAdmin(c: Context) {
  const u = me(c)
  if (!u.admin) throw forbidden('Only full admins can manage plugins.')
  return u
}

async function pluginOf(c: Context) {
  const id = c.req.param('id') ?? ''
  const row = /^[a-z0-9.-]{1,48}$/.test(id) ? await getPlugin(id) : null
  if (!row) throw notFound('Plugin')
  return row
}

const view = async (id: string) => {
  const row = (await getPlugin(id))!
  return adminView(row, runtimeState(id))
}

async function download(raw: string, max = LIMITS.packageBytes, missingOk = false): Promise<Uint8Array | null> {
  let url = raw
  for (let hop = 0; hop < 4; hop++) {
    const { url: u, ips } = await network.check(url)
    if (u.protocol !== 'https:') throw bad('Install links must use https.', 'url')
    let res: Response
    try {
      res = await network.fetch(u.toString(), { redirect: 'manual', headers: { accept: 'application/zip, application/octet-stream' }, signal: AbortSignal.timeout(30_000) }, ips)
    } catch {
      throw new ApiError(502, 'download_failed', `Could not download ${u.hostname}.`)
    }
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      url = new URL(res.headers.get('location')!, u).toString()
      continue
    }
    if (missingOk && res.status === 404) return null
    if (!res.ok) throw new ApiError(502, 'download_failed', `${u.hostname} answered ${res.status}.`)
    if (Number(res.headers.get('content-length') ?? 0) > max) throw bad('That download is too big.', 'url')
    const buf = new Uint8Array(await res.arrayBuffer())
    if (buf.length > max) throw bad('That download is too big.', 'url')
    return buf
  }
  throw new ApiError(502, 'download_failed', 'That link redirects too many times.')
}

const registryBase = () => (process.env.PLUGIN_REGISTRY_URL || 'https://github.com/imperiumhq/registry/releases/download').replace(/\/+$/, '')

const sigText = (v: unknown) => (typeof v === 'string' ? v.trim() : v && typeof v === 'object' ? JSON.stringify(v) : '')

async function withSignature(url: string, given: string) {
  const bytes = (await download(url))!
  if (given) return { bytes, signature: given }
  const sig = await download(`${url}.sig`, 16 * 1024, true)
  return { bytes, signature: sig ? new TextDecoder().decode(sig) : null }
}

async function packageFrom(c: Context): Promise<{ bytes: Uint8Array; signature: string | null; source: string }> {
  const type = c.req.header('content-type') ?? ''
  if (Number(c.req.header('content-length') ?? 0) > LIMITS.packageBytes + 64 * 1024) throw bad('That package is over the 20 MB limit.', 'file')
  if (type.startsWith('multipart/form-data')) {
    const form = await c.req.parseBody()
    const file = form.file
    if (!(file instanceof File)) throw bad('Attach the .imp file as file.', 'file')
    if (file.size > LIMITS.packageBytes) throw bad('That package is over the 20 MB limit.', 'file')
    const raw = form.signature instanceof File ? (form.signature.size > 16 * 1024 ? '' : await form.signature.text()) : sigText(form.signature)
    return { bytes: new Uint8Array(await file.arrayBuffer()), signature: raw || null, source: file.name ? `upload ${file.name.slice(0, 100)}` : 'upload' }
  }
  const b = await body(c)
  const given = sigText(b.signature).slice(0, 16 * 1024)
  if (b.registry !== undefined) {
    const id = str(b.registry, 'registry', { max: 48 })
    const version = str(b.version, 'version', { max: 64 })
    if (!/^[a-z0-9.-]+$/.test(id) || !/^[0-9A-Za-z.+-]+$/.test(version)) throw bad('That is not a plugin id and version.', 'registry')
    const url = `${registryBase()}/${id}-${version}/${id}-${version}.imp`
    const r = await withSignature(url, given)
    return { ...r, source: `registry ${id} ${version}` }
  }
  const url = str(b.url, 'url', { max: 2000 })
  const r = await withSignature(url, given)
  return { ...r, source: url }
}

const summary = (r: { version: string; granted: string[]; enabled: boolean; trusted: boolean; package_hash: string; signature: string }) => ({ version: r.version, permissions: r.granted, enabled: r.enabled, trusted: r.trusted, packageHash: r.package_hash, signature: r.signature })

plugins.post('/admin/plugins', async (c) => {
  const u = fullAdmin(c)
  const pkg = await packageFrom(c)
  let r
  try {
    r = await install(pkg.bytes, pkg.signature, u.id)
  } catch (e) {
    if (e instanceof Refused) await audit(c, 'plugins.install_refused', String(e.detail.id ?? ''), null, { ...e.detail, code: e.code, source: pkg.source })
    throw e
  }
  const m = r.row.manifest
  const requested = m.kind === 'plugin' ? m.permissions : []
  await audit(c, r.previous ? 'plugins.update' : 'plugins.install', r.row.id, r.previous ? summary(r.previous) : null, { ...summary(r.row), source: pkg.source, requested, network: m.kind === 'plugin' ? m.network : [], images: m.kind === 'plugin' ? (m.images ?? []) : [] })
  if (r.previous?.enabled && r.row.enabled) await restart(r.row.id).catch(() => {})
  else if (r.previous?.enabled) await stop(r.row.id)
  return c.json({ plugin: await view(r.row.id), update: !!r.previous, addedPermissions: r.added, asks: r.asks, review: { permissions: requested, network: m.kind === 'plugin' ? m.network : [], images: m.kind === 'plugin' ? (m.images ?? []) : [], signature: r.row.signature, unverified: r.row.signature !== 'verified', verification: verificationView(r.row) } }, r.previous ? 200 : 201)
})

plugins.post('/admin/plugins/:id/enable', async (c) => {
  const u = fullAdmin(c)
  const row = await pluginOf(c)
  const requested = row.manifest.kind === 'plugin' ? row.manifest.permissions : []
  const b = await body(c)
  if (b.permissions !== undefined) {
    if (!Array.isArray(b.permissions) || b.permissions.some((p) => typeof p !== 'string')) throw bad('permissions must be a list.', 'permissions')
    const given = new Set(b.permissions as string[])
    if (given.size !== requested.length || requested.some((p) => !given.has(p))) throw bad(`Approve exactly what the plugin asks for: ${requested.join(', ') || 'nothing'}.`, 'permissions')
  }
  if (row.revoked_reason) throw new ApiError(409, 'revoked', `Imperium revoked this version: ${row.revoked_reason} Install a newer version.`)
  if (row.signature === 'invalid') throw new ApiError(409, 'invalid_signature', 'The signature of this package is invalid. Install it again from a trusted source.')
  if (row.signature !== 'verified' && (await verifiedOnly())) {
    await audit(c, 'plugins.enable_refused', row.id, null, { reason: 'unverified', version: row.version })
    throw new ApiError(403, 'verified_only', 'This panel only allows plugins verified by Imperium, and this one is not.')
  }
  await guard(row)
  const newly = requested.filter((p) => !row.granted.includes(p))
  await sql.begin(async (tx) => {
    await tx`update plugins set enabled = true, granted = ${requested}, enabled_by = ${u.id}, enabled_at = now(), disabled_reason = null, updated_at = now() where id = ${row.id}`
    await audit(c, 'plugins.enable', row.id, { enabled: row.enabled }, { enabled: true, version: row.version }, tx)
    if (newly.length) await audit(c, 'plugins.grant', row.id, { permissions: row.granted }, { permissions: requested, added: newly }, tx)
  })
  try {
    await restart(row.id)
  } catch (e) {
    await sql`update plugins set enabled = false, disabled_reason = ${e instanceof Error ? e.message : String(e)} where id = ${row.id}`
    throw e instanceof ApiError ? e : new ApiError(502, 'plugin_failed', `The plugin did not start: ${e instanceof Error ? e.message : e}`)
  }
  return c.json(await view(row.id))
})

plugins.post('/admin/plugins/:id/disable', async (c) => {
  fullAdmin(c)
  const row = await pluginOf(c)
  await sql`update plugins set enabled = false, default_theme = false, disabled_reason = null, updated_at = now() where id = ${row.id}`
  await audit(c, 'plugins.disable', row.id, { enabled: row.enabled }, { enabled: false })
  await stop(row.id)
  return c.json(await view(row.id))
})

plugins.post('/admin/plugins/confirm', async (c) => c.json(await confirmOptions(c, 'plugins')))

plugins.put('/admin/plugins/:id/trust', async (c) => {
  fullAdmin(c)
  const row = await pluginOf(c)
  if (row.kind !== 'plugin') throw bad('Themes never run code, so there is nothing to trust.', 'trusted')
  const b = await body(c)
  const trusted = bool(b.trusted, 'trusted')
  if (trusted) await confirmed(c, b, 'plugins')
  await sql`update plugins set trusted = ${trusted}, updated_at = now() where id = ${row.id}`
  await audit(c, 'plugins.trust', row.id, { trusted: row.trusted }, { trusted })
  if (row.enabled && trusted !== row.trusted) await restart(row.id).catch(() => {})
  return c.json(await view(row.id))
})

plugins.put('/admin/plugins/:id/settings', async (c) => {
  fullAdmin(c)
  const row = await pluginOf(c)
  const b = await body(c)
  const input = b.settings !== undefined && b.settings && typeof b.settings === 'object' && !Array.isArray(b.settings) ? (b.settings as Record<string, unknown>) : b
  const next = await applySettings(row, input)
  const had = new Set(hostViews(row).map((h) => h.host))
  for (const h of hostViews({ ...row, settings: next.settings })) {
    if (had.has(h.host)) continue
    try {
      await network.check(`https://${h.host}/`)
    } catch {
      throw bad(`${h.host} is not a public address the panel can reach.`, h.key)
    }
  }
  await sql`update plugins set settings = ${next.settings}, secrets_enc = ${next.secrets}, updated_at = now() where id = ${row.id}`
  const after = (await getPlugin(row.id))!
  await audit(c, 'plugins.settings', row.id, adminSettings(row), adminSettings(after))
  return c.json(await view(row.id))
})

plugins.put('/admin/plugins/:id/default', async (c) => {
  fullAdmin(c)
  const row = await pluginOf(c)
  if (row.kind !== 'theme') throw bad('Only themes can be the default theme.', 'default')
  const b = await body(c)
  const on = bool(b.default, 'default')
  if (on && !row.enabled) throw bad('Turn the theme on first.', 'default')
  const [prev] = await sql`select id from plugins where default_theme`
  await sql.begin(async (tx) => {
    await tx`update plugins set default_theme = false where default_theme`
    if (on) await tx`update plugins set default_theme = true where id = ${row.id}`
    await audit(c, 'plugins.default_theme', row.id, { theme: prev?.id ?? null }, { theme: on ? row.id : null }, tx)
  })
  return c.json(await view(row.id))
})

plugins.delete('/admin/plugins/:id', async (c) => {
  fullAdmin(c)
  const row = await pluginOf(c)
  await stop(row.id)
  if (row.kind === 'plugin') await dropRole(row.id)
  await sql.begin(async (tx) => {
    await tx`delete from plugins where id = ${row.id}`
    await audit(c, 'plugins.uninstall', row.id, summary(row), null, tx)
  })
  await removePackage(row.id)
  return c.json({ ok: true })
})


plugins.put('/admin/plugins/policy', async (c) => {
  const u = fullAdmin(c)
  const b = await body(c)
  const on = bool(b.verifiedOnly, 'verifiedOnly')
  if (!on && verifiedOnlyForced()) throw bad('This panel is set to only allow verified plugins by its host (PLUGINS_VERIFIED_ONLY).', 'verifiedOnly')
  const before = await verifiedOnly()
  await setVerifiedOnly(on, u.id)
  await audit(c, 'plugins.policy', 'verifiedOnly', { verifiedOnly: before }, { verifiedOnly: on })
  const off: string[] = []
  if (on) {
    for (const r of await sql`select id, manifest->>'name' as name from plugins where enabled and signature <> 'verified'`) {
      await turnOff(r.id, { reason: 'This panel now only allows plugins verified by Imperium.', action: 'plugins.unverified_blocked', title: `${r.name ?? r.id} is not verified` })
      off.push(r.id)
    }
  }
  return c.json({ verifiedOnly: await verifiedOnly(), forced: verifiedOnlyForced(), turnedOff: off })
})

plugins.post('/admin/plugins/revocations/check', async (c) => {
  fullAdmin(c)
  const r = await checkRevocations({ force: true })
  await audit(c, 'plugins.revocations_checked', 'revoked.json', null, { checked: r.checked, revoked: r.revoked, error: 'error' in r ? r.error : null })
  return c.json({ ...r, status: await revocationStatus() })
})
