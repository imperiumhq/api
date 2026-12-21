import { afterAll, beforeEach, expect, test } from 'bun:test'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DEMO_MODE = '1'
process.env.DATA_DIR = await mkdtemp(join(tmpdir(), 'imperium-demo-'))

const { api } = await import('./helpers')
const { routes } = await import('../contract/routes')
const { useDaemon } = await import('../src/daemon/client')
const { allowlist, keyOf } = await import('../src/demo/allowlist')
const { fakeDaemon, forget } = await import('../src/demo/daemon')
const { FAKE_MARK } = await import('../src/demo/guard')
const { blockOutbound } = await import('../src/demo')
const { resetDemo } = await import('../src/demo/seed')
const { sql } = await import('../src/lib/db')
const { resetLimits } = await import('../src/lib/ratelimit')

useDaemon(() => fakeDaemon())

let cookie = ''
let smp = ''

afterAll(async () => {
  for (const t of ['sessions', 'activity', 'audit_log']) await sql.unsafe(`drop trigger if exists demo_drop_ip on ${t}`)
})

beforeEach(async () => {
  forget()
  resetLimits()
  await resetDemo()
  const res = await api('POST', '/demo/enter')
  cookie = (res.headers.get('set-cookie') ?? '').split(';')[0]!
  const [s] = await sql`select short_id from servers where name = 'Survival SMP'`
  smp = s.short_id
})

const fill = (path: string, ids: Record<string, string>) => path.replace(/:([a-z]+)/g, (_, k: string) => ids[k] ?? '1').replace('*', 'notes')

async function ids() {
  const [demo] = await sql`select id::text from users where username = 'demo'`
  const [other] = await sql`select id::text from users where username = 'alex'`
  const [node] = await sql`select id::text from nodes order by id limit 1`
  const [player] = await sql`select p.id::text from game_players p join servers s on s.id = p.server_id where s.short_id = ${smp} limit 1`
  const [backup] = await sql`select b.id::text from backups b join servers s on s.id = b.server_id where s.short_id = ${smp} limit 1`
  const [schedule] = await sql`select c.id::text from schedules c join servers s on s.id = c.server_id where s.short_id = ${smp} limit 1`
  return { id: smp, user: other.id, demoUser: demo.id, node: node.id, player: player.id, backup: backup.id, schedule: schedule.id, provider: 'oidc' }
}

test('the seed builds the demo org and running it again gives the same shape', async () => {
  const count = async () => {
    const [r] = await sql`select (select count(*) from servers)::int as servers, (select count(*) from nodes)::int as nodes, (select count(*) from users)::int as users,
      (select count(*) from plugins where enabled)::int as plugins, (select count(*) from game_players)::int as players, (select count(*) from backups)::int as backups, (select count(*) from schedules)::int as schedules`
    return r
  }
  const first = await count()
  const shortIds = (await sql`select short_id from servers order by short_id`).map((r: { short_id: string }) => r.short_id)
  expect(first.servers).toBe(12)
  expect(first.nodes).toBe(4)
  expect(first.plugins).toBe(2)
  expect(first.players).toBeGreaterThan(100)
  await resetDemo()
  expect(await count()).toEqual(first)
  expect((await sql`select short_id from servers order by short_id`).map((r: { short_id: string }) => r.short_id)).toEqual(shortIds)
  const games = (await sql`select distinct game from servers order by game`).map((r: { game: string }) => r.game)
  expect(games).toEqual(['fivem', 'gmod', 'minecraft', 'rust'])
})

test('the demo info is public and the demo account can sign in', async () => {
  const info = await api('GET', '/demo')
  expect(info.status).toBe(200)
  expect(info.data.username).toBe('demo')
  expect(Date.parse(info.data.nextResetAt)).toBeGreaterThan(Date.now())
  expect(cookie).toStartWith('imperium_session=')
  const login = await api('POST', '/auth/login', { body: { login: 'demo', password: info.data.password } })
  expect(login.status).toBe(200)
  expect((await api('GET', '/me', { cookie })).data.admin).toBe(true)
})

test('every route outside the allowlist is refused as read-only', async () => {
  const p = await ids()
  const refused: string[] = []
  for (const r of routes) {
    const key = keyOf(r)
    if (allowlist[key] || r.path.startsWith('/demo')) continue
    resetLimits()
    const res = await api(r.method, fill(r.path, p), { cookie, body: r.method === 'GET' || r.method === 'DELETE' ? undefined : {} })
    if (res.status !== 403 || res.data?.error?.code !== 'demo_read_only') refused.push(`${key} gave ${res.status}`)
    else expect(res.data.error.message).toBe('This is a read-only demo.')
  }
  expect(refused).toEqual([])
  expect((await api('GET', '/no-such-thing', { cookie })).data.error.code).toBe('demo_read_only')
})

