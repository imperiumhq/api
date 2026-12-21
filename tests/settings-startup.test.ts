import { describe, expect, test } from 'bun:test'
import { sql } from '../src/lib/db'
import { api, calls, signIn, user, world } from './helpers'

async function member(serverId: string, permissions: string[]) {
  const u = await user()
  await sql`insert into server_members (server_id, user_id, permissions) values (${serverId}, ${u.id}, ${permissions})`
  return { ...u, cookie: await signIn(u.id) }
}

async function setup() {
  const w = await world()
  await sql`update templates set images = ${[{ label: 'Java 21', image: 'ghcr.io/imperiumhq/java:21' }, { label: 'Java 17', image: 'ghcr.io/imperiumhq/java:17' }]}, install_image = 'ghcr.io/imperiumhq/installer', install_script = 'echo hi', config_startup = ${{ done: ')! For help, type ' }} where id = ${w.template}`
  await sql`insert into template_variables (template_id, env, name, default_value, rules, user_viewable, user_editable, sort) values
    (${w.template}, 'SERVER_JARFILE', 'Server jar', 'server.jar', 'required|regex:/^([\\w\\d._-]+)(\\.jar)$/', true, true, 1),
    (${w.template}, 'MAX_PLAYERS', 'Max players', '20', 'required|integer|between:1,500', true, true, 2),
    (${w.template}, 'BUILD_TYPE', 'Build', 'paper', 'required|in:paper,purpur', true, false, 3),
    (${w.template}, 'SECRET_THING', 'Hidden', 'abc', 'nullable|string', false, false, 4)`
  return w
}

describe('GET /startup', () => {
  test('shows the command, images and only viewable variables', async () => {
    const w = await setup()
    const r = await api('GET', '/servers/smp00001/startup', { cookie: w.cookie })
    expect(r.status).toBe(200)
    expect(r.data.startup).toBe('java -jar server.jar')
    expect(r.data.image).toBe('ghcr.io/imperiumhq/java:21')
    expect(r.data.images.length).toBe(2)
    expect(r.data.images).toContainEqual({ label: 'Java 21', image: 'ghcr.io/imperiumhq/java:21' })
    expect(r.data.images).toContainEqual({ label: 'Java 17', image: 'ghcr.io/imperiumhq/java:17' })
    expect(r.data.variables.map((v: any) => v.env)).toEqual(['SERVER_JARFILE', 'MAX_PLAYERS', 'BUILD_TYPE'])
    expect(r.data.variables[2].editable).toBe(false)
    expect(r.data.variables[0]).toMatchObject({ value: 'server.jar', default: 'server.jar', required: true, editable: true })
  })

  test('needs startup.read', async () => {
    const w = await setup()
    const m = await member(w.server.id, ['console.read'])
    expect((await api('GET', '/servers/smp00001/startup', { cookie: m.cookie })).status).toBe(403)
  })
})

