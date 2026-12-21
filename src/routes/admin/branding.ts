import { createHash } from 'node:crypto'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { Branding, BrandingSettings, LoginLook, PublicServer } from '../../../contract/types'
import { admin as requireAdmin } from '../../lib/auth'
import { sql } from '../../lib/db'
import { ApiError, bad, body, bool, notFound } from '../../lib/http'
import { sniffImage } from '../../lib/images'
import { enterpriseRequired, hasFeature } from '../../lib/license'
import { clientIp, limit } from '../../lib/ratelimit'
import { livePower, liveUsage } from '../../lib/server-view'
import { setting, updateSettings } from '../../lib/settings'
import { audit } from './common'
import { effectiveCustomize } from './customize'

export const branding = new Hono()

type Stored = { general: { name: string }; branding: { logo: string; favicon: string; accent: string; hideAttribution: boolean } }

async function stored(): Promise<Stored> {
  return { general: await setting('general'), branding: await setting('branding') }
}

export async function checkAttribution(input: unknown) {
  if (input === true && !(await hasFeature('white-label'))) throw enterpriseRequired('white-label')
}

const ACCENT = /^#[0-9a-f]{6}$/i

export const BACKGROUND_MAX_BYTES = 4 * 1024 * 1024
const BACKGROUND_MAX_SIDE = 8192
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp']
const EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }

type StoredLogin = { style: LoginLook['style']; tagline: string; showServers: boolean }

async function background(): Promise<string | null> {
  const [r] = await sql`select hash, mime from branding_assets where kind = 'login-background'`
  return r ? `/api/branding/background/${r.hash}.${EXT[r.mime]}` : null
}

async function login(): Promise<LoginLook> {
  const l = await setting<StoredLogin>('login')
  return { style: l.style, tagline: l.tagline ?? '', background: await background(), showServers: !!l.showServers }
}

async function view(): Promise<BrandingSettings> {
  const s = await stored()
  return { name: s.general.name, logoUrl: s.branding.logo ?? '', accent: s.branding.accent ?? '', hideAttribution: !!s.branding.hideAttribution, hideAttributionLicensed: await hasFeature('white-label'), login: await login() }
}

const PUBLIC_TTL = 30_000
const PUBLIC_MAX = 12
let listing: { at: number; items: PublicServer[] } | null = null

export const forgetPublicServers = () => {
  listing = null
}

async function publicServers(): Promise<PublicServer[]> {
  if (listing && Date.now() - listing.at < PUBLIC_TTL) return listing.items
  const rows = await sql`select id::text as pk, uuid::text, node_id::text, name, game, status from servers where listed_public and parent_id is null order by lower(name), id limit ${PUBLIC_MAX}`
  const usable = rows.filter((r: { status: string | null }) => !r.status)
  const power = await livePower(usable)
  const usage = await liveUsage(usable.map((r: { pk: string }) => r.pk))
  const items = rows.map((r: { pk: string; uuid: string; name: string; game: string; status: string | null }): PublicServer => {
    const p = r.status ? 'offline' : (power.get(r.uuid) ?? 'offline')
    const status = p === 'running' ? 'online' : p === 'starting' ? 'starting' : 'offline'
    const players = status === 'online' ? (usage.get(r.pk)?.players ?? null) : null
    return { name: r.name, game: r.game, status, players }
  })
  listing = { at: Date.now(), items }
  return items
}

branding.get('/branding', async (c) => {
  const s = await stored()
  const out: Branding = {
    name: s.general.name || 'Imperium',
    logoUrl: s.branding.logo || null,
    faviconUrl: s.branding.favicon || null,
    accent: s.branding.accent || null,
    hideAttribution: !!s.branding.hideAttribution && (await hasFeature('white-label')),
    login: await login(),
    customize: await effectiveCustomize(),
  }
  return c.json(out)
})

branding.get('/branding/servers', async (c) => {
  limit(`branding:servers:${clientIp(c) ?? 'unknown'}`, 30, 60_000)
  const l = await setting<StoredLogin>('login')
  if (!l.showServers) throw notFound('That list')
  c.header('cache-control', 'public, max-age=30')
  return c.json({ items: await publicServers() })
})

branding.get('/branding/background/:file', async (c) => {
  limit(`branding:background:${clientIp(c) ?? 'unknown'}`, 120, 60_000)
  const m = /^([a-f0-9]{16})\.(png|jpg|webp)$/.exec(c.req.param('file'))
  const [r] = m ? await sql`select hash, mime, bytes from branding_assets where kind = 'login-background' and hash = ${m[1]}` : []
  if (!r || EXT[r.mime] !== m![2]) throw notFound('That image')
  return c.body(new Uint8Array(r.bytes), 200, {
    'content-type': r.mime,
    'content-disposition': `inline; filename="background.${EXT[r.mime]}"`,
    'content-security-policy': "default-src 'none'; sandbox",
    'x-content-type-options': 'nosniff',
    'cache-control': 'public, max-age=31536000, immutable',
    etag: `"${r.hash}"`,
  })
})

branding.get('/admin/branding', async (c) => c.json(await view()))

