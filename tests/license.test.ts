import { afterEach, describe, expect, test } from 'bun:test'
import { sql } from '../src/lib/db'
import { features, hasFeature, licenseStatus, verifyLicense } from '../src/lib/license'
import { api, signIn, user, world } from './helpers'
import { install, license, otherKey, payload, publicKey, sign } from './licensing'

async function boss() {
  const u = await user({ username: 'boss', admin: true })
  return { ...u, cookie: await signIn(u.id) }
}

afterEach(() => {
  process.env.LICENSE_PUBLIC_KEY = publicKey
})

describe('verifying keys offline', () => {
  test('a key signed with the right private key is read back', async () => {
    const p = await verifyLicense(await license({ seats: 3 }))
    expect(p).toMatchObject({ id: 'lic_test', customer: 'Acme Games', plan: 'enterprise', seats: 3 })
  })

  test('keys signed by someone else, cut short or with another prefix are refused', async () => {
    await expect(verifyLicense(await sign(payload(), await otherKey()))).rejects.toThrow('signature')
    const good = await license()
    await expect(verifyLicense(good.slice(0, -4))).rejects.toThrow()
    await expect(verifyLicense(good.replace('IMPERIUM-LICENSE-v1.', 'OTHER-v1.'))).rejects.toThrow('not an Imperium license')
    const [, body, sig] = good.split('.').slice(1)
    const tampered = { ...payload(), seats: 9999 }
    await expect(verifyLicense(`IMPERIUM-LICENSE-v1.${Buffer.from(JSON.stringify(tampered)).toString('base64url')}.${sig ?? body}`)).rejects.toThrow('signature')
  })

  test('the wrong plan or a broken payload is refused even when signed', async () => {
    await expect(verifyLicense(await sign({ ...payload(), plan: 'pro' }))).rejects.toThrow('shape')
    await expect(verifyLicense(await sign({ ...payload(), seats: -1 }))).rejects.toThrow('shape')
  })

  test('without an override only the built-in Imperium key is trusted', async () => {
    delete process.env.LICENSE_PUBLIC_KEY
    await expect(verifyLicense(await license())).rejects.toThrow('does not match')
  })
})

describe('admin license routes', () => {
  test('a fresh panel has no license and no features', async () => {
    const a = await boss()
    const r = await api('GET', '/admin/license', { cookie: a.cookie })
    expect(r.status).toBe(200)
    expect(r.data).toMatchObject({ state: 'none', license: null, keyConfigured: true, features: [], nodes: { used: 0, seats: null, over: false } })
    expect(await features()).toEqual([])
  })

  test('paste, read and remove a license, with audit entries', async () => {
    const a = await boss()
    const text = await license({ features: ['scim', 'audit', 'made-up'] })
    const put = await api('PUT', '/admin/license', { cookie: a.cookie, body: { license: `  ${text.slice(0, 40)}\n${text.slice(40)}  ` } })
    expect(put.status).toBe(200)
    expect(put.data).toMatchObject({ state: 'active', license: { customer: 'Acme Games', seats: 10 }, features: ['scim', 'audit'], error: null })
    expect(await hasFeature('scim')).toBe(true)
    expect(await hasFeature('saml')).toBe(false)
    const got = await api('GET', '/admin/license', { cookie: a.cookie })
    expect(got.data.state).toBe('active')
    const del = await api('DELETE', '/admin/license', { cookie: a.cookie })
    expect(del.status).toBe(204)
    expect((await api('GET', '/admin/license', { cookie: a.cookie })).data.state).toBe('none')
    const log = await sql`select action, target from audit_log order by id`
    expect(log.map((l: { action: string }) => l.action)).toEqual(['license.set', 'license.remove'])
    expect(JSON.stringify(log)).not.toContain(text)
  })

  test('bad keys are refused with a field error and nothing is stored', async () => {
    const a = await boss()
    const r = await api('PUT', '/admin/license', { cookie: a.cookie, body: { license: await sign(payload(), await otherKey()) } })
    expect(r.status).toBe(422)
    expect(r.data.error).toMatchObject({ code: 'invalid', field: 'license' })
    const gone = await api('PUT', '/admin/license', { cookie: a.cookie, body: { license: await license({ expiresInDays: -30 }) } })
    expect(gone.status).toBe(422)
    expect(gone.data.error.message).toContain('ran out')
    expect((await sql`select 1 from panel_settings where key = 'license'`).length).toBe(0)
  })

  test('only full admins can see or change the license', async () => {
    const plain = await user({ username: 'pleb' })
    const cookie = await signIn(plain.id)
    expect((await api('GET', '/admin/license', { cookie })).status).toBe(403)
    expect((await api('PUT', '/admin/license', { cookie, body: { license: await license() } })).status).toBe(403)
    expect((await api('GET', '/admin/license')).status).toBe(401)
  })

  test('the license is not part of the general settings', async () => {
    const a = await boss()
    await install()
    const s = await api('GET', '/admin/settings', { cookie: a.cookie })
    expect(JSON.stringify(s.data)).not.toContain('IMPERIUM-LICENSE')
    const r = await api('PUT', '/admin/settings', { cookie: a.cookie, body: { license: 'x' } })
    expect(r.status).toBe(422)
  })
})