describe('PUT /startup/variables', () => {
  test('validates, saves and pushes the full spec to the daemon', async () => {
    const w = await setup()
    const r = await api('PUT', '/servers/smp00001/startup/variables', { cookie: w.cookie, body: { variables: { SERVER_JARFILE: 'paper.jar', MAX_PLAYERS: 64 } } })
    expect(r.status).toBe(200)
    expect(r.data.variables.find((v: any) => v.env === 'MAX_PLAYERS').value).toBe('64')
    const put = calls.find((c) => c.method === 'PUT' && c.path === `/api/servers/${w.server.uuid}`)!
    const spec = put.body as any
    expect(spec.uuid).toBe(w.server.uuid)
    expect(spec.env).toEqual({ SERVER_JARFILE: 'paper.jar', MAX_PLAYERS: '64', BUILD_TYPE: 'paper', SECRET_THING: 'abc' })
    expect(spec.limits).toEqual({ memory_mb: 8192, cpu_percent: 0, disk_mb: 51200, swap_mb: 0, io_weight: 500, threads: null, oom_killer: false, pids: null })
    expect(spec.ports).toEqual([{ ip: '10.0.0.1', port: 25565, protocol: 'both' }])
    expect(spec.stop).toEqual({ method: { type: 'command', value: 'stop' }, timeout_secs: 30 })
    expect(spec.install).toEqual({ image: 'ghcr.io/imperiumhq/installer', entrypoint: 'sh', script: 'echo hi' })
    expect(spec.egg.done).toEqual([')! For help, type '])
  })

  test('rejects bad values with the field', async () => {
    const w = await setup()
    const bad = await api('PUT', '/servers/smp00001/startup/variables', { cookie: w.cookie, body: { variables: { SERVER_JARFILE: 'paper.zip' } } })
    expect(bad.status).toBe(422)
    expect(bad.data.error.field).toBe('variables.SERVER_JARFILE')
    const many = await api('PUT', '/servers/smp00001/startup/variables', { cookie: w.cookie, body: { variables: { MAX_PLAYERS: '9000' } } })
    expect(many.data.error.message).toBe('Max players must be between 1 and 500.')
    const empty = await api('PUT', '/servers/smp00001/startup/variables', { cookie: w.cookie, body: { variables: { MAX_PLAYERS: '' } } })
    expect(empty.data.error.message).toBe('Max players is required.')
    expect((await api('PUT', '/servers/smp00001/startup/variables', { cookie: w.cookie, body: { variables: { NOPE: 'x' } } })).status).toBe(422)
    expect((await api('PUT', '/servers/smp00001/startup/variables', { cookie: w.cookie, body: { variables: { SECRET_THING: 'x' } } })).status).toBe(422)
    expect((await api('PUT', '/servers/smp00001/startup/variables', { cookie: w.cookie, body: {} })).status).toBe(422)
    expect(calls.length).toBe(0)
  })

  test('refuses variables that are not editable', async () => {
    const w = await setup()
    const r = await api('PUT', '/servers/smp00001/startup/variables', { cookie: w.cookie, body: { variables: { BUILD_TYPE: 'purpur' } } })
    expect(r.status).toBe(403)
    expect((await sql`select 1 from server_variables`).length).toBe(0)
  })

  test('a daemon failure rolls the change back', async () => {
    const w = await setup()
    const { reply } = await import('./helpers')
    const { ApiError } = await import('../src/lib/http')
    reply('PUT /api/servers/.*', () => {
      throw new ApiError(502, 'daemon_error', 'nope')
    })
    const r = await api('PUT', '/servers/smp00001/startup/variables', { cookie: w.cookie, body: { variables: { MAX_PLAYERS: '30' } } })
    expect(r.status).toBe(502)
    expect((await sql`select 1 from server_variables`).length).toBe(0)
  })

  test('needs startup.write', async () => {
    const w = await setup()
    const m = await member(w.server.id, ['startup.read'])
    expect((await api('PUT', '/servers/smp00001/startup/variables', { cookie: m.cookie, body: { variables: { MAX_PLAYERS: '30' } } })).status).toBe(403)
  })
})

describe('PUT /startup/image', () => {
  test('must be one of the template images', async () => {
    const w = await setup()
    const r = await api('PUT', '/servers/smp00001/startup/image', { cookie: w.cookie, body: { image: 'ghcr.io/imperiumhq/java:17' } })
    expect(r.status).toBe(200)
    const [s] = await sql`select image from servers`
    expect(s.image).toBe('ghcr.io/imperiumhq/java:17')
    expect((calls.at(-1)!.body as any).image).toBe('ghcr.io/imperiumhq/java:17')
    expect((await api('PUT', '/servers/smp00001/startup/image', { cookie: w.cookie, body: { image: 'Java 21' } })).data.image).toBe('ghcr.io/imperiumhq/java:21')
    const bad = await api('PUT', '/servers/smp00001/startup/image', { cookie: w.cookie, body: { image: 'evil/miner:latest' } })
    expect(bad.status).toBe(422)
  })

  test('needs startup.image', async () => {
    const w = await setup()
    const m = await member(w.server.id, ['startup.read', 'startup.write'])
    expect((await api('PUT', '/servers/smp00001/startup/image', { cookie: m.cookie, body: { image: 'Java 17' } })).status).toBe(403)
  })
})
