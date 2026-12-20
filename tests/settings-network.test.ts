import { afterEach, describe, expect, test } from 'bun:test'
import { sql } from '../src/lib/db'
import { useResolver, type Resolver } from '../src/lib/dns'
import { api, calls, signIn, user, world } from './helpers'

async function member(serverId: string, permissions: string[]) {
  const u = await user()
  await sql`insert into server_members (server_id, user_id, permissions) values (${serverId}, ${u.id}, ${permissions})`
  return { ...u, cookie: await signIn(u.id) }
}

async function setup(portLimit = 2) {
  const w = await world()
  await sql`update servers set port_limit = ${portLimit} where id = ${w.server.id}`
  await sql`insert into allocations (node_id, ip, port) values (${w.node}, '10.0.0.1', 25566), (${w.node}, '10.0.0.1', 25567), (${w.node}, '10.0.0.2', 25568), (${w.node}, '10.0.0.1', 80)`
  return w
}

const fake = (map: Partial<Record<keyof Resolver, Record<string, unknown>>>): Resolver => {
  const get = (k: keyof Resolver) => async (h: string) => {
    const v = map[k]?.[h]
    if (v === undefined) throw new Error('ENOTFOUND')
    return v as never
  }
  return { resolve4: get('resolve4'), resolve6: get('resolve6'), resolveCname: get('resolveCname'), resolveSrv: get('resolveSrv'), resolveTxt: get('resolveTxt') }
}

afterEach(() => {
  useResolver()
  delete process.env.DOMAIN_ZONES
})

describe('GET /network', () => {
  test('shows ports, subdomain and domains', async () => {
    const w = await setup()
    process.env.DOMAIN_ZONES = 'imperium.gg'
    const r = await api('GET', '/servers/smp00001/network', { cookie: w.cookie })
    expect(r.status).toBe(200)
    expect(r.data.primary).toEqual({ id: w.allocation, ip: '10.0.0.1', alias: null, port: 25565, primary: true, note: '', variable: null })
    expect(r.data.limit).toBe(2)
    expect(r.data.used).toBe(0)
    expect(r.data.subdomain).toBeNull()
    expect(r.data.zones).toEqual(['imperium.gg'])
    expect(r.data.domains).toEqual([])
  })

  test('zones come from panel settings first', async () => {
    const w = await setup()
    process.env.DOMAIN_ZONES = 'env.gg'
    await sql`insert into panel_settings (key, value) values ('domains', ${{ zone: 'play.imperium.gg', cloudflareToken: null }})`
    expect((await api('GET', '/servers/smp00001/network', { cookie: w.cookie })).data.zones).toEqual(['play.imperium.gg'])
  })

  test('needs network.read', async () => {
    const w = await setup()
    const m = await member(w.server.id, ['console.read'])
    expect((await api('GET', '/servers/smp00001/network', { cookie: m.cookie })).status).toBe(403)
    const s = await user()
    expect((await api('GET', '/servers/smp00001/network', { cookie: await signIn(s.id) })).status).toBe(404)
  })
})

