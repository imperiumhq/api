import { beforeEach, describe, expect, test } from 'bun:test'
import { sql } from '../src/lib/db'
import { resetLimits } from '../src/lib/ratelimit'
import { api, signIn, user } from './helpers'

beforeEach(() => resetLimits())

async function boss() {
  const u = await user({ username: 'boss', admin: true })
  return { ...u, cookie: await signIn(u.id) }
}

const open = { mode: true, layout: true, accent: true, fonts: true, shape: true, consoleBar: true, themes: true, look: true }

describe('personalization policy', () => {
  test('starts open and shows up on the public branding', async () => {
    const a = await boss()
    const r = await api('GET', '/admin/customize', { cookie: a.cookie })
    expect(r.status).toBe(200)
    expect(r.data).toEqual({
      enabled: true,
      version: 0,
      groups: open,
      values: { theme: 'light', layout: 'side', accent: 'blue', font: 'geist', mono: 'geist', density: 'cozy', radius: 'default', consoleBar: true },
      themes: [],
    })
    expect((await api('GET', '/branding')).data.customize).toEqual(r.data)
  })

  test('locks groups with the values everyone gets and audits the change', async () => {
    const a = await boss()
    const r = await api('PUT', '/admin/customize', { cookie: a.cookie, body: { groups: { accent: false, layout: false }, values: { accent: 'teal', layout: 'top' }, themes: ['acme.dusk', 'acme.dusk', 'acme.dawn'] } })
    expect(r.status).toBe(200)
    expect(r.data.groups).toEqual({ ...open, accent: false, layout: false })
    expect(r.data.values.accent).toBe('teal')
    expect(r.data.values.layout).toBe('top')
    expect(r.data.values.font).toBe('geist')
    expect(r.data.themes).toEqual(['acme.dusk', 'acme.dawn'])
    const pub = (await api('GET', '/branding')).data.customize
    expect(pub.groups.accent).toBe(false)
    expect(pub.values.accent).toBe('teal')
    const [log] = await sql`select action, target, before, after from audit_log where action = 'settings.customize'`
    expect(log.target).toBe('groups, values, themes')
    expect(log.before.groups.accent).toBe(true)
    expect(log.after.groups.accent).toBe(false)
  })

  test('the master switch locks every group on the public view only', async () => {
    const a = await boss()
    await api('PUT', '/admin/customize', { cookie: a.cookie, body: { enabled: false } })
    const pub = (await api('GET', '/branding')).data.customize
    expect(pub.enabled).toBe(false)
    expect(Object.values(pub.groups).every((v) => v === false)).toBe(true)
    expect((await api('GET', '/admin/customize', { cookie: a.cookie })).data.groups).toEqual(open)
  })

  test('refuses values it does not know', async () => {
    const a = await boss()
    const cases: [Record<string, unknown>, string][] = [
      [{ values: { accent: 'pink' } }, 'values.accent'],
      [{ values: { consoleBar: 'yes' } }, 'values.consoleBar'],
      [{ groups: { sidebar: false } }, 'groups.sidebar'],
      [{ groups: { mode: 1 } }, 'groups.mode'],
      [{ themes: ['Not An Id'] }, 'themes'],
      [{ themes: 'acme.dusk' }, 'themes'],
      [{ version: 9 }, 'version'],
      [{ colour: 'red' }, 'colour'],
    ]
    for (const [b, field] of cases) {
      const r = await api('PUT', '/admin/customize', { cookie: a.cookie, body: b })
      expect(r.status).toBe(422)
      expect(r.data.error.field).toBe(field)
    }
    expect((await api('PUT', '/admin/customize', { cookie: a.cookie, body: {} })).status).toBe(422)
    expect((await api('GET', '/admin/customize', { cookie: a.cookie })).data.version).toBe(0)
  })

  test('reset bumps the version and clears saved choices for everyone', async () => {
    const a = await boss()
    const b = await user({ username: 'bea' })
    const bc = await signIn(b.id)
    await api('PUT', '/me/appearance', { cookie: bc, body: { accent: 'rose', layout: 'top' } })
    await api('PUT', '/me/appearance', { cookie: a.cookie, body: { accent: 'teal' } })
    const r = await api('POST', '/admin/customize/reset', { cookie: a.cookie })
    expect(r.status).toBe(200)
    expect(r.data.version).toBe(1)
    expect(r.data.cleared).toBe(2)
    expect((await api('GET', '/me', { cookie: bc })).data.appearance).toEqual({})
    expect((await api('GET', '/branding')).data.customize.version).toBe(1)
    const [log] = await sql`select target, before, after from audit_log where action = 'settings.customize_reset'`
    expect(log.target).toBe('everyone')
    expect(log.before).toEqual({ version: 0 })
    expect(log.after).toEqual({ version: 1, cleared: 2 })
    expect((await api('POST', '/admin/customize/reset', { cookie: a.cookie })).data).toMatchObject({ version: 2, cleared: 0 })
  })

  test('only admins with settings access can change it', async () => {
    const b = await user({ username: 'bea' })
    const bc = await signIn(b.id)
    expect((await api('GET', '/admin/customize', { cookie: bc })).status).toBe(403)
    expect((await api('PUT', '/admin/customize', { cookie: bc, body: { enabled: false } })).status).toBe(403)
    expect((await api('POST', '/admin/customize/reset', { cookie: bc })).status).toBe(403)
    expect((await api('PUT', '/admin/customize', { body: { enabled: false } })).status).toBe(401)
    const [role] = await sql`insert into admin_roles (name, permissions) values ('Support', ${['admin.users']}) returning id::text`
    const s = await user({ username: 'sam' })
    await sql`update users set admin_role_id = ${role.id} where id = ${s.id}`
    const sc = await signIn(s.id)
    expect((await api('PUT', '/admin/customize', { cookie: sc, body: { enabled: false } })).status).toBe(403)
    await sql`update admin_roles set permissions = ${['admin.settings']} where id = ${role.id}`
    expect((await api('PUT', '/admin/customize', { cookie: sc, body: { enabled: false } })).status).toBe(200)
    expect((await api('GET', '/branding')).data.customize.enabled).toBe(false)
  })
})
