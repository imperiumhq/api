import { Hono, type Context } from 'hono'
import { readOnly } from '../demo/guard'
import { isDemo } from '../demo/mode'
import { me } from '../lib/auth'
import { sql } from '../lib/db'
import { ApiError, body, forbidden, notFound } from '../lib/http'
import { actsAsAdmin } from '../lib/scopes'
import { access } from '../lib/servers'
import { clientIp, limit } from '../lib/ratelimit'
import { isPanelMethod, panelCall, permissionFor } from '../plugins/panel'
import { adminView, allPlugins, clientView, getPlugin, publicSettings, type PluginRow } from '../plugins/registry'
import type { PluginManifest } from '../plugins/sdk/manifest'
import { inScope, scopedServer, serverFacts, type ServerFacts } from '../plugins/scope'
import { applyServerSettings, serverSettings } from '../plugins/server-data'
import { fetchImage, imageUrl, needImages, signatureOk, signImage } from '../plugins/images'
import { assetPath } from '../plugins/store'
import { revocationStatus, verifiedOnly, verifiedOnlyForced } from '../plugins/verify'
import { forward, kvDelete, kvGet, kvList, kvSet, runtimeState } from '../plugins/supervisor'

export const plugins = new Hono()

plugins.get('/plugins', async (c) => {
  me(c)
  const rows = await allPlugins()
  const theme = rows.find((r) => r.kind === 'theme' && r.enabled && r.default_theme)
  const full = actsAsAdmin(c.get('auth')!)
  const items = full ? rows.map((r) => adminView(r, runtimeState(r.id))) : rows.filter((r) => r.enabled).map(clientView)
  const policy = full ? { verifiedOnly: await verifiedOnly(), forced: verifiedOnlyForced(), revocations: await revocationStatus() } : undefined
  return c.json({ items, theme: theme ? clientView(theme) : null, ...(policy ? { policy } : {}) })
})

const TYPES: Record<string, string> = {
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  webp: 'image/webp',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  avif: 'image/avif',
  woff2: 'font/woff2',
  woff: 'font/woff',
  ttf: 'font/ttf',
  otf: 'font/otf',
  txt: 'text/plain; charset=utf-8',
  md: 'text/plain; charset=utf-8',
}

const ASSET_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox"

async function enabledPlugin(id: string, adminSeesAll = false) {
  const row = /^[a-z0-9.-]{1,48}$/.test(id) ? await getPlugin(id) : null
  if (!row || (!row.enabled && !adminSeesAll)) throw notFound('Plugin')
  return row
}

plugins.get('/plugins/:id/asset/*', async (c) => {
  const auth = c.get('auth')
  const row = await enabledPlugin(c.req.param('id'), !!auth && actsAsAdmin(auth) && !auth.user.suspended)
  const prefix = `/api/plugins/${row.id}/asset/`
  const rawPath = c.req.path.startsWith(prefix) ? c.req.path.slice(prefix.length) : ''
  let rel: string
  try {
    rel = rawPath.split('/').map(decodeURIComponent).join('/')
  } catch {
    throw notFound('File')
  }
  const info = row.files[rel]
  const server = row.kind === 'plugin' ? (row.manifest as PluginManifest).server : undefined
  if (!info || (server && rel === server)) throw notFound('File')
  const ext = rel.slice(rel.lastIndexOf('.') + 1).toLowerCase()
  const type = TYPES[ext]
  const etag = `"${info.sri}"`
  const headers: Record<string, string> = {
    'content-type': type ?? 'application/octet-stream',
    'cache-control': !row.enabled ? 'private, no-store' : c.req.query('v') ? 'public, max-age=31536000, immutable' : 'public, max-age=300',
    etag,
    'x-content-type-options': 'nosniff',
    'content-security-policy': ASSET_CSP,
    'cross-origin-resource-policy': 'cross-origin',
    'access-control-allow-origin': '*',
    'x-integrity': info.sri,
    ...(type ? {} : { 'content-disposition': 'attachment' }),
  }
  if (c.req.header('if-none-match') === etag) return c.body(null, 304, headers)
  const data = await Bun.file(assetPath(row.id, row.package_hash, rel)).bytes()
  return c.body(data, 200, headers)
})

