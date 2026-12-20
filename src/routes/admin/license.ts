import { Hono } from 'hono'
import { admin as requireAdmin } from '../../lib/auth'
import { sql } from '../../lib/db'
import { bad, body, str } from '../../lib/http'
import { LicenseError, licenseStatus, saveLicense, stateOf, storedLicense, verifyLicense } from '../../lib/license'
import { audit } from './common'

export const license = new Hono()

const summary = (l: { id: string; customer: string; seats: number; expiresAt: string; features: string[] } | null) =>
  l ? { id: l.id, customer: l.customer, seats: l.seats, expiresAt: l.expiresAt, features: l.features } : null

license.get('/admin/license', async (c) => c.json(await licenseStatus()))

license.put('/admin/license', async (c) => {
  const user = requireAdmin(c)
  const b = await body(c)
  const text = str(b.license, 'license', { max: 16384 }).replace(/\s+/g, '')
  let payload
  try {
    payload = await verifyLicense(text)
  } catch (e) {
    if (e instanceof LicenseError) throw bad(e.message, 'license')
    throw e
  }
  if (stateOf(payload) === 'expired') throw bad(`That license ran out on ${payload.expiresAt.slice(0, 10)}. Renew it to get a new key.`, 'license')
  const before = await storedLicense()
  let old = null
  if (before) {
    try {
      old = await verifyLicense(before)
    } catch {}
  }
  await sql.begin(async (tx) => {
    await saveLicense(text, user.id, tx)
    await audit(c, 'license.set', payload.customer, summary(old), summary(payload), tx)
  })
  return c.json(await licenseStatus())
})

license.delete('/admin/license', async (c) => {
  const user = requireAdmin(c)
  const before = await storedLicense()
  if (before) {
    let old = null
    try {
      old = await verifyLicense(before)
    } catch {}
    await sql.begin(async (tx) => {
      await saveLicense(null, user.id, tx)
      await audit(c, 'license.remove', old?.customer ?? '', summary(old), null, tx)
    })
  }
  return c.body(null, 204)
})
