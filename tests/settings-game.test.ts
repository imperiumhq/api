import { describe, expect, test } from 'bun:test'
import { sql } from '../src/lib/db'
import { ApiError } from '../src/lib/http'
import { settledWork } from '../src/lib/work'
import { api, calls, reply, signIn, user, world } from './helpers'

async function member(serverId: string, permissions: string[]) {
  const u = await user()
  await sql`insert into server_members (server_id, user_id, permissions) values (${serverId}, ${u.id}, ${permissions})`
  return { ...u, cookie: await signIn(u.id) }
}

async function rustTemplate() {
  const [t] = await sql`insert into templates (game, software, name, startup, images, install_image, install_script) values ('rust', 'oxide', 'Rust Oxide', './RustDedicated', ${[{ label: 'rust', image: 'ghcr.io/imperiumhq/steamcmd:debian' }]}, 'ghcr.io/imperiumhq/installer', 'steamcmd') returning id::text`
  return t.id as string
}

const paths = () => calls.map((c) => `${c.method} ${c.path}`)

describe('POST /game', () => {
  test('backs up, wipes, switches the template and reinstalls', async () => {
    const w = await world()
    await sql`update servers set backup_limit = 3 where id = ${w.server.id}`
    const [v] = await sql`insert into template_variables (template_id, env, name) values (${w.template}, 'OLD', 'Old') returning id`
    await sql`insert into server_variables (server_id, variable_id, value) values (${w.server.id}, ${v.id}, 'x')`
    const tpl = await rustTemplate()
    reply('GET /api/servers/[^/]+', { state: 'offline' })
    reply('POST /api/servers/.*/backup', { id: 'bk-1', bytes: 1234 })
    reply('GET /api/servers/.*/backups', [{ id: 'bk-1', bytes: 1234 }])
    reply('GET /api/servers/.*/files/list-directory', [{ name: 'world', kind: 'directory' }, { name: 'server.jar', kind: 'file' }])
    const r = await api('POST', '/servers/smp00001/game', { cookie: w.cookie, body: { template: tpl, keepFiles: false, backupFirst: true } })
    expect(r.status).toBe(202)
    expect(r.data).toMatchObject({ state: 'running', status: 'installing', game: 'rust', software: 'oxide' })
    await settledWork()
    const u = w.server.uuid
    expect(paths().filter((p) => p !== `GET /api/servers/${u}`)).toEqual([`POST /api/servers/${u}/backup`, `GET /api/servers/${u}/backups`, `GET /api/servers/${u}/files/list-directory`, `POST /api/servers/${u}/files/delete`, `PUT /api/servers/${u}`, `POST /api/servers/${u}/reinstall`])
    const wipe = calls.findIndex((c) => c.path.endsWith('/files/delete'))
    expect(calls[wipe - 1]!.path).toBe(`/api/servers/${u}`)
    expect(calls[wipe]!.body).toEqual({ root: '/', files: ['world', 'server.jar'], trash: true, offline: true, spare: 20 * 1024 ** 3 })
    const spec = calls.find((c) => c.method === 'PUT')!.body as any
    expect(spec.startup).toBe('./RustDedicated')
    expect(spec.image).toBe('ghcr.io/imperiumhq/steamcmd:debian')
    const [s] = await sql`select game, software, template_id::text, status from servers`
    expect(s).toEqual({ game: 'rust', software: 'oxide', template_id: tpl, status: 'installing' })
    expect((await sql`select 1 from server_variables`).length).toBe(0)
    const [b] = await sql`select name, daemon_id from backups`
    expect(b).toEqual({ name: 'Before switching to Rust Oxide', daemon_id: 'bk-1' })
  })

  test('keepFiles and no backup skip those steps', async () => {
    const w = await world()
    const tpl = await rustTemplate()
    const r = await api('POST', '/servers/smp00001/game', { cookie: w.cookie, body: { template: tpl, keepFiles: true, backupFirst: false } })
    expect(r.status).toBe(202)
    await settledWork()
    expect(paths().filter((p) => p.includes('backup') || p.includes('files'))).toEqual([])
  })

  test('a version is set on the template that has one, and refused on one that has none', async () => {
    const w = await world()
    await sql`update servers set version = '1.21.4'`
    const tpl = await rustTemplate()
    const swap = (version?: string) => api('POST', '/servers/smp00001/game', { cookie: w.cookie, body: { template: tpl, keepFiles: true, backupFirst: false, version } })
    const refused = await swap('1.0')
    expect([refused.status, refused.data.error.code]).toEqual([422, 'no_version_variable'])
    expect(await sql`select 1 from server_work`).toHaveLength(0)
    const [v] = await sql`insert into template_variables (template_id, env, name, default_value, rules) values (${tpl}, 'GAME_VERSION', 'Version', 'release', 'required|string|max:8') returning id::text`
    const [build] = await sql`insert into template_variables (template_id, env, name, default_value) values (${tpl}, 'BUILD_NUMBER', 'Build', '7') returning id::text`
    expect((await swap('a version')).status).toBe(422)
    expect((await swap('longer-than-eight')).status).toBe(422)
    expect((await swap('2.5')).status).toBe(202)
    await settledWork()
    expect((await sql`select version from servers`)[0].version).toBe('2.5')
    expect(await sql`select variable_id::text as id, value from server_variables order by variable_id`).toEqual([{ id: v.id, value: '2.5' }, { id: build.id, value: 'latest' }])
    expect(JSON.stringify(calls.find((x) => x.method === 'PUT')!.body)).toContain('"GAME_VERSION":"2.5"')
  })

  test('without a version the server shows the one its new template picks', async () => {
    const w = await world()
    await sql`update servers set version = '1.21.4'`
    const tpl = await rustTemplate()
    await api('POST', '/servers/smp00001/game', { cookie: w.cookie, body: { template: tpl, keepFiles: true, backupFirst: false } })
    await settledWork()
    expect((await sql`select version from servers`)[0].version).toBe('')
  })

  test('refuses while running, while installing, and bad templates', async () => {
    const w = await world()
    const tpl = await rustTemplate()
    reply('GET /api/servers/[^/]+', { state: 'running' })
    const r = await api('POST', '/servers/smp00001/game', { cookie: w.cookie, body: { template: tpl, backupFirst: false } })
    expect(r.status).toBe(409)
    expect(r.data.error.message).toContain('Stop the server')
    expect((await api('POST', '/servers/smp00001/game', { cookie: w.cookie, body: { template: '99999' } })).status).toBe(422)
    expect((await api('POST', '/servers/smp00001/game', { cookie: w.cookie, body: {} })).status).toBe(422)
    expect((await api('POST', '/servers/smp00001/game', { cookie: w.cookie, body: { template: tpl, keepFiles: 'yes' } })).status).toBe(422)
    await sql`update servers set status = 'installing'`
    expect((await api('POST', '/servers/smp00001/game', { cookie: w.cookie, body: { template: tpl } })).status).toBe(409)
  })

  test('backup first needs room for a backup', async () => {
    const w = await world()
    const tpl = await rustTemplate()
    expect((await api('POST', '/servers/smp00001/game', { cookie: w.cookie, body: { template: tpl } })).status).toBe(409)
  })

  test('a failed reinstall marks the server', async () => {
    const w = await world()
    const tpl = await rustTemplate()
    reply('POST /api/servers/.*/reinstall', () => {
      throw new ApiError(502, 'daemon_error', 'the server has no install script')
    })
    expect((await api('POST', '/servers/smp00001/game', { cookie: w.cookie, body: { template: tpl, keepFiles: true, backupFirst: false } })).status).toBe(202)
    await settledWork()
    expect((await sql`select status from servers`)[0].status).toBe('reinstall_failed')
    const { data } = await api('GET', '/servers/smp00001/tasks', { cookie: w.cookie })
    expect(data.items[0]).toMatchObject({ kind: 'game', state: 'failed', error: 'the server has no install script' })
    expect((await sql`select title from notifications`)[0].title).toBe('The game switch failed on Survival SMP')
  })

  test('needs settings.game', async () => {
    const w = await world()
    const tpl = await rustTemplate()
    const m = await member(w.server.id, ['settings.reinstall'])
    expect((await api('POST', '/servers/smp00001/game', { cookie: m.cookie, body: { template: tpl } })).status).toBe(403)
  })
})

