import { beforeEach, describe, expect, test } from 'bun:test'
import { seal } from '../src/lib/crypto'
import { sql } from '../src/lib/db'
import { taskTiming } from '../src/daemon/tasks'
import { holdMs } from '../src/routes/files'
import { backupHold } from '../src/routes/backups'
import { waitStep } from '../src/plugins/panel'
import { network, runJob } from '../src/plugins/supervisor'
import { settingHost, validateManifest } from '../src/plugins/sdk/manifest'
import { readActionFields } from '../src/plugins/sdk/server/protocol'
import { api, calls, reply, signIn, user, world } from './helpers'
import { fakeNetwork, manifest, outbound, pkg, upload } from './plugin-kit'

beforeEach(() => {
  taskTiming.pauseMs = 1
  waitStep.ms = 5
  holdMs.request = 20
  backupHold.ms = 20
})

const SERVER = `
const attempt = async (fn) => {
  try { return { ok: true, value: await fn() } } catch (e) { return { ok: false, code: e.code, status: e.status, message: e.message } }
}
export default {
  routes(r) {
    r.post('/call', async (c) => {
      const b = await c.req.json()
      return c.json(await attempt(() => c.panel.call(b.method, b.params ?? {})))
    })
    r.post('/fetch', async (c) => {
      const b = await c.req.json()
      return c.json(await attempt(async () => {
        const res = await c.fetch(b.url, b.init ?? {})
        return { status: res.status, url: res.url, body: await res.text(), location: res.headers.get('location') }
      }))
    })
  },
  jobs: [{ id: 'work', every: '1m', run: async (ctx) => {
    const plan = (await ctx.kv.get('plan')) ?? []
    const results = []
    for (const step of plan) results.push(await attempt(() => ctx.panel.call(step.method, step.params ?? {})))
    await ctx.kv.set('results', results)
  } }],
}
`

const BASE = ['servers.read', 'routes', 'jobs', 'events', 'storage']

async function boss() {
  const u = await user({ username: 'boss', admin: true })
  return { ...u, cookie: await signIn(u.id) }
}

async function install(cookie: string, perms: string[], o: Record<string, unknown> = {}, server = SERVER) {
  const r = await upload(cookie, pkg(manifest({ permissions: perms, server: 'server.js', ...o }), { 'server.js': server }))
  expect(r.status).toBe(201)
  const e = await api('POST', '/admin/plugins/acme.notes/enable', { cookie })
  expect(e.status).toBe(200)
  return e.data
}

async function rustServer(ownerId: string, node: string, vars: [string, string, boolean][] = []) {
  const [tpl] = await sql`insert into templates (game, software, name, startup, images, install_image, install_entry, install_script) values ('rust', 'vanilla', 'Rust', './RustDedicated -batchmode', ${[{ label: 'rust', image: 'ghcr.io/imperiumhq/steam:latest' }]}, 'ghcr.io/imperiumhq/installers:debian', 'bash', ${'#!/bin/bash\nsteamcmd +app_update 258550'}) returning id::text`
  for (const [i, [env, value, editable]] of vars.entries()) await sql`insert into template_variables (template_id, env, name, default_value, user_editable, user_viewable, sort) values (${tpl.id}, ${env}, ${env}, ${value}, ${editable}, ${editable}, ${i})`
  const [alloc] = await sql`insert into allocations (node_id, ip, port) values (${node}, '127.0.0.1', 28015) returning id::text`
  const [srv] = await sql`insert into servers (owner_id, node_id, template_id, allocation_id, name, game, software, memory_mib, disk_mib, startup, image, short_id)
    values (${ownerId}, ${node}, ${tpl.id}, ${alloc.id}, 'Rust main', 'rust', 'vanilla', 8192, 51200, './RustDedicated -batchmode', 'ghcr.io/imperiumhq/steam:latest', 'rust0001') returning id::text, uuid::text, short_id`
  await sql`update allocations set server_id = ${srv.id} where id = ${alloc.id}`
  return { ...srv, template: tpl.id as string, allocation: alloc.id as string }
}

