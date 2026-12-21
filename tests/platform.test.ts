import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { cloudflare } from '../src/lib/cloudflare'
import { sql } from '../src/lib/db'
import { resetLimits } from '../src/lib/ratelimit'
import { curseforge } from '../src/routes/admin/integrations'
import { api, signIn, user, world } from './helpers'

const real = { cf: cloudflare.fetch, forge: curseforge.fetch }
beforeEach(() => resetLimits())
afterEach(() => {
  cloudflare.fetch = real.cf
  curseforge.fetch = real.forge
})

async function setup() {
  const w = await world()
  const a = await user({ username: 'boss', admin: true })
  const m = await user({ username: 'mara' })
  return { ...w, admin: await signIn(a.id), mara: { ...m, cookie: await signIn(m.id) } }
}

describe('announcements', () => {
  const titles = async (cookie: string) => (await api('GET', '/announcements', { cookie })).data.map((a: { title: string }) => a.title)
  const add = (cookie: string, body: object) => api('POST', '/admin/announcements', { cookie, body })

  test('reach the people they are for, while they run', async () => {
    const s = await setup()
    await add(s.admin, { title: 'All' })
    await add(s.admin, { title: 'Staff', audience: 'staff' })
    await add(s.admin, { title: 'Owners here', audience: 'servers', nodes: [s.node], games: ['minecraft'] })
    await add(s.admin, { title: 'Owners of Rust', audience: 'servers', games: ['rust'] })
    await add(s.admin, { title: 'Later', startsAt: new Date(Date.now() + 3_600_000).toISOString() })
    expect((await titles(s.mara.cookie)).sort()).toEqual(['All'])
    expect((await titles(s.cookie)).sort()).toEqual(['All', 'Owners here'])
    expect((await titles(s.admin)).sort()).toEqual(['All', 'Staff'])
    await sql`insert into server_members (server_id, user_id, permissions) values (${s.server.id}, ${s.mara.id}, '{console.read}')`
    expect((await titles(s.mara.cookie)).sort()).toEqual(['All', 'Owners here'])
    expect((await api('GET', '/announcements')).status).toBe(401)
  })

  test('go away for one person, unless they have to stay', async () => {
    const s = await setup()
    const { data } = await add(s.admin, { title: 'Hello' })
    const stay = (await add(s.admin, { title: 'Outage', tone: 'bad', dismissible: false })).data
    expect((await api('POST', `/announcements/${data.id}/dismiss`, { cookie: s.cookie })).status).toBe(204)
    expect((await api('POST', `/announcements/${stay.id}/dismiss`, { cookie: s.cookie })).status).toBe(409)
    expect(await titles(s.cookie)).toEqual(['Outage'])
    expect(await titles(s.mara.cookie)).toEqual(['Outage', 'Hello'])
    expect((await api('GET', '/admin/announcements', { cookie: s.admin })).data.find((a: { id: string }) => a.id === data.id).dismissed).toBe(1)
    await api('PUT', `/admin/announcements/${data.id}`, { cookie: s.admin, body: { title: 'Hello again', showAgain: true } })
    expect(await titles(s.cookie)).toEqual(['Outage', 'Hello again'])
    await api('DELETE', `/admin/announcements/${data.id}`, { cookie: s.admin })
    expect(await titles(s.cookie)).toEqual(['Outage'])
    expect((await add(s.cookie, { title: 'Mine' })).status).toBe(403)
  })
})