branding.put('/admin/branding', async (c) => {
  const user = requireAdmin(c)
  const b = await body(c)
  for (const k of Object.keys(b)) if (!['name', 'logoUrl', 'accent', 'hideAttribution'].includes(k)) throw bad(`${k} is not a branding setting.`, k)
  if (b.accent !== undefined && b.accent !== null && b.accent !== '' && (typeof b.accent !== 'string' || !ACCENT.test(b.accent.trim()))) throw bad('accent must be a colour like #2563ff.', 'accent')
  if (b.hideAttribution !== undefined) await checkAttribution(bool(b.hideAttribution, 'hideAttribution'))
  const input: Record<string, Record<string, unknown>> = {}
  if (b.name !== undefined) input.general = { name: b.name }
  const br: Record<string, unknown> = {}
  if (b.logoUrl !== undefined) br.logo = b.logoUrl
  if (b.accent !== undefined) br.accent = typeof b.accent === 'string' ? b.accent.trim().toLowerCase() : b.accent
  if (b.hideAttribution !== undefined) br.hideAttribution = b.hideAttribution
  if (Object.keys(br).length) input.branding = br
  if (!Object.keys(input).length) throw bad('Send at least one branding setting to change.')
  const fix = (e: unknown) => {
    if (!(e instanceof ApiError) || !e.field) return e
    const f = e.field.replace(/^general\.name$/, 'name').replace(/^branding\.logo$/, 'logoUrl').replace(/^branding\./, '')
    return new ApiError(e.status, e.code, e.message.replace(e.field, f), f)
  }
  await sql
    .begin(async (tx) => {
      const r = await updateSettings(input, user.id, tx)
      await audit(c, 'settings.branding', Object.keys(b).join(', '), r.before, r.after, tx)
    })
    .catch((e) => {
      throw fix(e)
    })
  return c.json(await view())
})

const STYLES: LoginLook['style'][] = ['centered', 'split', 'bleed', 'minimal', 'console', 'showcase']

branding.put('/admin/branding/login', async (c) => {
  const user = requireAdmin(c)
  const b = await body(c)
  for (const k of Object.keys(b)) if (!['style', 'tagline', 'showServers'].includes(k)) throw bad(`${k} is not a sign-in setting.`, k)
  if (b.style !== undefined && !STYLES.includes(b.style as LoginLook['style'])) throw bad(`style must be one of ${STYLES.join(', ')}.`, 'style')
  if (b.tagline !== undefined && b.tagline !== null && typeof b.tagline !== 'string') throw bad('tagline must be text.', 'tagline')
  if (b.showServers !== undefined) bool(b.showServers, 'showServers')
  if (!Object.keys(b).length) throw bad('Send at least one sign-in setting to change.')
  await sql
    .begin(async (tx) => {
      const r = await updateSettings({ login: b }, user.id, tx, true)
      await audit(c, 'settings.login', Object.keys(b).join(', '), r.before, r.after, tx)
    })
    .catch((e) => {
      if (e instanceof ApiError && e.field) throw new ApiError(e.status, e.code, e.message.replace(e.field, e.field.replace(/^login\./, '')), e.field.replace(/^login\./, ''))
      throw e
    })
  forgetPublicServers()
  return c.json(await view())
})

const tooBig = () => new ApiError(422, 'too_large', 'That image is over the 4 MB limit.', 'file')

branding.put(
  '/admin/branding/background',
  bodyLimit({ maxSize: BACKGROUND_MAX_BYTES, onError: (c) => c.json({ error: { code: 'too_large', message: tooBig().message, field: 'file' } }, 413) }),
  async (c) => {
    const user = requireAdmin(c)
    const type = (c.req.header('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
    if (!IMAGE_TYPES.includes(type)) throw bad('Upload a PNG, JPEG or WebP image.', 'file')
    if (Number(c.req.header('content-length') ?? 0) > BACKGROUND_MAX_BYTES) throw tooBig()
    const bytes = new Uint8Array(await c.req.arrayBuffer())
    if (!bytes.length) throw bad('The image is empty.', 'file')
    if (bytes.length > BACKGROUND_MAX_BYTES) throw tooBig()
    const img = sniffImage(bytes)
    if (!img || img.mime !== type) throw bad('That file is not a PNG, JPEG or WebP image.', 'file')
    if (img.width > BACKGROUND_MAX_SIDE || img.height > BACKGROUND_MAX_SIDE) throw bad(`Images can be at most ${BACKGROUND_MAX_SIDE} pixels on a side.`, 'file')
    if (img.width < 64 || img.height < 64) throw bad('That image is too small to use as a background.', 'file')
    const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 16)
    await sql.begin(async (tx) => {
      const [old] = await tx`select hash, mime from branding_assets where kind = 'login-background'`
      await tx`insert into branding_assets (kind, hash, mime, bytes, width, height, updated_by) values ('login-background', ${hash}, ${img.mime}, ${bytes}, ${img.width}, ${img.height}, ${user.id})
        on conflict (kind) do update set hash = excluded.hash, mime = excluded.mime, bytes = excluded.bytes, width = excluded.width, height = excluded.height, updated_at = now(), updated_by = excluded.updated_by`
      await audit(c, 'settings.login-background', 'login-background', old ? { hash: old.hash, mime: old.mime } : null, { hash, mime: img.mime, bytes: bytes.length, width: img.width, height: img.height }, tx)
    })
    return c.json(await view())
  },
)

branding.delete('/admin/branding/background', async (c) => {
  requireAdmin(c)
  await sql.begin(async (tx) => {
    const [old] = await tx`delete from branding_assets where kind = 'login-background' returning hash, mime`
    if (old) await audit(c, 'settings.login-background', 'login-background', { hash: old.hash, mime: old.mime }, null, tx)
  })
  return c.json(await view())
})