async function setup(perms: string[], o: Record<string, unknown> = { games: ['rust'] }, server = SERVER, vars: [string, string, boolean][] = []) {
  const w = await world()
  const a = await boss()
  const rust = await rustServer(w.owner.id, w.node, vars)
  await install(a.cookie, perms, o, server)
  return { w, a, rust }
}

const call = (cookie: string, method: string, params: Record<string, unknown>) => api('POST', '/plugins/acme.notes/call', { cookie, body: { method, params } })

async function job(plan: { method: string; params?: Record<string, unknown> }[]) {
  await sql`insert into plugin_kv (plugin_id, user_id, key, value) values ('acme.notes', null, 'plan', ${JSON.stringify(plan)}::text::jsonb)
    on conflict (plugin_id, coalesce(user_id, 0), key) do update set value = excluded.value`
  await runJob('acme.notes', 'work')
  const [r] = await sql`select value from plugin_kv where plugin_id = 'acme.notes' and user_id is null and key = 'results'`
  return r.value as { ok: boolean; value?: any; code?: string; message?: string }[]
}

const TASK = '11111111-2222-3333-4444-555555555555'

const later = (kind: string, after: number, end: Record<string, unknown>) => {
  let asked = 0
  reply(`GET /api/servers/.*/tasks/${TASK}`, () => (asked++ < after ? { task: TASK, kind, state: 'running' } : { task: TASK, kind, ...end }))
}

const rpc = (cookie: string, method: string, params: Record<string, unknown>) => api('POST', '/plugins/acme.notes/rpc', { cookie, body: { method, params } })

async function helper(serverId: string, permissions: string[]) {
  const u = await user({ username: 'helper' })
  await sql`insert into server_members (server_id, user_id, permissions) values (${serverId}, ${u.id}, ${sql.array(permissions, 'TEXT')})`
  return signIn(u.id)
}

describe('long work for plugins', () => {
  test('pull waits for the node, and a job can be started and followed instead', async () => {
    fakeNetwork()
    const { a, rust } = await setup([...BASE, 'files.write', 'network'], { games: ['rust'], network: ['cdn.example.net'] })
    reply('POST /api/servers/.*/files/pull', { task: TASK, kind: 'pull', state: 'running' })
    later('pull', 40, { state: 'done', result: { path: '/x.zip', bytes: 9, verified: true } })
    const url = 'https://cdn.example.net/x.zip'
    expect((await call(a.cookie, 'files.pull', { server: rust.short_id, url })).data).toMatchObject({ ok: true, value: { path: '/x.zip', bytes: 9, verified: true, url, redirects: 0 } })
    later('pull', 3, { state: 'failed', status: 400, error: 'the download does not match its sha256' })
    const started = (await call(a.cookie, 'files.task.start', { server: rust.short_id, kind: 'pull', url })).data.value
    expect(started).toEqual({ id: TASK, kind: 'pull', state: 'running', result: null, error: null })
    expect((await call(a.cookie, 'files.task.wait', { server: rust.short_id, task: TASK, timeout: 5000 })).data.value).toMatchObject({ state: 'failed', error: 'the download does not match its sha256' })
    expect((await call(a.cookie, 'files.task.start', { server: rust.short_id, kind: 'pull', url: 'https://evil.example.org/x' })).data.code).toBe('plugin_permission')
    expect((await call(a.cookie, 'files.task.start', { server: rust.short_id, kind: 'delete' })).data.code).toBe('invalid')
  })
})