const IMAGE_CSP = "default-src 'none'; sandbox"

plugins.get('/plugins/:id/img', async (c) => {
  const auth = c.get('auth')
  const row = needImages(await enabledPlugin(c.req.param('id')))
  const u = imageUrl(row, c.req.query('url'))
  const signed = signatureOk(row.id, u.toString(), c.req.query('exp'), c.req.query('sig'))
  const who = signed ? (auth && !auth.user.suspended ? auth.user.id : `ip:${clientIp(c) ?? 'unknown'}`) : me(c).id
  limit(`plugin-img:${who}`, 600, 60_000)
  const img = await fetchImage(row, u)
  return c.body(new Uint8Array(img.data), 200, {
    'content-type': img.type,
    'content-length': String(img.data.length),
    'cache-control': 'private, max-age=3600',
    'content-security-policy': IMAGE_CSP,
    'content-disposition': 'inline',
    'x-content-type-options': 'nosniff',
    'cross-origin-resource-policy': 'cross-origin',
  })
})

const CLIENT_HOLD = 8000

const CLIENT_STORAGE = ['storage.get', 'storage.set', 'storage.delete', 'storage.list'] as const

async function serverAccess(userId: string, admin: boolean, f: ServerFacts) {
  const [r] = await sql`select s.owner_id::text, s.status, exists (select 1 from server_members m where m.server_id = s.id and m.user_id = ${userId}) as member from servers s where s.id = ${f.pk}`
  const owner = r?.owner_id === userId
  if (!r || (!owner && !admin && !r.member)) throw notFound('Server')
  if (r.status === 'suspended' && !admin) throw new ApiError(403, 'suspended', 'This server is suspended.')
  return { facts: f, manage: owner || admin }
}

async function clientRpc(c: Context, row: PluginRow, method: unknown, params: Record<string, unknown>) {
  const u = me(c)
  const auth = c.get('auth')!
  const full = actsAsAdmin(auth)
  const deny = (perm: string) => new ApiError(403, 'plugin_permission', `This plugin does not have the ${perm} permission.`)
  if (method === 'settings.get') return publicSettings(row)
  if (method === 'images.sign') {
    const list = Array.isArray(params.urls) ? params.urls : null
    if (!list || !list.length || list.length > 100) throw new ApiError(422, 'invalid', 'urls must list 1 to 100 image addresses.', 'urls')
    needImages(row)
    return {
      urls: list.map((u) => {
        try {
          return signImage(row, u)
        } catch {
          return null
        }
      }),
    }
  }
  if (method === 'server.scope') {
    const f = typeof params.server === 'string' ? await serverFacts(params.server) : null
    if (!f) throw notFound('Server')
    await serverAccess(u.id, full, f)
    return { server: f.id, game: f.game, inScope: inScope(row.manifest, f) }
  }
  if (method === 'server.settings.get' || method === 'server.settings.set') {
    const s = await serverAccess(u.id, full, await scopedServer(row.manifest, params.server))
    if (method === 'server.settings.get') return serverSettings(row, s.facts.pk, 'client')
    if (!full && auth.via === 'api' && !auth.scopes?.includes('*')) throw forbidden('This API key cannot do that.')
    if (!s.manage) throw forbidden('Only the server owner or an admin can change plugin settings for this server.')
    if (isDemo()) throw readOnly()
    await applyServerSettings(row, s.facts.pk, params.values, u.id)
    return serverSettings(row, s.facts.pk, 'client')
  }
  if (CLIENT_STORAGE.includes(method as never)) {
    if (!row.granted.includes('storage')) throw deny('storage')
    if (method === 'storage.get') return kvGet(row.id, u.id, params.key)
    if (method === 'storage.set') return kvSet(row.id, u.id, params.key, params.value)
    if (method === 'storage.delete') return kvDelete(row.id, u.id, params.key)
    return kvList(row.id, u.id, params.prefix)
  }
  if (!isPanelMethod(method)) throw new ApiError(422, 'invalid', `${String(method)} is not a plugin method.`, 'method')
  const perm = permissionFor(method)
  if (!row.granted.includes(perm)) throw deny(perm)
  return panelCall(row, method, params, auth, { holdMs: CLIENT_HOLD })
}