describe('expiry and seats', () => {
  test('after expiry features keep working for 14 days, then turn off', async () => {
    await install({ expiresInDays: -3 })
    const grace = await licenseStatus()
    expect(grace.state).toBe('grace')
    expect(grace.features.length).toBeGreaterThan(0)
    expect(await hasFeature('audit')).toBe(true)
    await install({ expiresInDays: -15 })
    const over = await licenseStatus()
    expect(over.state).toBe('expired')
    expect(over.features).toEqual([])
    expect(await hasFeature('audit')).toBe(false)
  })

  test('more nodes than seats is a warning only', async () => {
    const w = await world()
    await sql`insert into nodes (location_id, name, fqdn, memory_mib, disk_mib, api_url) select location_id, 'Two', 'two.example.com', 1024, 1024, 'http://fake' from nodes where id = ${w.node}`
    await install({ seats: 1 })
    const s = await licenseStatus()
    expect(s.nodes).toEqual({ used: 2, seats: 1, over: true })
    expect(s.state).toBe('active')
    expect(await hasFeature('scim')).toBe(true)
    const r = await api('GET', '/servers/smp00001', { cookie: w.cookie })
    expect(r.status).toBe(200)
  })

  test('a stored key that no longer verifies shows as invalid with no features', async () => {
    await install()
    process.env.LICENSE_PUBLIC_KEY = Buffer.from(await crypto.subtle.exportKey('spki', ((await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair).publicKey)).toString('base64')
    const s = await licenseStatus()
    expect(s.state).toBe('invalid')
    expect(s.error).toContain('signature')
    expect(s.features).toEqual([])
  })
})

describe('402 for enterprise routes without a license', () => {
  test('SSO, SCIM and audit export answer enterprise_required', async () => {
    const a = await boss()
    for (const [m, p] of [
      ['GET', '/admin/sso'],
      ['PUT', '/admin/sso'],
      ['GET', '/admin/scim'],
      ['POST', '/admin/scim/token'],
      ['GET', '/admin/audit/export'],
      ['GET', '/admin/audit/retention'],
      ['PUT', '/admin/audit/retention'],
    ] as const) {
      const r = await api(m, p, { cookie: a.cookie, body: m === 'GET' ? undefined : {} })
      expect(r.status, `${m} ${p}`).toBe(402)
      expect(r.data.error.code).toBe('enterprise_required')
    }
  })

  test('basic security stays free: 2FA, passkeys and OAuth routes never answer 402', async () => {
    const u = await user({ username: 'free', password: 'correct horse' })
    const cookie = await signIn(u.id)
    expect((await api('POST', '/me/two-factor', { cookie, body: {} })).status).not.toBe(402)
    expect((await api('POST', '/me/passkeys', { cookie, body: {} })).status).not.toBe(402)
    expect((await api('POST', '/auth/passkey/options', { body: {} })).status).toBe(200)
    const o = await api('GET', '/auth/oauth/github')
    expect(o.status).toBe(302)
    const login = await api('POST', '/auth/login', { body: { login: 'free', password: 'correct horse' } })
    expect(login.status).toBe(200)
  })
})