test('anonymous visitors are refused too', async () => {
  for (const [m, path] of [['POST', '/auth/register'], ['POST', '/auth/setup'], ['POST', '/auth/forgot'], ['POST', '/daemon/enrol'], ['GET', '/scim/v2/Users'], ['POST', '/hooks/github/1']] as const) {
    const res = await api(m, path, { body: {} })
    expect(res.data?.error?.code, `${m} ${path}`).toBe('demo_read_only')
  }
})

test('the demo never offers the first-run setup', async () => {
  expect((await api('GET', '/auth/methods')).data.setup).toBe(false)
  for (const [m, body] of [['GET', undefined], ['PUT', { state: 'finished' }]] as const) expect((await api(m, '/admin/setup', { cookie, body })).data.error.code).toBe('demo_read_only')
})

test('harmless writes work and reach no daemon', async () => {
  expect((await api('PATCH', `/servers/${smp}/settings`, { cookie, body: { name: 'My SMP' } })).status).toBe(200)
  const stats = await api('GET', `/servers/${smp}/stats`, { cookie })
  expect(stats.data.cpuPct).toBeGreaterThan(0)
  expect(stats.data.power).toBe('running')
  const power = await api('POST', `/servers/${smp}/power`, { cookie, body: { signal: 'restart' } })
  expect(power.status).toBe(200)
  const sched = await api('POST', `/servers/${smp}/schedules`, { cookie, body: { name: 'Demo', cron: '0 * * * *', steps: [{ action: 'command', payload: 'say hi' }] } })
  expect(sched.status).toBe(201)
  expect((await api('POST', `/servers/${smp}/command`, { cookie, body: { command: 'list' } })).status).toBe(200)
  const logs = await api('GET', `/servers/${smp}/logs?lines=5`, { cookie })
  expect(logs.data.lines.join('\n')).toContain('list')
  expect((await api('GET', `/servers/${smp}/stats`, { cookie })).data.power).toBe('stopping')
})

test('allowed routes still refuse the dangerous parts', async () => {
  const p = await ids()
  const deny = async (m: string, path: string, body?: unknown) => {
    const res = await api(m, path, { cookie, body })
    expect(res.data?.error?.code, `${m} ${path}`).toBe('demo_read_only')
  }
  await deny('PATCH', `/admin/users/${p.demoUser}`, { name: 'x' })
  await deny('PUT', `/admin/users/${p.demoUser}/role`, { role: null })
  await deny('PATCH', `/admin/users/${p.user}`, { email: 'x@example.com' })
  await deny('PATCH', `/admin/users/${p.user}`, { admin: true })
  await deny('PATCH', `/servers/${smp}/settings`, { icon: 'https://example.com/a.png' })
  await deny('POST', '/admin/plugins/acme.player-notes/enable')
  await deny('POST', '/admin/plugins/acme.player-notes/disable')
  await deny('POST', '/admin/plugins/acme.midnight/disable')
  await deny('PUT', '/admin/plugins/acme.midnight/default', { default: true })
  await deny('PUT', '/admin/plugins/acme.player-notes/settings', {})
  await deny('POST', '/plugins/acme.other/rpc', { method: 'settings.get' })
  await deny('POST', `/servers/${smp}/power`, { signal: 'start', extra: 1 })
  for (const extra of [{ owner: p.user }, { startup: 'sh' }, { allocation: '1' }, { allocations: ['1'] }, { threads: '0' }, { ioWeight: 100 }, { oomKiller: true }, { start: true }, { databases: 5 }])
    await deny('POST', '/servers', { name: 'Demo', template: '1', node: '1', memory: 1024, disk: 1024, ...extra })
  expect((await api('PATCH', `/admin/users/${p.user}`, { cookie, body: { name: 'Alex R.' } })).status).toBe(200)
})

test('the sign-in look and its images cannot be changed', async () => {
  for (const [m, path, body] of [
    ['PUT', '/admin/branding/login', { style: 'console' }],
    ['PUT', '/admin/branding', { name: 'Hacked' }],
    ['DELETE', '/admin/branding/background', undefined],
    ['PATCH', `/admin/servers/${smp}`, { public: true }],
  ] as const) {
    const res = await api(m, path, { cookie, body })
    expect(res.data?.error?.code, `${m} ${path}`).toBe('demo_read_only')
  }
  const { app } = await import('./helpers')
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 1, 0, 0, 0, 1, 0, 8, 2, 0, 0, 0, 0, 0, 0, 0])
  const up = await app.request('/api/admin/branding/background', { method: 'PUT', headers: { cookie, 'content-type': 'image/png' }, body: png })
  expect(((await up.json()) as { error: { code: string } }).error.code).toBe('demo_read_only')
  expect((await api('GET', '/branding')).data.login.style).toBe('centered')
  expect((await sql`select count(*)::int as n from branding_assets`)[0].n).toBe(0)
})