async function splitWorld() {
  const w = await world()
  await sql`update servers set cpu_pct = 400, database_limit = 4, backup_limit = 10, port_limit = 3 where id = ${w.server.id}`
  await sql`insert into allocations (node_id, ip, port) values (${w.node}, '10.0.0.1', 25570), (${w.node}, '10.0.0.1', 25571)`
  return w
}

describe('split', () => {
  test('carves a child out of the parent in one go', async () => {
    const w = await splitWorld()
    const r = await api('POST', '/servers/smp00001/split', { cookie: w.cookie, body: { name: 'Event world', memoryMiB: 2048, diskMiB: 10240, cpuPct: 100, databases: 1, backups: 2, ports: 1 } })
    expect(r.status).toBe(201)
    expect(r.data.child.limits).toEqual({ memoryMiB: 2048, diskMiB: 10240, cpuPct: 100, databases: 1, backups: 2, ports: 1 })
    expect(r.data.parent).toEqual({ memoryMiB: 6144, diskMiB: 40960, cpuPct: 300, databases: 3, backups: 8, ports: 2 })
    const create = calls.find((c) => c.method === 'POST' && c.path === '/api/servers')!
    expect((create.body as any).limits).toMatchObject({ memory_mb: 2048, cpu_percent: 100, disk_mb: 10240 })
    expect((create.body as any).ports).toEqual([{ ip: '10.0.0.1', port: 25570, protocol: 'both' }])
    const update = calls.find((c) => c.method === 'PUT')!
    expect((update.body as any).limits.memory_mb).toBe(6144)
    const [child] = await sql`select parent_id::text, status, owner_id::text from servers where short_id = ${r.data.child.id}`
    expect(child).toEqual({ parent_id: w.server.id, status: 'installing', owner_id: w.owner.id })
  })

  test('the parent keeps its minimums', async () => {
    const w = await splitWorld()
    const post = (body: Record<string, unknown>) => api('POST', '/servers/smp00001/split', { cookie: w.cookie, body: { name: 'Child', memoryMiB: 1024, diskMiB: 2048, cpuPct: 100, ...body } })
    expect((await post({ memoryMiB: 8000 })).data.error.field).toBe('memoryMiB')
    expect((await post({ memoryMiB: 256 })).data.error.field).toBe('memoryMiB')
    expect((await post({ diskMiB: 51000 })).data.error.field).toBe('diskMiB')
    expect((await post({ diskMiB: 512 })).data.error.field).toBe('diskMiB')
    expect((await post({ cpuPct: 375 })).data.error.field).toBe('cpuPct')
    expect((await post({ cpuPct: 10 })).data.error.field).toBe('cpuPct')
    expect((await post({ databases: 5 })).data.error.field).toBe('databases')
    expect((await post({ ports: 4 })).data.error.field).toBe('ports')
    expect((await post({ name: 'x' })).status).toBe(422)
    expect(calls.length).toBe(0)
    expect((await sql`select count(*)::int as n from servers`)[0].n).toBe(1)
  })

  test('resources in use stay with the parent', async () => {
    const w = await splitWorld()
    await sql`update servers set backup_limit = 2 where id = ${w.server.id}`
    await sql`insert into backups (server_id, name) values (${w.server.id}, 'a'), (${w.server.id}, 'b')`
    await sql`insert into backups (server_id, name, ok, source) values (${w.server.id}, 'nightly', true, 'schedule'), (${w.server.id}, 'broken', false, 'manual')`
    const r = await api('POST', '/servers/smp00001/split', { cookie: w.cookie, body: { name: 'Child', memoryMiB: 1024, diskMiB: 2048, cpuPct: 100, backups: 1 } })
    expect(r.status).toBe(422)
    expect(r.data.error.message).toContain('uses 2 of its 2 backups')
  })

  test('a daemon failure leaves nothing behind', async () => {
    const w = await splitWorld()
    reply('POST /api/servers', () => {
      throw new ApiError(503, 'node_offline', 'The node is not answering right now.')
    })
    const r = await api('POST', '/servers/smp00001/split', { cookie: w.cookie, body: { name: 'Child', memoryMiB: 1024, diskMiB: 2048, cpuPct: 100 } })
    expect(r.status).toBe(503)
    expect((await sql`select count(*)::int as n from servers`)[0].n).toBe(1)
    expect((await sql`select memory_mib from servers`)[0].memory_mib).toBe(8192)
    expect((await sql`select count(*)::int as n from allocations where server_id is not null`)[0].n).toBe(1)
  })

  test('split children cannot split again, and delete gives resources back', async () => {
    const w = await splitWorld()
    const r = await api('POST', '/servers/smp00001/split', { cookie: w.cookie, body: { name: 'Child', memoryMiB: 1024, diskMiB: 2048, cpuPct: 100, databases: 2 } })
    const child = r.data.child.id
    expect((await api('POST', `/servers/${child}/split`, { cookie: w.cookie, body: { name: 'Grandchild', memoryMiB: 512, diskMiB: 1024 } })).status).toBe(409)
    calls.length = 0
    await sql`insert into subdomains (server_id, name, zone, state, cf_zone, record_ids) select id, 'lobby', 'example.org', 'live', 'z1', '{r1}' from servers where short_id = ${child}`
    const del = await api('DELETE', `/servers/smp00001/split/${child}`, { cookie: w.cookie })
    expect(await sql`select record_id from dns_removals`).toEqual([{ record_id: 'r1' }])
    expect(del.status).toBe(200)
    expect(del.data.parent).toEqual({ memoryMiB: 8192, diskMiB: 51200, cpuPct: 400, databases: 4, backups: 10, ports: 3 })
    expect(paths()).toEqual([`DELETE /api/servers/${r.data.child.uuid}`, `PUT /api/servers/${w.server.uuid}`])
    expect((await sql`select count(*)::int as n from servers`)[0].n).toBe(1)
    expect((await sql`select count(*)::int as n from allocations where server_id is not null`)[0].n).toBe(1)
    expect((await api('DELETE', `/servers/smp00001/split/${child}`, { cookie: w.cookie })).status).toBe(404)
    expect((await api('DELETE', '/servers/smp00001/split/smp00001', { cookie: w.cookie })).status).toBe(404)
  })

  test('needs settings.split', async () => {
    const w = await splitWorld()
    const m = await member(w.server.id, ['settings.game'])
    expect((await api('POST', '/servers/smp00001/split', { cookie: m.cookie, body: { name: 'Child', memoryMiB: 1024, diskMiB: 2048 } })).status).toBe(403)
    expect((await api('DELETE', '/servers/smp00001/split/abc', { cookie: m.cookie })).status).toBe(403)
  })
})