plugins.get('/servers/:id/plugins', async (c) => {
  const a = await access(c, 'console.read')
  const f = (await serverFacts(a.server.short_id))!
  const rows = (await allPlugins()).filter((r) => r.enabled && r.kind === 'plugin' && inScope(r.manifest, f))
  return c.json({ server: f.id, game: f.game, plugins: rows.map((r) => r.id) })
})

plugins.post('/plugins/:id/rpc', async (c) => {
  const u = me(c)
  const row = await enabledPlugin(c.req.param('id'))
  if (row.kind !== 'plugin') throw notFound('Plugin')
  limit(`plugin-rpc:${row.id}:${u.id}`, 600, 60_000)
  const b = await body(c)
  const params = b.params === undefined ? {} : b.params
  if (!params || typeof params !== 'object' || Array.isArray(params)) throw new ApiError(422, 'invalid', 'params must be an object.', 'params')
  const result = await clientRpc(c, row, b.method, params as Record<string, unknown>)
  return c.json({ result: result ?? null })
})

const PASS_HEADERS = /^(accept|accept-language|content-type|user-agent|if-none-match|if-modified-since|x-(?!forwarded|real-ip)[a-z0-9-]+)$/i
const DROP_RESPONSE = /^(set-cookie|content-security-policy|x-content-type-options|x-frame-options|content-length|transfer-encoding|connection|access-control-.*|strict-transport-security)$/i
const ROUTE_CSP = "default-src 'none'; frame-ancestors 'none'; sandbox"

plugins.on(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], '/plugins/:id/*', async (c) => {
  me(c)
  const auth = c.get('auth')!
  const row = await enabledPlugin(c.req.param('id'))
  if (row.kind !== 'plugin' || !row.granted.includes('routes')) throw notFound('Plugin route')
  const prefix = `/api/plugins/${row.id}`
  const path = c.req.path.startsWith(prefix) ? c.req.path.slice(prefix.length) || '/' : '/'
  limit(`plugin-route:${row.id}:${auth.user.id}`, 1200, 60_000)
  const len = Number(c.req.header('content-length') ?? 0)
  if (len > 1024 * 1024) throw new ApiError(422, 'too_large', 'Requests to plugins must be under 1 MB.')
  const buf = c.req.method === 'GET' ? new Uint8Array() : new Uint8Array(await c.req.arrayBuffer())
  if (buf.length > 1024 * 1024) throw new ApiError(422, 'too_large', 'Requests to plugins must be under 1 MB.')
  const headers: Record<string, string> = {}
  c.req.raw.headers.forEach((v, k) => {
    if (PASS_HEADERS.test(k)) headers[k] = v
  })
  const res = await forward(row.id, auth, { method: c.req.method, path, query: c.req.query(), headers, body: buf.length ? Buffer.from(buf).toString('base64') : null })
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(res.headers ?? {})) if (!DROP_RESPONSE.test(k) && typeof v === 'string') out[k] = v
  out['content-security-policy'] = ROUTE_CSP
  out['x-content-type-options'] = 'nosniff'
  out['cache-control'] ??= 'no-store'
  const status = Number.isInteger(res.status) && res.status >= 200 && res.status <= 599 ? res.status : 502
  if (status === 204 || status === 304 || !res.body) return c.body(null, status as 200, out)
  return c.body(new Uint8Array(Buffer.from(res.body, 'base64')), status as 200, out)
})
