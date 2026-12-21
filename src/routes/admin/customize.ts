import { Hono } from 'hono'
import type { CustomizePolicy, CustomizeReset } from '../../../contract/types'
import { admin as requireAdmin } from '../../lib/auth'
import { sql } from '../../lib/db'
import { ApiError, bad, body } from '../../lib/http'
import { customizeGroups, setting, updateSettings } from '../../lib/settings'
import { audit } from './common'

export const customize = new Hono()

export async function customizePolicy(): Promise<CustomizePolicy> {
  return setting<CustomizePolicy>('customize')
}

export async function effectiveCustomize(): Promise<CustomizePolicy> {
  const p = await customizePolicy()
  if (p.enabled) return p
  return { ...p, groups: Object.fromEntries(customizeGroups.map((g) => [g, false])) as CustomizePolicy['groups'] }
}

const fields = ['enabled', 'groups', 'values', 'themes']

const strip = (e: unknown) => {
  if (!(e instanceof ApiError) || !e.field) return e
  const f = e.field.replace(/^customize\./, '')
  return new ApiError(e.status, e.code, e.message.replace(e.field, f), f)
}

customize.get('/admin/customize', async (c) => c.json(await customizePolicy()))

customize.put('/admin/customize', async (c) => {
  const user = requireAdmin(c)
  const b = await body(c)
  for (const k of Object.keys(b)) if (!fields.includes(k)) throw bad(k === 'version' ? 'Use reset to clear everyone’s choices.' : `${k} is not a personalization setting.`, k)
  if (!Object.keys(b).length) throw bad('Send at least one personalization setting to change.')
  await sql
    .begin(async (tx) => {
      const r = await updateSettings({ customize: b }, user.id, tx, true)
      await audit(c, 'settings.customize', Object.keys(b).join(', '), r.before.customize, r.after.customize, tx)
    })
    .catch((e) => {
      throw strip(e)
    })
  return c.json(await customizePolicy())
})

customize.post('/admin/customize/reset', async (c) => {
  const user = requireAdmin(c)
  let cleared = 0
  await sql.begin(async (tx) => {
    const now = await setting<CustomizePolicy>('customize', tx)
    const version = now.version + 1
    await updateSettings({ customize: { version } }, user.id, tx, true)
    const rows = await tx`update users set appearance = '{}'::jsonb, updated_at = now() where appearance <> '{}'::jsonb returning id`
    cleared = rows.length
    await audit(c, 'settings.customize_reset', 'everyone', { version: now.version }, { version, cleared }, tx)
  })
  const out: CustomizeReset = { ...(await customizePolicy()), cleared }
  return c.json(out)
})