describe('backups for plugins', () => {
  test('create, list, get and wait use the panel backups and their limit', async () => {
    const { a, rust } = await setup([...BASE, 'servers.backups'])
    await sql`update servers set backup_limit = 1 where id = ${rust.id}`
    reply('POST /api/servers/.*/backup', { task: TASK, kind: 'backup', state: 'running' })
    later('backup', 1, { state: 'done', result: { id: 'bk-1', bytes: 12 } })
    const c = (m: string, p: Record<string, unknown> = {}) => call(a.cookie, `servers.backups.${m}`, { server: rust.short_id, ...p }).then((r) => r.data)
    const made = (await c('create', { name: 'Before wipe', ignored: ['logs'] })).value
    expect(made).toMatchObject({ name: 'Before wipe', locked: false })
    expect((await c('wait', { backup: made.id, timeout: 5000 })).value).toMatchObject({ finished: true, backup: { id: made.id, ok: true, bytes: 12 } })
    expect((await c('list')).value.map((b: { id: string }) => b.id)).toEqual([made.id])
    expect((await c('get', { backup: made.id })).value.name).toBe('Before wipe')
    expect(await c('create')).toMatchObject({ ok: false, status: 409 })
    expect(await c('get', { backup: '999' })).toMatchObject({ ok: false, status: 404 })
  })

  test('need the grant and the right of the person', async () => {
    const { w, a, rust } = await setup(BASE)
    expect((await call(a.cookie, 'servers.backups.list', { server: rust.short_id })).data.code).toBe('plugin_permission')
    expect((await rpc(w.cookie, 'servers.backups.create', { server: rust.short_id })).status).toBe(403)
  })

  test('a person without backup rights is refused, and background code works', async () => {
    const { rust } = await setup([...BASE, 'servers.backups'])
    await sql`update servers set backup_limit = 2 where id = ${rust.id}`
    reply('POST /api/servers/.*/backup', { id: 'bk-1', bytes: 1 })
    const cookie = await helper(rust.id, ['console.read'])
    expect((await call(cookie, 'servers.backups.create', { server: rust.short_id })).data).toMatchObject({ ok: false, status: 403 })
    const [r] = await job([{ method: 'servers.backups.create', params: { server: rust.short_id, name: 'Nightly' } }])
    expect(r).toMatchObject({ ok: true, value: { name: 'Nightly', ok: true } })
  })
})

describe('server image', () => {
  const OTHER = 'ghcr.io/imperiumhq/steam:beta'

  test('switches between the images of the template', async () => {
    const { a, rust } = await setup([...BASE, 'servers.startup'])
    await sql`update templates set images = ${[{ label: 'Steam', image: 'ghcr.io/imperiumhq/steam:latest' }, { label: 'Steam beta', image: OTHER }]} where id = ${rust.template}`
    expect((await call(a.cookie, 'servers.startup.images', { server: rust.short_id })).data.value).toEqual({ image: 'ghcr.io/imperiumhq/steam:latest', images: [{ label: 'Steam', image: 'ghcr.io/imperiumhq/steam:latest' }, { label: 'Steam beta', image: OTHER }], listed: true })
    expect((await call(a.cookie, 'servers.startup.setImage', { server: rust.short_id, image: 'Steam beta' })).data.value).toEqual({ image: OTHER, label: 'Steam beta' })
    expect((await sql`select image from servers where id = ${rust.id}`)[0].image).toBe(OTHER)
    expect((await call(a.cookie, 'servers.startup.setImage', { server: rust.short_id, image: 'docker.io/evil/x:1' })).data).toMatchObject({ ok: false, code: 'plugin_permission' })
    const [bg] = await job([{ method: 'servers.startup.setImage', params: { server: rust.short_id, image: 'ghcr.io/imperiumhq/steam:latest' } }])
    expect(bg.ok).toBe(true)
  })

  test('another image needs the admin grant and an admin', async () => {
    const { w, a, rust } = await setup([...BASE, 'servers.startup', 'servers.startup.admin'])
    const set = (cookie: string, image: string) => call(cookie, 'servers.startup.setImage', { server: rust.short_id, image }).then((r) => r.data)
    expect(await set(w.cookie, 'ghcr.io/acme/java:25')).toMatchObject({ ok: false, status: 403 })
    expect(await set(a.cookie, 'bad image;rm')).toMatchObject({ ok: false, code: 'invalid' })
    expect(await set(a.cookie, 'ghcr.io/acme/java:25')).toMatchObject({ ok: true, value: { image: 'ghcr.io/acme/java:25', label: null } })
    expect((await sql`select image from servers where id = ${rust.id}`)[0].image).toBe('ghcr.io/acme/java:25')
  })
})

