import { describe, expect, test } from 'bun:test'
import { hash } from '../src/lib/crypto'
import { sql } from '../src/lib/db'
import { api, calls, signIn, user, world } from './helpers'

async function setup() {
  const w = await world()
  await sql`insert into allocations (node_id, ip, port) values (${w.node}, '10.0.0.1', 25566), (${w.node}, '10.0.0.1', 25567)`
  await sql`insert into panel_settings (key, value) values ('creation', '"anyone"'::jsonb)`
  return { ...w, body: { name: 'New One', template: w.template, node: w.node, memory: 1024, disk: 2048, cpu: 100 } }
}

const count = async () => (await sql`select count(*)::int as n from servers`)[0].n as number

describe('people making their own server', () => {
  test('can not make one without limits', async () => {
    const w = await setup()
    for (const [field, value] of [['memory', 0], ['disk', 0], ['cpu', 0], ['swap', -1]] as const) {
      const r = await api('POST', '/servers', { cookie: w.cookie, body: { ...w.body, [field]: value } })
      expect(r.status, field).toBe(422)
      expect(r.data.error.field).toBe(field)
    }
    expect(await count()).toBe(1)
    expect(calls).toHaveLength(0)
  })

  test('get one core when they do not say', async () => {
    const w = await setup()
    const { cpu: _, ...body } = w.body
    expect((await api('POST', '/servers', { cookie: w.cookie, body })).status).toBe(201)
    expect((await sql`select cpu_pct from servers where name = 'New One'`)[0].cpu_pct).toBe(100)
  })

  test('admins still can', async () => {
    const w = await setup()
    const a = await user({ username: 'root', admin: true })
    expect((await api('POST', '/servers', { cookie: await signIn(a.id), body: { ...w.body, memory: 0, disk: 0, cpu: 0, swap: -1 } })).status).toBe(201)
  })
})

describe('API keys', () => {
  const key = async (userId: string, prefix: string, scopes: string[]) => {
    await sql`insert into api_keys (user_id, name, prefix, secret_hash, scopes) values (${userId}, 'key', ${prefix}, ${hash('s3cret')}, ${sql.array(scopes, 'TEXT')})`
    return { authorization: `Bearer ${prefix}.s3cret` }
  }

  test('need the servers scope to make one', async () => {
    const w = await setup()
    const a = await user({ username: 'root', admin: true })
    expect((await api('POST', '/servers', { headers: await key(a.id, 'imp_read', ['console.read']), body: w.body })).status).toBe(403)
    expect((await api('POST', '/servers', { headers: await key(a.id, 'imp_make', ['admin.servers']), body: w.body })).status).toBe(201)
  })

  test('only list every server with a scope that reads servers', async () => {
    await setup()
    const a = await user({ username: 'root', admin: true })
    expect((await api('GET', '/servers?all=1', { headers: await key(a.id, 'imp_files', ['files.read']) })).data).toHaveLength(0)
    expect((await api('GET', '/servers?all=1', { headers: await key(a.id, 'imp_read', ['console.read']) })).data).toHaveLength(1)
  })
})