describe('ports', () => {
  test('adds a free port on the same IP, binds a variable and pushes to the daemon', async () => {
    const w = await setup()
    const r = await api('POST', '/servers/smp00001/network/ports', { cookie: w.cookie, body: { note: 'RCON', variable: 'RCON_PORT' } })
    expect(r.status).toBe(201)
    expect(r.data).toMatchObject({ ip: '10.0.0.1', port: 25566, primary: false, note: 'RCON', variable: 'RCON_PORT' })
    const spec = calls.find((c) => c.method === 'PUT')!.body as any
    expect(spec.env.RCON_PORT).toBe('25566')
    expect(spec.ports.map((p: any) => p.port)).toEqual([25565, 25566])
  })

  test('a requested port must be free on the node', async () => {
    const w = await setup()
    expect((await api('POST', '/servers/smp00001/network/ports', { cookie: w.cookie, body: { port: 25568 } })).data.ip).toBe('10.0.0.2')
    expect((await api('POST', '/servers/smp00001/network/ports', { cookie: w.cookie, body: { port: 30000 } })).status).toBe(409)
    expect((await api('POST', '/servers/smp00001/network/ports', { cookie: w.cookie, body: { port: 80 } })).status).toBe(422)
    expect((await api('POST', '/servers/smp00001/network/ports', { cookie: w.cookie, body: { variable: 'SERVER_PORT' } })).status).toBe(422)
    expect((await api('POST', '/servers/smp00001/network/ports', { cookie: w.cookie, body: { variable: 'lower' } })).status).toBe(422)
  })

  test('respects the port limit', async () => {
    const w = await setup(1)
    expect((await api('POST', '/servers/smp00001/network/ports', { cookie: w.cookie, body: {} })).status).toBe(201)
    const r = await api('POST', '/servers/smp00001/network/ports', { cookie: w.cookie, body: {} })
    expect(r.status).toBe(409)
    expect(r.data.error.message).toContain('1 extra port')
  })

  test('the same variable cannot be bound twice', async () => {
    const w = await setup()
    await api('POST', '/servers/smp00001/network/ports', { cookie: w.cookie, body: { variable: 'QUERY_PORT' } })
    expect((await api('POST', '/servers/smp00001/network/ports', { cookie: w.cookie, body: { variable: 'QUERY_PORT' } })).status).toBe(409)
  })

  test('note, make primary, delete, and never delete the primary', async () => {
    const w = await setup()
    const add = await api('POST', '/servers/smp00001/network/ports', { cookie: w.cookie, body: { variable: 'QUERY_PORT' } })
    const id = add.data.id
    const n = await api('PATCH', `/servers/smp00001/network/ports/${id}`, { cookie: w.cookie, body: { note: 'Query' } })
    expect(n.data.note).toBe('Query')
    const del = await api('DELETE', `/servers/smp00001/network/ports/${w.allocation}`, { cookie: w.cookie })
    expect(del.status).toBe(409)
    const p = await api('PATCH', `/servers/smp00001/network/ports/${id}`, { cookie: w.cookie, body: { primary: true } })
    expect(p.data.primary).toBe(true)
    expect(p.data.variable).toBeNull()
    expect((calls.at(-1)!.body as any).ports[0].port).toBe(25566)
    expect((await api('DELETE', `/servers/smp00001/network/ports/${w.allocation}`, { cookie: w.cookie })).status).toBe(204)
    const [a] = await sql`select server_id from allocations where id = ${w.allocation}`
    expect(a.server_id).toBeNull()
    expect((await api('DELETE', '/servers/smp00001/network/ports/999999', { cookie: w.cookie })).status).toBe(404)
  })

  test('ports of another server are not yours', async () => {
    const w = await setup()
    const [other] = await sql`insert into servers (owner_id, node_id, template_id, name, game, software, memory_mib, disk_mib, startup, image, short_id) values (${w.owner.id}, ${w.node}, ${w.template}, 'Other', 'minecraft', 'paper', 1024, 2048, 'x', 'y', 'oth00001') returning id`
    const [al] = await sql`update allocations set server_id = ${other.id} where port = 25567 returning id::text`
    expect((await api('DELETE', `/servers/smp00001/network/ports/${al.id}`, { cookie: w.cookie })).status).toBe(404)
    expect((await api('PATCH', `/servers/smp00001/network/ports/${al.id}`, { cookie: w.cookie, body: { note: 'x' } })).status).toBe(404)
  })

  test('needs network.ports', async () => {
    const w = await setup()
    const m = await member(w.server.id, ['network.read', 'network.domains'])
    expect((await api('POST', '/servers/smp00001/network/ports', { cookie: m.cookie, body: {} })).status).toBe(403)
  })
})