describe('what is installed', () => {
  test('setSoftware changes what the core shows, but never the game', async () => {
    const { a, rust } = await setup([...BASE, 'servers.startup'])
    const set = (software: unknown, version: unknown, cookie = a.cookie) => call(cookie, 'servers.setSoftware', { server: rust.short_id, software, version }).then((r) => r.data)
    expect(await set('Oxide', '2.0.6 (stable)')).toMatchObject({ ok: true, value: { software: 'oxide', version: '2.0.6 (stable)' } })
    expect((await sql`select software, version from servers where id = ${rust.id}`)[0]).toEqual({ software: 'oxide', version: '2.0.6 (stable)' })
    expect(await set('bedrock', '1')).toMatchObject({ ok: false, code: 'wrong_game' })
    expect(await set('<b>x</b>', '1')).toMatchObject({ ok: false, code: 'invalid' })
    expect(await set('oxide', '')).toMatchObject({ ok: false, code: 'invalid' })
    expect(await set('oxide', '3', await helper(rust.id, ['console.read']))).toMatchObject({ ok: false, status: 403 })
  })
})

describe('reading bytes', () => {
  test('is capped, ranged and needs the right to read contents', async () => {
    const { a, rust } = await setup([...BASE, 'files.read'])
    reply('GET /api/servers/.*/files/bytes', { size: 4, data: 'AP8=' })
    const read = (p: Record<string, unknown>, cookie = a.cookie) => call(cookie, 'files.readBytes', { server: rust.short_id, ...p }).then((r) => r.data)
    expect((await read({ path: 'a.bin', offset: 0, length: 2 })).value).toEqual({ data: 'AP8=', offset: 0, length: 2, size: 4, end: false })
    expect(await read({ path: 'a.bin', length: 5_000_000 })).toMatchObject({ ok: false, code: 'invalid' })
    expect(await read({ path: '../../etc/passwd' })).toMatchObject({ ok: false })
    expect(await read({ path: 'a.bin' }, await helper(rust.id, ['files.read']))).toMatchObject({ ok: false, status: 403 })
  })
})

describe('databases', () => {
  async function withDatabase(perms: string[]) {
    const s = await setup([...BASE, ...perms])
    const [h] = await sql`insert into database_hosts (name, host, port, username, password_enc) values ('Main', 'db.example.com', 3306, 'root', ${await seal('root-pass')}) returning id::text`
    await sql`insert into server_databases (server_id, host_id, name, username, password_enc) values (${s.rust.id}, ${h.id}, 's1_game', 'u1_game', ${await seal('db-pass')})`
    return s
  }

  test('list without the password grant never shows one', async () => {
    const { a, rust } = await withDatabase(['databases.read'])
    const r = (await call(a.cookie, 'databases.list', { server: rust.short_id })).data
    expect(r.value.items).toEqual([{ id: expect.any(String), name: 's1_game', username: 'u1_game', host: 'db.example.com', port: 3306, password: null }])
    expect(JSON.stringify(r)).not.toContain('db-pass')
  })

  test('the password needs the grant and the right of the person', async () => {
    const { a, rust } = await withDatabase(['databases.read', 'databases.passwords'])
    const first = async (cookie: string) => (await call(cookie, 'databases.list', { server: rust.short_id })).data.value?.items[0]?.password
    expect(await first(a.cookie)).toBe('db-pass')
    expect(await first(await helper(rust.id, ['databases.read']))).toBeNull()
    const [bg] = await job([{ method: 'databases.list', params: { server: rust.short_id } }])
    expect(bg.value.items[0].password).toBe('db-pass')
    expect(JSON.stringify(await sql`select properties from activity`)).not.toContain('db-pass')
    expect(JSON.stringify(await sql`select before, after from audit_log`)).not.toContain('db-pass')
  })
})

