import { describe, expect, test } from 'bun:test'
import { sql } from '../src/lib/db'
import { api, signIn, user } from './helpers'
import { install } from './licensing'

async function boss() {
  const u = await user({ username: 'boss', admin: true })
  return { ...u, cookie: await signIn(u.id) }
}

describe('branding', () => {
  test('is public and defaults to Imperium with the label shown', async () => {
    const r = await api('GET', '/branding')
    expect(r.status).toBe(200)
    expect(r.data).toMatchObject({ name: 'Imperium', logoUrl: null, accent: null, hideAttribution: false, login: { style: 'centered', tagline: '', background: null, showServers: false } })
    expect(r.data.customize.enabled).toBe(true)
  })

  test('name, logo and accent are free for every panel', async () => {
    const a = await boss()
    const r = await api('PUT', '/admin/branding', { cookie: a.cookie, body: { name: 'Acme Servers', logoUrl: 'https://cdn.acme.test/logo.svg', accent: '#FF5500' } })
    expect(r.status).toBe(200)
    expect(r.data).toEqual({ name: 'Acme Servers', logoUrl: 'https://cdn.acme.test/logo.svg', accent: '#ff5500', hideAttribution: false, hideAttributionLicensed: false, login: { style: 'centered', tagline: '', background: null, showServers: false } })
    expect((await api('GET', '/branding')).data).toMatchObject({ name: 'Acme Servers', logoUrl: 'https://cdn.acme.test/logo.svg', accent: '#ff5500', hideAttribution: false, login: { style: 'centered', tagline: '', background: null, showServers: false } })
    const s = await api('GET', '/admin/settings', { cookie: a.cookie })
    expect(s.data.general.name).toBe('Acme Servers')
    expect(s.data.branding.logo).toBe('https://cdn.acme.test/logo.svg')
  })

  test('checks fields', async () => {
    const a = await boss()
    const accent = await api('PUT', '/admin/branding', { cookie: a.cookie, body: { accent: 'blue' } })
    expect(accent.status).toBe(422)
    expect(accent.data.error.field).toBe('accent')
    const logo = await api('PUT', '/admin/branding', { cookie: a.cookie, body: { logoUrl: 'javascript:alert(1)' } })
    expect(logo.status).toBe(422)
    expect(logo.data.error.field).toBe('logoUrl')
    expect((await api('PUT', '/admin/branding', { cookie: a.cookie, body: { name: '' } })).data.error.field).toBe('name')
    expect((await api('PUT', '/admin/branding', { cookie: a.cookie, body: { colour: '#000000' } })).status).toBe(422)
  })

  test('hiding the attribution needs the white-label feature', async () => {
    const a = await boss()
    const r = await api('PUT', '/admin/branding', { cookie: a.cookie, body: { hideAttribution: true } })
    expect(r.status).toBe(402)
    expect(r.data.error.code).toBe('enterprise_required')
    const via = await api('PUT', '/admin/settings', { cookie: a.cookie, body: { branding: { hideAttribution: true } } })
    expect(via.status).toBe(402)
    expect((await api('PUT', '/admin/branding', { cookie: a.cookie, body: { hideAttribution: false } })).status).toBe(200)
    await install({ features: ['white-label'] })
    const on = await api('PUT', '/admin/branding', { cookie: a.cookie, body: { hideAttribution: true } })
    expect(on.status).toBe(200)
    expect(on.data).toMatchObject({ hideAttribution: true, hideAttributionLicensed: true })
    expect((await api('GET', '/branding')).data.hideAttribution).toBe(true)
  })

  test('the label comes back when the license lapses or is removed, whatever is stored', async () => {
    const a = await boss()
    await install({ features: ['white-label'] })
    await api('PUT', '/admin/branding', { cookie: a.cookie, body: { hideAttribution: true } })
    await install({ features: ['white-label'], expiresInDays: -20 })
    expect((await api('GET', '/branding')).data.hideAttribution).toBe(false)
    await install({ features: ['white-label'], expiresInDays: -5 })
    expect((await api('GET', '/branding')).data.hideAttribution).toBe(true)
    await install({ features: ['audit'] })
    expect((await api('GET', '/branding')).data.hideAttribution).toBe(false)
    await sql`delete from panel_settings where key = 'license'`
    expect((await api('GET', '/branding')).data.hideAttribution).toBe(false)
    expect((await api('GET', '/admin/branding', { cookie: a.cookie })).data).toMatchObject({ hideAttribution: true, hideAttributionLicensed: false })
  })

  test('role holders with admin.settings can brand, others cannot', async () => {
    const a = await boss()
    const role = await api('POST', '/admin/roles', { cookie: a.cookie, body: { name: 'Design', permissions: ['admin.settings'] } })
    const u = await user({ username: 'designer' })
    await api('PUT', `/admin/users/${u.id}/role`, { cookie: a.cookie, body: { role: role.data.id } })
    const cookie = await signIn(u.id)
    expect((await api('PUT', '/admin/branding', { cookie, body: { name: 'Designed' } })).status).toBe(200)
    const plain = await signIn((await user({ username: 'nobody' })).id)
    expect((await api('PUT', '/admin/branding', { cookie: plain, body: { name: 'Nope' } })).status).toBe(403)
  })
})