describe('subdomain', () => {
  test('claims a name with A and SRV records, unique per zone', async () => {
    const w = await setup()
    process.env.DOMAIN_ZONES = 'imperium.gg'
    const r = await api('PUT', '/servers/smp00001/network/subdomain', { cookie: w.cookie, body: { name: 'Survival' } })
    expect(r.status).toBe(200)
    expect(r.data.subdomain.address).toBe('survival.imperium.gg')
    expect(r.data.subdomain.records).toEqual([
      { type: 'A', name: 'survival.imperium.gg', value: '10.0.0.1' },
      { type: 'SRV', name: '_minecraft._tcp.survival.imperium.gg', value: '0 5 25565 survival.imperium.gg' },
    ])
    const [other] = await sql`insert into servers (owner_id, node_id, template_id, name, game, software, memory_mib, disk_mib, startup, image, short_id) values (${w.owner.id}, ${w.node}, ${w.template}, 'Other', 'rust', 'oxide', 1024, 2048, 'x', 'y', 'oth00001') returning id`
    await sql`update allocations set server_id = ${other.id} where port = 25567`
    await sql`update servers set allocation_id = (select id from allocations where port = 25567) where id = ${other.id}`
    const taken = await api('PUT', '/servers/oth00001/network/subdomain', { cookie: w.cookie, body: { name: 'survival' } })
    expect(taken.status).toBe(409)
    const rust = await api('PUT', '/servers/oth00001/network/subdomain', { cookie: w.cookie, body: { name: 'rusty' } })
    expect(rust.data.subdomain.records).toEqual([{ type: 'A', name: 'rusty.imperium.gg', value: '10.0.0.1' }])
    const again = await api('PUT', '/servers/smp00001/network/subdomain', { cookie: w.cookie, body: { name: 'survival' } })
    expect(again.status).toBe(200)
    expect((await api('PUT', '/servers/smp00001/network/subdomain', { cookie: w.cookie, body: { name: null } })).data.subdomain).toBeNull()
    expect((await sql`select 1 from subdomains`).length).toBe(1)
  })

  test('validates the label and zone', async () => {
    const w = await setup()
    expect((await api('PUT', '/servers/smp00001/network/subdomain', { cookie: w.cookie, body: { name: 'abc' } })).status).toBe(422)
    process.env.DOMAIN_ZONES = 'imperium.gg'
    for (const name of ['ab', '-abc', 'abc-', 'a_b_c', 'x'.repeat(33), 'has space']) expect((await api('PUT', '/servers/smp00001/network/subdomain', { cookie: w.cookie, body: { name } })).status).toBe(422)
    expect((await api('PUT', '/servers/smp00001/network/subdomain', { cookie: w.cookie, body: { name: 'www' } })).status).toBe(409)
    expect((await api('PUT', '/servers/smp00001/network/subdomain', { cookie: w.cookie, body: { name: 'good', zone: 'other.gg' } })).status).toBe(422)
  })
})