describe('hosts an admin adds', () => {
  const o = { games: ['rust'], network: ['cdn.example.net'], settings: [{ key: 'modelUrl', type: 'host', label: 'Map model', for: ['network', 'images'] }] }
  const save = (cookie: string, modelUrl: unknown) => api('PUT', '/admin/plugins/acme.notes/settings', { cookie, body: { settings: { modelUrl } } })
  const get = (cookie: string, url: string) => api('POST', '/plugins/acme.notes/fetch', { cookie, body: { url } }).then((r) => r.data)

  test('extend that plugin at once, over https only, until they are removed', async () => {
    fakeNetwork()
    const { a } = await setup([...BASE, 'network'], o)
    expect(await get(a.cookie, 'https://maps.example.org/x.glb')).toMatchObject({ ok: false, code: 'plugin_permission' })
    expect((await save(a.cookie, 'https://maps.example.org/city.glb')).status).toBe(200)
    expect(await get(a.cookie, 'https://maps.example.org/x.glb')).toMatchObject({ ok: true })
    expect(await get(a.cookie, 'http://maps.example.org/x.glb')).toMatchObject({ ok: false, code: 'plugin_permission' })
    expect(await get(a.cookie, 'https://sub.maps.example.org/x.glb')).toMatchObject({ ok: false, code: 'plugin_permission' })
    expect((await rpc(a.cookie, 'images.sign', { urls: ['https://maps.example.org/a.png', 'https://other.example.org/a.png'] })).data.result.urls).toEqual([expect.stringContaining('/img?'), null])
    expect((await save(a.cookie, null)).status).toBe(200)
    expect(await get(a.cookie, 'https://maps.example.org/x.glb')).toMatchObject({ ok: false, code: 'plugin_permission' })
    expect(outbound.some((x) => x.url.startsWith('http://'))).toBe(false)
  })

  test('only an admin sets them, and only to public https hosts', async () => {
    fakeNetwork()
    const { w, a } = await setup([...BASE, 'network'], o)
    expect((await save(w.cookie, 'maps.example.org')).status).toBe(403)
    for (const bad of ['http://maps.example.org', 'https://10.0.0.1/x', 'localhost', 'https://user:pw@maps.example.org', 'https://maps.example.org:8443/x', '*.example.org', '%2a.example.org', 'https://%2A.example.org/x', 'maps.example.org\n.evil.example', 5]) expect((await save(a.cookie, bad)).status, String(bad)).toBe(422)
    network.check = async () => {
      throw new Error('private')
    }
    expect((await save(a.cookie, 'intranet.example.org')).data.error).toMatchObject({ field: 'modelUrl', message: 'intranet.example.org is not a public address the panel can reach.' })
  })

  test('the manifest rules', () => {
    const ok = (m: Record<string, unknown>) => validateManifest(manifest({ server: 'server.js', ...m })).ok
    const field = { key: 'host', type: 'host', label: 'Host' }
    expect(ok({ permissions: ['network'], settings: [field] })).toBe(true)
    expect(ok({ permissions: ['network'] })).toBe(false)
    expect(ok({ settings: [field] })).toBe(false)
    expect(ok({ settings: [{ ...field, for: ['images'] }] })).toBe(true)
    expect(ok({ permissions: ['network'], settings: [{ ...field, scope: 'server' }] })).toBe(false)
    expect(ok({ permissions: ['network'], settings: [{ ...field, default: 'x.example.org' }] })).toBe(false)
    expect(ok({ permissions: ['databases.passwords'] })).toBe(false)
    expect(settingHost('Maps.Example.org')).toBe('maps.example.org')
    expect(settingHost('ftp://maps.example.org')).toBeNull()
    for (const wide of ['*.example.org', '%2a.example.org', 'https://*.example.org/']) expect(settingHost(wide), wide).toBeNull()
  })
})

