import { Hono } from 'hono'
import type { Branding, BrandingSettings } from '../../../contract/types'
import { admin as requireAdmin } from '../../lib/auth'
import { sql } from '../../lib/db'
import { ApiError, bad, body, bool } from '../../lib/http'
import { enterpriseRequired, hasFeature } from '../../lib/license'
import { setting, updateSettings } from '../../lib/settings'
import { audit } from './common'

export const branding = new Hono()

type Stored = { general: { name: string }; branding: { logo: string; accent: string; hideAttribution: boolean } }

async function stored(): Promise<Stored> {
  return { general: await setting('general'), branding: await setting('branding') }
}

export async function checkAttribution(input: unknown) {
  if (input === true && !(await hasFeature('white-label'))) throw enterpriseRequired('white-label')
}

const ACCENT = /^#[0-9a-f]{6}$/i

async function view(): Promise<BrandingSettings> {
  const s = await stored()
  return { name: s.general.name, logoUrl: s.branding.logo ?? '', accent: s.branding.accent ?? '', hideAttribution: !!s.branding.hideAttribution, hideAttributionLicensed: await hasFeature('white-label') }
}

branding.get('/branding', async (c) => {
  const s = await stored()
  const out: Branding = {
    name: s.general.name || 'Imperium',
    logoUrl: s.branding.logo || null,
    accent: s.branding.accent || null,
    hideAttribution: !!s.branding.hideAttribution && (await hasFeature('white-label')),
  }
  return c.json(out)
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