describe('domains', () => {
  test('several zones, a sealed token and every subdomain in one place', async () => {
    const s = await setup()
    expect((await api('GET', '/admin/domains', { cookie: s.admin })).data).toEqual({ token: null, zones: [], fromServer: false, failing: 0 })
    const put = await api('PUT', '/admin/domains', { cookie: s.admin, body: { zones: ['Play.Example.com', 'example.org'], token: 'cf-secret' } })
    expect(put.data).toMatchObject({ token: 'saved', zones: [{ zone: 'play.example.com', subdomains: 0 }, { zone: 'example.org', subdomains: 0 }] })
    expect(JSON.stringify([put.data, (await api('GET', '/admin/audit', { cookie: s.admin })).data])).not.toContain('cf-secret')
    expect((await api('PUT', '/admin/domains', { cookie: s.admin, body: { zones: ['nope'] } })).status).toBe(422)
    const [d] = await sql`insert into subdomains (server_id, name, zone, state, error, cf_zone, record_ids) values (${s.server.id}, 'smp', 'example.org', 'failed', 'Taken', 'z1', '{r1,r2}') returning id::text`
    const list = await api('GET', '/admin/domains/subdomains?state=failed&q=smp', { cookie: s.admin })
    expect(list.data.items[0]).toMatchObject({ address: 'smp.example.org', state: 'failed', error: 'Taken', owner: 'owner', server: { id: 'smp00001' } })
    expect((await api('DELETE', `/admin/domains/subdomains/${d.id}`, { cookie: s.admin })).status).toBe(204)
    expect((await sql`select record_id from dns_removals order by record_id`).map((r: { record_id: string }) => r.record_id)).toEqual(['r1', 'r2'])
  })

  test('a refused try says why', async () => {
    const s = await setup()
    const [d] = await sql`insert into subdomains (server_id, name, zone) values (${s.server.id}, 'smp', 'example.org') returning id::text`
    expect((await api('POST', `/admin/domains/subdomains/${d.id}/retry`, { cookie: s.admin })).status).toBe(409)
    await api('PUT', '/admin/domains', { cookie: s.admin, body: { zones: ['example.org'], token: 'cf' } })
    cloudflare.fetch = async () => Response.json({ success: false, errors: [{ message: 'Invalid token' }] }, { status: 403 })
    const r = await api('POST', `/admin/domains/subdomains/${d.id}/retry`, { cookie: s.admin })
    expect(r.data.state).toBe('failed')
    expect((await api('POST', '/admin/domains/check', { cookie: s.admin, body: { zone: 'example.org' } })).data.ok).toBe(false)
  })
})

test('the CurseForge key is tried before anyone relies on it', async () => {
  const s = await setup()
  const at = '/admin/integrations/curseforge/test'
  expect((await api('POST', at, { cookie: s.admin })).status).toBe(409)
  let sent = ''
  curseforge.fetch = async (_u, init) => {
    sent = (init.headers as Record<string, string>)['x-api-key']!
    return new Response('{}', { status: sent === 'good' ? 200 : 403 })
  }
  expect((await api('POST', at, { cookie: s.admin, body: { key: 'bad' } })).data).toEqual({ ok: false, error: 'CurseForge does not accept this key.' })
  await api('PUT', '/admin/settings', { cookie: s.admin, body: { integrations: { curseforgeKey: 'good' } } })
  expect((await api('POST', at, { cookie: s.admin })).data).toEqual({ ok: true, error: null })
  expect(sent).toBe('good')
})

test('admins see sign-ins, account changes and server work of everyone', async () => {
  const s = await setup()
  await api('POST', '/auth/login', { body: { login: 'mara', password: 'wrong' }, headers: { 'x-forwarded-for': '203.0.113.9' } })
  await sql`insert into activity (server_id, actor_id, event, subject, properties) values (${s.server.id}, ${s.owner.id}, 'server.settings', '', ${{ token: 'leaky' }})`
  const all = await api('GET', '/admin/activity', { cookie: s.admin })
  expect(all.data.items.map((a: { kind: string }) => a.kind)).toEqual(['server', 'signin'])
  expect(JSON.stringify(all.data)).not.toContain('leaky')
  const bad = await api('GET', '/admin/activity?failed=1&ip=203.0.113.9', { cookie: s.admin })
  expect(bad.data.items).toEqual([expect.objectContaining({ event: 'auth.login_failed', failed: true, actor: expect.objectContaining({ name: 'mara' }) })])
  expect((await api('GET', '/admin/activity', { cookie: s.cookie })).status).toBe(403)
})

test('every backup, what failed and how much room they take', async () => {
  const s = await setup()
  await sql`insert into backups (server_id, node_id, name, bytes, ok, completed_at, locked, daemon_id, on_node) values (${s.server.id}, ${s.node}, 'good', 1000, true, now(), false, 'd1', true), (${s.server.id}, ${s.node}, 'locked', 500, true, now(), true, 'd2', true), (${s.server.id}, ${s.node}, 'broken', null, false, now(), false, null, false)`
  const r = await api('GET', '/admin/backups', { cookie: s.admin })
  expect(r.data.totals).toEqual({ count: 3, bytes: 1500, failed: 1, stuck: 0 })
  const id = (name: string) => r.data.items.find((b: { name: string }) => b.name === name).id
  expect((await api('GET', '/admin/backups?state=failed', { cookie: s.admin })).data.items.map((b: { name: string }) => b.name)).toEqual(['broken'])
  expect((await api('DELETE', `/admin/backups/${id('locked')}`, { cookie: s.admin })).status).toBe(409)
  expect((await api('DELETE', `/admin/backups/${id('good')}`, { cookie: s.admin })).status).toBe(204)
  expect((await api('POST', `/admin/backups/${id('broken')}/retry`, { cookie: s.admin })).status).toBe(409)
})