describe('reading the core content list once', () => {
  async function withContent(o: Record<string, unknown> = { games: ['rust'] }) {
    const s = await setup([...BASE, 'servers.content'], o)
    for (const id of [s.rust.id, s.w.server.id]) await sql`insert into content_installs (server_id, kind, source, project_id, name, path) values (${id}, 'plugin', 'umod', 'vanish', 'Vanish', 'oxide/plugins/Vanish.cs')`
    return s
  }

  test('gives the list of its own games, again within the hour, then never', async () => {
    const { w, a, rust } = await withContent()
    const read = (server: string) => call(a.cookie, 'servers.content.export', { server }).then((r) => r.data)
    expect((await read(rust.short_id)).value).toMatchObject({ server: rust.short_id, items: [{ kind: 'plugin', source: 'umod', projectId: 'vanish', name: 'Vanish', enabled: true, dependsOn: [], files: [] }] })
    expect((await read(rust.short_id)).ok).toBe(true)
    await sql`update plugin_content_exports set exported_at = now() - interval '2 hours'`
    expect(await read(rust.short_id)).toMatchObject({ ok: false, code: 'already_exported' })
    expect(await read(w.server.short_id)).toMatchObject({ ok: false, code: 'plugin_scope' })
  })

  test('is refused to a plugin that names no game', async () => {
    const { a, rust } = await withContent({})
    expect((await call(a.cookie, 'servers.content.export', { server: rust.short_id })).data).toMatchObject({ ok: false, code: 'plugin_scope' })
  })
})