describe('custom domains', () => {
  test('add a game domain and verify it against the node', async () => {
    const w = await setup()
    const add = await api('POST', '/servers/smp00001/network/domains', { cookie: w.cookie, body: { domain: 'Play.SurvivalSMP.net', kind: 'game', port: 25565 } })
    expect(add.status).toBe(201)
    expect(add.data).toMatchObject({ domain: 'play.survivalsmp.net', kind: 'game', port: 25565, status: 'pending', error: null })
    expect(add.data.records).toContainEqual({ type: 'CNAME', name: 'play.survivalsmp.net', value: 'fsn1.example.com' })
    expect(add.data.records).toContainEqual({ type: 'SRV', name: '_minecraft._tcp.play.survivalsmp.net', value: '0 5 25565 fsn1.example.com', optional: true })
    useResolver(fake({ resolve4: { 'fsn1.example.com': ['45.137.98.20'] } }))
    const fail = await api('POST', `/servers/smp00001/network/domains/${add.data.id}/verify`, { cookie: w.cookie })
    expect(fail.data.status).toBe('failed')
    expect(fail.data.error).toContain("doesn't point at fsn1.example.com")
    useResolver(fake({ resolve4: { 'fsn1.example.com': ['45.137.98.20'], 'play.survivalsmp.net': ['45.137.98.20'] } }))
    const ok = await api('POST', `/servers/smp00001/network/domains/${add.data.id}/verify`, { cookie: w.cookie })
    expect(ok.data.status).toBe('active')
    expect(ok.data.error).toBeNull()
  })

  test('game domains can point by CNAME or SRV', async () => {
    const w = await setup()
    const a = await api('POST', '/servers/smp00001/network/domains', { cookie: w.cookie, body: { domain: 'a.example.net', port: 25565 } })
    const b = await api('POST', '/servers/smp00001/network/domains', { cookie: w.cookie, body: { domain: 'b.example.net', port: 25565 } })
    useResolver(fake({ resolveCname: { 'a.example.net': ['FSN1.example.com.'] }, resolveSrv: { '_minecraft._tcp.b.example.net': [{ name: 'fsn1.example.com', port: 25565, priority: 0, weight: 5 }] } }))
    expect((await api('POST', `/servers/smp00001/network/domains/${a.data.id}/verify`, { cookie: w.cookie })).data.status).toBe('active')
    expect((await api('POST', `/servers/smp00001/network/domains/${b.data.id}/verify`, { cookie: w.cookie })).data.status).toBe('active')
  })

  test('web domains also need the TXT token', async () => {
    const w = await setup()
    const add = await api('POST', '/servers/smp00001/network/domains', { cookie: w.cookie, body: { domain: 'map.example.net', kind: 'web', port: 25565 } })
    const txt = add.data.records.find((r: any) => r.type === 'TXT')
    expect(txt.name).toBe('_imperium.map.example.net')
    expect(txt.value).toMatch(/^imperium-verify=[a-z0-9]+$/)
    useResolver(fake({ resolve4: { 'map.example.net': ['10.0.0.1'] } }))
    const fail = await api('POST', `/servers/smp00001/network/domains/${add.data.id}/verify`, { cookie: w.cookie })
    expect(fail.data.status).toBe('failed')
    expect(fail.data.error).toContain('TXT')
    useResolver(fake({ resolve4: { 'map.example.net': ['10.0.0.1'] }, resolveTxt: { '_imperium.map.example.net': [[txt.value.slice(0, 5), txt.value.slice(5)]] } }))
    expect((await api('POST', `/servers/smp00001/network/domains/${add.data.id}/verify`, { cookie: w.cookie })).data.status).toBe('active')
  })

  test('validation, ownership, limit and delete', async () => {
    const w = await setup()
    process.env.DOMAIN_ZONES = 'imperium.gg'
    expect((await api('POST', '/servers/smp00001/network/domains', { cookie: w.cookie, body: { domain: 'nodots', port: 25565 } })).status).toBe(422)
    expect((await api('POST', '/servers/smp00001/network/domains', { cookie: w.cookie, body: { domain: 'x.example.net', port: 25567 } })).data.error.field).toBe('port')
    expect((await api('POST', '/servers/smp00001/network/domains', { cookie: w.cookie, body: { domain: 'x.imperium.gg', port: 25565 } })).status).toBe(422)
    expect((await api('POST', '/servers/smp00001/network/domains', { cookie: w.cookie, body: { domain: 'x.example.net', kind: 'ftp', port: 25565 } })).status).toBe(422)
    for (const d of ['a', 'b', 'c']) expect((await api('POST', '/servers/smp00001/network/domains', { cookie: w.cookie, body: { domain: `${d}.example.net`, port: 25565 } })).status).toBe(201)
    expect((await api('POST', '/servers/smp00001/network/domains', { cookie: w.cookie, body: { domain: 'd.example.net', port: 25565 } })).status).toBe(409)
    const [d] = await sql`select id::text from custom_domains limit 1`
    expect((await api('DELETE', `/servers/smp00001/network/domains/${d.id}`, { cookie: w.cookie })).status).toBe(204)
    expect((await api('POST', '/servers/smp00001/network/domains', { cookie: w.cookie, body: { domain: 'b.example.net', port: 25565 } })).status).toBe(409)
    expect((await api('DELETE', `/servers/smp00001/network/domains/${d.id}`, { cookie: w.cookie })).status).toBe(404)
  })

  test('needs network.domains', async () => {
    const w = await setup()
    const m = await member(w.server.id, ['network.read', 'network.ports'])
    expect((await api('POST', '/servers/smp00001/network/domains', { cookie: m.cookie, body: { domain: 'a.example.net', port: 25565 } })).status).toBe(403)
    expect((await api('PUT', '/servers/smp00001/network/subdomain', { cookie: m.cookie, body: { name: 'abc' } })).status).toBe(403)
  })
})
