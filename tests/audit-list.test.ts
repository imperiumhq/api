import { describe, expect, test } from 'bun:test'
import { sql } from '../src/lib/db'
import { api, signIn, user, world } from './helpers'

describe('GET /admin/audit', () => {
  async function setup() {
    const w = await world()
    const a = await user({ username: 'boss', admin: true })
    const add = (actor: string | null, action: string, target: string, ip: string | null = null, ago = '0 days') => sql`insert into audit_log (actor_id, action, target, ip, created_at) values (${actor}, ${action}, ${target}, ${ip}::inet, now() - ${ago}::interval)`
    await add(a.id, 'servers.suspend', w.server.short_id, '203.0.113.7')
    await add(a.id, 'nodes.update', 'Falkenstein 1')
    await add(a.id, 'locations.replace', '')
    await add(null, 'plugins.auto_disable', 'acme.notes')
    await add(a.id, 'users.update', 'owner', null, '10 days')
    await add(a.id, 'servers.update', 'gone0001')
    return { ...w, cookie: await signIn(a.id), a }
  }
  const actions = (r: { data: any }) => r.data.items.map((i: { action: string }) => i.action)

  test('names servers and links to what still exists', async () => {
    const w = await setup()
    const r = await api('GET', '/admin/audit', { cookie: w.cookie })
    const by = (action: string) => r.data.items.find((i: { action: string }) => i.action === action)
    expect(by('servers.suspend')).toMatchObject({ target: w.server.short_id, label: 'Survival SMP', link: `servers/${w.server.short_id}` })
    expect(by('nodes.update').link).toBe(`nodes/${w.node}`)
    expect(by('users.update').link).toBe(`users/${w.owner.id}`)
    expect(by('servers.update')).toMatchObject({ label: null, link: null })
    expect(r.data.people).toEqual([{ id: w.a.id, name: 'boss' }])
  })

  test('filters on the server', async () => {
    const w = await setup()
    const get = (q: string) => api('GET', `/admin/audit?${q}`, { cookie: w.cookie })
    expect(actions(await get('action=nodes,locations'))).toEqual(['locations.replace', 'nodes.update'])
    expect(actions(await get('actor=system'))).toEqual(['plugins.auto_disable'])
    expect(actions(await get('risky=1'))).toEqual(['servers.suspend'])
    expect(actions(await get('ip=203.0.113.7'))).toEqual(['servers.suspend'])
    expect(actions(await get('q=survival'))).toEqual(['servers.suspend'])
    expect(actions(await get(`until=${new Date(Date.now() - 5 * 864e5).toISOString()}`))).toEqual(['users.update'])
  })

  test('pages through everything', async () => {
    const w = await setup()
    const seen: string[] = []
    let cursor = ''
    do {
      const r = await api('GET', `/admin/audit?limit=4${cursor ? `&cursor=${cursor}` : ''}`, { cookie: w.cookie })
      seen.push(...actions(r))
      expect('people' in r.data).toBe(!cursor)
      cursor = r.data.next ?? ''
    } while (cursor)
    expect(seen).toHaveLength(6)
  })
})