test('the personalization policy cannot be changed or reset', async () => {
  for (const [m, path, body] of [
    ['PUT', '/admin/customize', { enabled: false }],
    ['PUT', '/admin/customize', { groups: { accent: false }, values: { accent: 'rose' } }],
    ['POST', '/admin/customize/reset', undefined],
  ] as const) {
    const res = await api(m, path, { cookie, body })
    expect(res.data?.error?.code, `${m} ${path}`).toBe('demo_read_only')
  }
  expect((await api('GET', '/admin/customize', { cookie })).status).toBe(200)
  const pub = (await api('GET', '/branding')).data.customize
  expect(pub.enabled).toBe(true)
  expect(pub.version).toBe(0)
  expect(pub.values.accent).toBe('blue')
})

test('big bodies and big file writes are refused', async () => {
  const small = await api('PUT', `/servers/${smp}/files/contents`, { cookie, body: { file: '/server.properties', content: 'motd=hi\n' } })
  expect(small.status).toBe(200)
  const big = await api('PUT', `/servers/${smp}/files/contents`, { cookie, body: { file: '/server.properties', content: 'x'.repeat(5000) } })
  expect(big.status).toBe(422)
  const huge = await api('PATCH', `/servers/${smp}/settings`, { cookie, body: { name: 'x', description: 'y'.repeat(70_000) } })
  expect([413, 422]).toContain(huge.status)
})

test('no response leaks a seeded secret', async () => {
  const p = await ids()
  const plain: string[] = []
  const { open } = await import('../src/lib/crypto')
  for (const r of await sql`select password_enc as v from database_hosts union all select password_enc from server_databases union all select value_enc from server_secrets union all select token_enc from nodes union all select webhook_secret_enc from git_repos union all select secret_enc from import_profiles`) {
    if (r.v) plain.push(await open(new Uint8Array(r.v)))
  }
  expect(plain.length).toBeGreaterThan(5)
  const reads = Object.keys(allowlist).filter((k) => k.startsWith('GET ') && !k.includes('/asset/'))
  for (const k of reads) {
    resetLimits()
    const path = fill(k.slice(4), p)
    const res = await api('GET', path, { cookie })
    const text = JSON.stringify(res.data ?? '')
    expect(text.includes(FAKE_MARK), k).toBe(false)
    for (const s of plain) expect(text.includes(s), k).toBe(false)
  }
  const db = await api('GET', `/servers/${smp}/databases`, { cookie })
  expect(db.data.items[0].password).toBe('••••••••')
})

test('visitor addresses are not stored', async () => {
  await api('POST', '/demo/enter', { headers: { 'x-forwarded-for': '203.0.113.99' } })
  await api('PATCH', `/servers/${smp}/settings`, { cookie, body: { name: 'Renamed' } })
  const [s] = await sql`select count(*)::int as n from sessions where ip is not null`
  const [a] = await sql`select count(*)::int as n from activity where ip is not null and created_at > now() - interval '1 minute'`
  expect(s.n).toBe(0)
  expect(a.n).toBe(0)
})

test('outbound requests are refused', async () => {
  const real = globalThis.fetch
  try {
    blockOutbound()
    expect(fetch('https://example.com')).rejects.toThrow('Outbound requests are turned off in the demo.')
  } finally {
    globalThis.fetch = real
  }
})

test('the plugin platform adds no demo writes', async () => {
  for (const [m, path, body] of [
    ['PUT', `/servers/${smp}/files/bytes`, { file: 'a.bin', data: 'AA==' }],
    ['PUT', `/admin/servers/${smp}/variables`, { variables: { SERVER_JARFILE: 'x.jar' } }],
    ['POST', `/servers/${smp}/files/pull`, { url: 'https://example.com/x.jar' }],
  ] as const) {
    const res = await api(m, path, { cookie, body })
    expect(res.data?.error?.code, `${m} ${path}`).toBe('demo_read_only')
  }
  for (const [method, params] of [
    ['server.settings.set', { server: smp, values: {} }],
    ['files.writeBytes', { server: smp, path: 'a.bin', data: 'AA==' }],
    ['files.delete', { server: smp, paths: ['server.properties'] }],
    ['servers.variables.set', { server: smp, values: { SERVER_JARFILE: 'x.jar' } }],
    ['servers.reinstall', { server: smp }],
  ] as const) {
    const res = await api('POST', '/plugins/acme.player-notes/rpc', { cookie, body: { method, params } })
    expect(res.status, method).toBeGreaterThanOrEqual(400)
    expect(['demo_read_only', 'plugin_permission'], method).toContain(res.data?.error?.code)
  }
  expect((await api('GET', `/servers/${smp}/plugins`, { cookie })).data).toMatchObject({ server: smp, game: 'minecraft', plugins: ['acme.player-notes'] })
})