describe('rights inside a players provider', () => {
  const PROVIDER = SERVER.replace(
    'export default {',
    `export default {
  players: {
    async list(server, ctx) {
      await ctx.kv.set('listed', await attempt(() => ctx.panel.console.send(server, 'playerlist')))
      const other = await ctx.kv.get('other')
      if (other) await ctx.kv.set('elsewhere', await attempt(() => ctx.panel.console.send(other, 'stop')))
      return [{ name: 'Alice', id: '76561198000000001', identifiers: { steam: '76561198000000001' } }]
    },
    actions: ['kick', { id: 'teleport', inputs: [{ key: 'to', label: 'Destination', type: 'destination', required: true }, { key: 'freeze', label: 'Freeze', type: 'toggle' }] }],
    async action(server, input, ctx) {
      await ctx.kv.set('acted', { input, sent: await attempt(() => ctx.panel.console.send(server, input.action)) })
      return { command: input.action }
    },
  },`,
  )
  const perms = [...BASE, 'players.read', 'players.manage', 'console.write']
  const kv = async (k: string) => (await sql`select value from plugin_kv where plugin_id = 'acme.notes' and key = ${k}`)[0]?.value

  test('the matching player permission is enough there, and nowhere else', async () => {
    const { w, rust } = await setup(perms, { games: ['rust'] }, PROVIDER)
    const cookie = await helper(rust.id, ['players.read', 'players.kick'])
    const list = await api('GET', `/servers/${rust.short_id}/players`, { cookie })
    expect(list.data.items.map((p: { name: string }) => p.name)).toEqual(['Alice'])
    expect(await kv('listed')).toMatchObject({ ok: true })
    const at = `/servers/${rust.short_id}/players/${list.data.items[0].id}/actions`
    expect((await api('POST', at, { cookie, body: { action: 'kick' } })).status).toBe(201)
    expect((await kv('acted')).sent).toMatchObject({ ok: true })
    expect((await api('POST', at, { cookie, body: { action: 'teleport', inputs: { to: '1,2,3' } } })).status).toBe(403)
    expect((await call(cookie, 'console.send', { server: rust.short_id, command: 'stop' })).data).toMatchObject({ ok: false, status: 403 })
    expect((await rpc(cookie, 'console.send', { server: rust.short_id, command: 'stop' })).status).toBe(403)
    expect(w.server.short_id).toBe('smp00001')
  })

  test('the right does not reach another server', async () => {
    const { w, rust } = await setup(perms, { games: ['rust', 'minecraft'] }, PROVIDER)
    const cookie = await helper(rust.id, ['players.read'])
    const [h] = await sql`select id::text from users where username = 'helper'`
    await sql`insert into server_members (server_id, user_id, permissions) values (${w.server.id}, ${h.id}, ${sql.array(['players.read'], 'TEXT')})`
    await sql`insert into plugin_kv (plugin_id, user_id, key, value) values ('acme.notes', null, 'other', ${JSON.stringify(w.server.short_id)}::text::jsonb)`
    await api('GET', `/servers/${rust.short_id}/players`, { cookie })
    expect(await kv('elsewhere')).toMatchObject({ ok: false, status: 403 })
    expect(calls.some((c) => JSON.stringify(c.body ?? '').includes('stop'))).toBe(false)
  })

  test('typed inputs are listed, checked and resolved', async () => {
    const { w, rust } = await setup(perms, { games: ['rust'] }, PROVIDER)
    const list = await api('GET', `/servers/${rust.short_id}/players`, { cookie: w.cookie })
    expect(list.data.provider).toEqual({ id: 'acme.notes', actions: [{ id: 'kick', inputs: [] }, { id: 'teleport', inputs: [{ key: 'to', label: 'Destination', type: 'destination', required: true }, { key: 'freeze', label: 'Freeze', type: 'toggle' }] }] })
    const id = list.data.items[0].id
    const go = (body: Record<string, unknown>) => api('POST', `/servers/${rust.short_id}/players/${id}/actions`, { cookie: w.cookie, body: { action: 'teleport', ...body } })
    expect((await go({})).data.error).toMatchObject({ field: 'inputs.to' })
    expect((await go({ inputs: { to: '1,2', nope: 1 } })).status).toBe(422)
    expect((await go({ inputs: { to: '1,2', freeze: 'yes' } })).status).toBe(422)
    expect((await go({ inputs: { to: '10,5,20', freeze: true }, target: `player:${id}` })).status).toBe(201)
    expect((await kv('acted')).input).toMatchObject({ action: 'teleport', target: { player: { name: 'Alice' } }, inputs: { to: { x: 10, y: 5, z: 20 }, freeze: true } })
    expect((await go({ inputs: { to: `player:${id}` } })).status).toBe(201)
    expect((await kv('acted')).input.inputs.to.player.identifiers.steam).toBe('76561198000000001')
  })

  test('input definitions are checked', () => {
    expect(readActionFields([{ key: 'a', label: 'A', type: 'text' }])).toEqual([{ key: 'a', label: 'A', type: 'text' }])
    for (const bad of [{}, [{ key: 'A b', label: 'x', type: 'text' }], [{ key: 'a', label: 'x', type: 'html' }], [{ key: 'a', label: 'x', type: 'select' }], [{ key: 'a', label: 'x', type: 'text' }, { key: 'a', label: 'y', type: 'text' }]]) expect(typeof readActionFields(bad)).toBe('string')
  })
})

describe('the core Steam token prompt', () => {
  test('stays quiet only while the Steam plugin covers that server', async () => {
    const w = await world()
    await sql`update servers set game = 'gmod', software = 'vanilla' where id = ${w.server.id}`
    await sql`update templates set game = 'gmod', software = 'vanilla', name = 'Garrys Mod', startup = './srcds_run -game garrysmod' where id = ${w.template}`
    await sql`update servers set startup = './srcds_run -game garrysmod', image = 'steam' where id = ${w.server.id}`
    const ids = async () => (await api('GET', '/servers/smp00001/prompts', { cookie: w.cookie })).data.map((p: { id: string }) => p.id)
    expect(await ids()).toContain('gslt')
    const m = manifest({ id: 'imperium.steam', name: 'Steam', permissions: [], network: [], settings: [], games: ['gmod'] })
    await sql`insert into plugins (id, version, kind, manifest, files, package_hash, signature, enabled) values ('imperium.steam', '1.0.0', 'plugin', ${m}, ${{}}, 'x', 'verified', true)`
    expect(await ids()).not.toContain('gslt')
    expect(await ids()).toContain('steamDisk')
    await sql`update plugins set enabled = false`
    expect(await ids()).toContain('gslt')
  })
})
