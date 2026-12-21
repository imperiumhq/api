import { describe, expect, test } from 'bun:test'
import { INTERNAL } from '../src/lib/auth'
import { sql } from '../src/lib/db'
import { ApiError } from '../src/lib/http'
import { settled } from '../src/plugins/events'
import { serviceIdentity } from '../src/plugins/identity'
import { panelCall, waitStep } from '../src/plugins/panel'
import { getPlugin } from '../src/plugins/registry'
import { detectGame } from '../src/plugins/scope'
import { runDueJobs, runJob } from '../src/plugins/supervisor'
import { seal, token } from '../src/lib/crypto'
import { api, app, calls, reply, signIn, user, world } from './helpers'
import { fakeNetwork, manifest, pkg, registrySign, upload } from './plugin-kit'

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
    r.get('/caps', async (c) => c.json(await c.panel.capabilities()))
    r.post('/server', async (c) => {
      const b = await c.req.json()
      return c.json(await attempt(async () => {
        if (b.set !== undefined) await c.server.kv.set(b.server, 'k', b.set)
        return { kv: await c.server.kv.get(b.server, 'k'), list: await c.server.kv.list(b.server), settings: await c.server.settings.all(b.server), game: await c.server.game(b.server) }
      }))
    })
  },
  jobs: [{ id: 'nightly', cron: '30 4 * * *', timezone: 'Europe/Berlin', run: async (ctx) => { await ctx.kv.set('nightly', true) } }, { id: 'work', every: '1m', run: async (ctx) => {
    await ctx.kv.set('caps', await ctx.panel.capabilities())
    const plan = (await ctx.kv.get('plan')) ?? []
    const results = []
    for (const step of plan) results.push(await attempt(() => ctx.panel.call(step.method, step.params ?? {})))
    await ctx.kv.set('results', results)
  } }],
  events: {
    'server.started': async (e, ctx) => { await ctx.kv.set('started', e) },
    'server.installed': async (e, ctx) => { await ctx.kv.set('installed', e) },
    'server.crashed': async (e, ctx) => { await ctx.kv.set('crashed', e) },
  },
}
`

const BASE = ['servers.read', 'routes', 'jobs', 'events', 'storage']

async function boss() {
  const u = await user({ username: 'boss', admin: true })
  return { ...u, cookie: await signIn(u.id) }
}

async function plugin(cookie: string, perms: string[], o: Record<string, unknown> = {}) {
  const r = await upload(cookie, pkg(manifest({ permissions: perms, server: 'server.js', ...o }), { 'server.js': SERVER }))
  expect(r.status).toBe(201)
  const e = await api('POST', '/admin/plugins/acme.notes/enable', { cookie })
  expect(e.status).toBe(200)
  return e.data
}

async function rustServer(ownerId: string, node: string) {
  const [tpl] = await sql`insert into templates (game, software, name, startup, images) values ('rust', 'vanilla', 'Rust', './RustDedicated -batchmode', ${[{ label: 'rust', image: 'ghcr.io/imperiumhq/steam:latest' }]}) returning id::text`
  const vars = await sql`insert into template_variables (template_id, env, name, default_value, user_editable, user_viewable, sort) values
    (${tpl.id}, 'WORLD_SIZE', 'World size', '3500', true, true, 1),
    (${tpl.id}, 'RCON_PORT', 'RCON port', '28016', false, true, 2),
    (${tpl.id}, 'RCON_PASS', 'RCON password', 'hunter2', false, false, 3) returning id::text, env`
  const [srv] = await sql`insert into servers (owner_id, node_id, template_id, name, game, software, memory_mib, disk_mib, startup, image, short_id)
    values (${ownerId}, ${node}, ${tpl.id}, 'Rust main', 'rust', 'vanilla', 8192, 51200, './RustDedicated -batchmode', 'ghcr.io/imperiumhq/steam:latest', 'rust0001') returning id::text, uuid::text, short_id`
  return { ...srv, template: tpl.id as string, vars: vars as { id: string; env: string }[] }
}

async function setup(perms: string[], o: Record<string, unknown> = { games: ['rust'] }) {
  const w = await world()
  const a = await boss()
  const rust = await rustServer(w.owner.id, w.node)
  await plugin(a.cookie, perms, o)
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

describe('background identity', () => {
  test('jobs run as the plugin, not the admin who turned it on, and still work after that admin is demoted', async () => {
    const { w, a, rust } = await setup([...BASE, 'console.write'])
    await sql`update users set admin = false where id = ${a.id}`
    const [r] = await job([{ method: 'console.send', params: { server: rust.short_id, command: 'say wipe soon' } }])
    expect(r).toMatchObject({ ok: true })
    expect(calls.some((c) => c.method === 'POST' && c.path === `/api/servers/${rust.uuid}/commands`)).toBe(true)
    const [act] = await sql`select actor_id, actor_kind, properties from activity where event = 'server.console.command'`
    expect(act).toMatchObject({ actor_id: null, actor_kind: 'plugin', properties: { plugin: 'acme.notes' } })
    const log = await api('GET', `/servers/${rust.short_id}/activity`, { cookie: w.cookie })
    expect(log.data.items[0].actor).toEqual({ kind: 'plugin', name: 'acme.notes' })
  })

  test('a job cannot do what its grants do not allow, even with an admin service identity', async () => {
    const { rust } = await setup(BASE)
    const res = await job([
      { method: 'console.send', params: { server: rust.short_id, command: 'quit' } },
      { method: 'servers.power', params: { server: rust.short_id, signal: 'kill' } },
      { method: 'files.list', params: { server: rust.short_id } },
      { method: 'servers.reinstall', params: { server: rust.short_id } },
      { method: 'servers.variables.get', params: { server: rust.short_id } },
      { method: 'users.list' },
    ])
    for (const r of res) expect(r).toMatchObject({ ok: false, code: 'plugin_permission' })
    expect(calls.filter((c) => c.method !== 'GET')).toHaveLength(0)
  })

  test('the service identity is also held to its grants by the core routes', async () => {
    const { rust } = await setup(BASE)
    const row = (await getPlugin('acme.notes'))!
    const as = (granted: string[]) => ({ [INTERNAL]: serviceIdentity({ ...row, granted }) })
    expect((await app.request(`/api/servers/${rust.short_id}/files`, {}, as(['servers.read']))).status).toBe(403)
    expect((await app.request(`/api/servers/${rust.short_id}/command`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ command: 'x' }) }, as(['servers.read', 'files.read']))).status).toBe(403)
    expect((await app.request(`/api/servers/${rust.short_id}/files`, {}, as(['files.read']))).status).toBe(200)
    expect((await app.request(`/api/servers/${rust.short_id}/power`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ signal: 'kill' }) }, as(['servers.read']))).status).toBe(403)
  })

  test('background code only sees and touches the servers it is scoped to', async () => {
    const { w, rust } = await setup([...BASE, 'console.write'])
    const [list, other, mine] = await job([{ method: 'servers.list' }, { method: 'console.send', params: { server: w.server.short_id, command: 'op me' } }, { method: 'servers.get', params: { server: rust.uuid } }])
    expect(list.value.map((s: { id: string }) => s.id)).toEqual(['rust0001'])
    expect(other).toMatchObject({ ok: false, code: 'plugin_scope' })
    expect(mine.value.id).toBe('rust0001')
    expect(calls.some((c) => c.path.endsWith('/commands'))).toBe(false)
  })

  test('an unscoped plugin sees every server in the background', async () => {
    await setup(BASE, {})
    const [list] = await job([{ method: 'servers.list' }])
    expect(list.value.map((s: { id: string }) => s.id).sort()).toEqual(['rust0001', 'smp00001'])
  })

  test('live console sockets are refused to background code', async () => {
    const { rust } = await setup([...BASE, 'console.read'])
    const [r] = await job([{ method: 'console.socket', params: { server: rust.short_id } }])
    expect(r).toMatchObject({ ok: false, code: 'plugin_permission' })
  })
})

describe('server scoping', () => {
  test('detects the game from the template, startup and image', () => {
    const s = (o: Partial<Parameters<typeof detectGame>[0]>) => detectGame({ game: 'generic', software: '', template: '', startup: '', image: '', features: [], ...o })
    expect(s({ game: 'minecraft', template: 'Bedrock Dedicated', startup: './bedrock_server' })).toBe('bedrock')
    expect(s({ game: 'minecraft', template: 'Paper' })).toBe('minecraft')
    expect(s({ template: 'Vanilla', features: ['eula'] })).toBe('minecraft')
    expect(s({ template: 'FiveM', startup: '$(pwd)/alpine/opt/cfx-server/ld-musl-x86_64.so.1 FXServer' })).toBe('fivem')
    expect(s({ template: 'Rust Staging', startup: './RustDedicated -batchmode' })).toBe('rust')
    expect(s({ template: "Garry's Mod" })).toBe('gmod')
    expect(s({ template: 'Counter-Strike 2' })).toBe('cs2')
    expect(s({ template: 'Team Fortress 2', startup: './srcds_run' })).toBe('source')
    expect(s({ template: 'ARK: Survival Ascended' })).toBe('ark-sa')
    expect(s({ game: 'discord', template: 'discord.js' })).toBe('discord')
    expect(s({ template: 'Node.js generic' })).toBe('discord')
    expect(s({ template: 'Something else' })).toBe('generic')
  })

  test('lists the plugins that apply to a server', async () => {
    const { w, rust } = await setup(BASE)
    expect((await api('GET', `/servers/${rust.short_id}/plugins`, { cookie: w.cookie })).data).toEqual({ server: 'rust0001', game: 'rust', plugins: ['acme.notes'] })
    expect((await api('GET', `/servers/${w.server.short_id}/plugins`, { cookie: w.cookie })).data).toEqual({ server: 'smp00001', game: 'minecraft', plugins: [] })
    const stranger = await user({ username: 'stranger' })
    expect((await api('GET', `/servers/${rust.short_id}/plugins`, { cookie: await signIn(stranger.id) })).status).toBe(404)
  })

  test('match narrows the scope by egg, image or startup', async () => {
    const { w, rust } = await setup(BASE, { games: ['rust'], match: { egg: '^Carbon' } })
    expect((await api('GET', `/servers/${rust.short_id}/plugins`, { cookie: w.cookie })).data.plugins).toEqual([])
    await sql`update templates set name = 'Carbon Rust' where id = ${rust.template}`
    expect((await api('GET', `/servers/${rust.short_id}/plugins`, { cookie: w.cookie })).data.plugins).toEqual(['acme.notes'])
  })

  test('routes and rpc act only on matching servers', async () => {
    const { w, a, rust } = await setup([...BASE, 'console.write'])
    expect((await call(a.cookie, 'console.send', { server: w.server.short_id, command: 'x' })).data).toMatchObject({ ok: false, code: 'plugin_scope' })
    expect((await call(a.cookie, 'console.send', { server: rust.short_id, command: 'x' })).data).toMatchObject({ ok: true })
    const rpc = await api('POST', '/plugins/acme.notes/rpc', { cookie: a.cookie, body: { method: 'console.send', params: { server: w.server.short_id, command: 'x' } } })
    expect(rpc.status).toBe(403)
    expect(rpc.data.error.code).toBe('plugin_scope')
    expect((await call(w.cookie, 'servers.list', {})).data.value.map((s: { id: string }) => s.id)).toEqual(['rust0001'])
    const scope = await api('POST', '/plugins/acme.notes/rpc', { cookie: w.cookie, body: { method: 'server.scope', params: { server: w.server.short_id } } })
    expect(scope.data.result).toEqual({ server: 'smp00001', game: 'minecraft', inScope: false })
  })

  test('events only reach plugins scoped to that server', async () => {
    const { w, rust } = await setup(BASE)
    reply('POST /api/servers/.*/power', { state: 'starting' })
    await api('POST', `/servers/${w.server.short_id}/power`, { cookie: w.cookie, body: { signal: 'start' } })
    await settled()
    expect(await sql`select 1 from plugin_kv where key = 'started'`).toHaveLength(0)
    await api('POST', `/servers/${rust.short_id}/power`, { cookie: w.cookie, body: { signal: 'start' } })
    await settled()
    const [r] = await sql`select value from plugin_kv where key = 'started'`
    expect(r.value.server).toBe('rust0001')
  })

  test('per-server kv and settings, with owners editing and secrets only on the server side', async () => {
    const settings = [
      { key: 'wipeDay', type: 'text', label: 'Wipe day', default: 'thursday', scope: 'server' },
      { key: 'licenseKey', type: 'secret', label: 'License key', scope: 'server' },
      { key: 'color', type: 'color', label: 'Colour', default: '#2563ff' },
    ]
    const { w, a, rust } = await setup(BASE, { games: ['rust'], settings })
    const rpc = (cookie: string, method: string, params: Record<string, unknown>) => api('POST', '/plugins/acme.notes/rpc', { cookie, body: { method, params } })
    expect((await rpc(w.cookie, 'server.settings.get', { server: rust.short_id })).data.result).toEqual({ wipeDay: 'thursday', licenseKey: { set: false } })
    const set = await rpc(w.cookie, 'server.settings.set', { server: rust.short_id, values: { wipeDay: 'friday', licenseKey: 'cfxk_secret' } })
    expect(set.data.result).toEqual({ wipeDay: 'friday', licenseKey: { set: true } })
    expect(JSON.stringify(set.data)).not.toContain('cfxk_secret')
    expect((await rpc(w.cookie, 'server.settings.set', { server: rust.short_id, values: { color: '#000000' } })).status).toBe(422)
    expect((await rpc(w.cookie, 'server.settings.get', { server: w.server.short_id })).status).toBe(403)
    const helper = await user({ username: 'helper' })
    await sql`insert into server_members (server_id, user_id, permissions) values (${rust.id}, ${helper.id}, ${['console.read']})`
    const hc = await signIn(helper.id)
    expect((await rpc(hc, 'server.settings.get', { server: rust.short_id })).data.result.wipeDay).toBe('friday')
    expect((await rpc(hc, 'server.settings.set', { server: rust.short_id, values: { wipeDay: 'monday' } })).status).toBe(403)
    expect((await api('PUT', '/admin/plugins/acme.notes/settings', { cookie: a.cookie, body: { settings: { wipeDay: 'x' } } })).status).toBe(422)
    const side = await api('POST', '/plugins/acme.notes/server', { cookie: a.cookie, body: { server: rust.short_id, set: { n: 1 } } })
    expect(side.data.value).toEqual({ kv: { n: 1 }, list: [{ key: 'k', value: { n: 1 } }], settings: { wipeDay: 'friday', licenseKey: 'cfxk_secret' }, game: { server: 'rust0001', game: 'rust', inScope: true } })
    expect((await api('POST', '/plugins/acme.notes/server', { cookie: a.cookie, body: { server: w.server.short_id, set: 1 } })).data).toMatchObject({ ok: false, code: 'plugin_scope' })
    const [enc] = await sql`select secret_enc, value from plugin_server_settings where key = 'licenseKey'`
    expect(enc.secret_enc).not.toContain('cfxk_secret')
    expect(enc.value).toBeNull()
  })

  test('manifest scope fields are validated', async () => {
    const a = await boss()
    for (const bad of [{ games: ['quake'] }, { match: { egg: '(a+)+' } }, { match: {} }, { settings: [{ key: 'x', type: 'text', label: 'X', scope: 'node' }] }, { permissions: ['servers.startup.admin'] }]) {
      const r = await upload(a.cookie, pkg(manifest({ server: 'server.js', ...bad }), { 'server.js': SERVER }))
      expect(r.status).toBe(422)
    }
  })
})

describe('file operations', () => {
  test('map to the file routes under the plugin grants', async () => {
    const { a, rust } = await setup([...BASE, 'files.read', 'files.write'])
    reply('GET /api/servers/.*/files/list-directory', [{ name: 'server.cfg', kind: 'file', size: 12, mode: 420, modified_ts: 1764547200 }, { name: 'oxide', kind: 'directory', size: 4096, mode: 493, modified_ts: 1764547200 }])
    reply('POST /api/servers/.*/files/compress', { path: '/backup.tar.gz' })
    reply('POST /api/servers/.*/files/decompress', { entries: 3 })
    reply('POST /api/servers/.*/files/copy', { path: '/cfg/server copy.cfg' })
    const c = (m: string, p: Record<string, unknown>) => call(a.cookie, m, { server: rust.short_id, ...p }).then((r) => r.data)
    expect((await c('files.stat', { path: 'cfg/server.cfg' })).value).toEqual({ name: 'server.cfg', path: '/cfg/server.cfg', directory: false, size: 12, modified: '2025-12-01T00:00:00.000Z', mode: '644' })
    expect((await c('files.list', { path: 'cfg' })).value).toEqual({ directory: '/cfg', items: [
      { name: 'server.cfg', path: '/cfg/server.cfg', directory: false, size: 12, modified: '2025-12-01T00:00:00.000Z', mode: '644' },
      { name: 'oxide', path: '/cfg/oxide', directory: true, size: 4096, modified: '2025-12-01T00:00:00.000Z', mode: '755' },
    ] })
    expect((await c('files.stat', { path: '/cfg/missing.cfg' })).value).toBeNull()
    expect((await c('files.mkdir', { path: 'oxide/plugins' })).value).toEqual({ path: '/oxide/plugins' })
    await c('files.rename', { from: 'a.txt', to: 'b/a.txt' })
    await c('files.delete', { paths: ['old.log', 'junk'] })
    expect((await c('files.compress', { paths: ['cfg'], format: 'tar.gz' })).value).toEqual({ path: '/backup.tar.gz' })
    expect((await c('files.decompress', { path: 'oxide/x.zip' })).value).toEqual({ entries: 3 })
    expect((await c('files.decompress', { path: 'oxide/x.zip', dir: 'other' })).code).toBe('invalid')
    expect((await c('files.copy', { path: 'cfg/server.cfg' })).value).toEqual({ path: '/cfg/server copy.cfg' })
    await c('files.search', { query: 'Oxide', dir: 'oxide' })
    const sent = (suffix: string) => calls.find((x) => x.path.endsWith(suffix))
    expect(sent('/create-directory')?.body).toEqual({ name: 'plugins', path: '/oxide' })
    expect(sent('/rename')?.body).toEqual({ root: '/', files: [{ from: 'a.txt', to: 'b/a.txt' }] })
    expect(sent('/delete')?.body).toEqual({ root: '/', files: ['old.log', 'junk'], trash: true })
    expect(sent('/compress')?.body).toMatchObject({ root: '/', files: ['cfg'], format: 'tar.gz' })
    expect(sent('/decompress')?.body).toEqual({ root: '/oxide', file: 'x.zip' })
    expect(sent('/search')?.query).toMatchObject({ root: '/oxide', query: 'Oxide' })
    expect(calls.find((x) => x.path.endsWith('/list-directory'))?.query).toEqual({ directory: '/cfg' })
  })

  const likeTheNode = (gone: string[], fail?: string) =>
    reply('POST /api/servers/.*/files/delete', (c: { body?: unknown }) => {
      const b = c.body as { root: string; files: string[] }
      for (const f of b.files) {
        if (!f || f === '.' || f === '..' || f.includes('/')) throw new ApiError(502, 'daemon_error', `bad file name ${JSON.stringify(f)}`)
        const full = `${b.root === '/' ? '' : b.root}/${f}`
        if (full === fail) throw new ApiError(502, 'daemon_error', `${full} does not exist`)
        gone.push(full)
      }
      return null
    })

  test('delete sends one request per folder with plain names', async () => {
    const { a, rust } = await setup([...BASE, 'files.write'])
    const gone: string[] = []
    likeTheNode(gone)
    const del = (p: Record<string, unknown>) => call(a.cookie, 'files.delete', { server: rust.short_id, ...p }).then((r) => r.data)
    expect(await del({ paths: ['server/rust/x.sav', 'server/rust/y.map', '/top.txt', 'oxide/data/a.json', 'top.txt'] })).toMatchObject({ ok: true, value: { ok: true } })
    expect(calls.filter((x) => x.path.endsWith('/files/delete')).map((x) => x.body)).toEqual([
      { root: '/server/rust', files: ['x.sav', 'y.map'], trash: true },
      { root: '/', files: ['top.txt'], trash: true },
      { root: '/oxide/data', files: ['a.json'], trash: true },
    ])
    calls.length = 0
    expect(await del({ paths: ['oxide', 'oxide/data/b.json'], trash: false })).toMatchObject({ ok: true })
    expect(calls.filter((x) => x.path.endsWith('/files/delete')).map((x) => x.body)).toEqual([{ root: '/', files: ['oxide'], trash: false }])
    expect(await del({ paths: ['/'] })).toMatchObject({ ok: false, code: 'invalid' })
  })

  test('delete says what was removed when a later folder fails', async () => {
    const { a, rust } = await setup([...BASE, 'files.write'])
    const gone: string[] = []
    likeTheNode(gone, '/b/missing')
    const del = (paths: string[]) => call(a.cookie, 'files.delete', { server: rust.short_id, paths }).then((r) => r.data)
    const r = await del(['a/1', 'a/2', 'b/missing', 'c/3'])
    expect(r).toMatchObject({ ok: false, code: 'partly_deleted', message: '2 of 4 files were deleted. /b stopped it: /b/missing does not exist. Not tried: /c/3.' })
    expect(gone).toEqual(['/a/1', '/a/2'])
    expect(await del(['b/missing', 'c/3'])).toMatchObject({ ok: false, code: 'daemon_error', message: '/b/missing does not exist' })
  })

  test('read-only plugins cannot change files', async () => {
    const { a, rust } = await setup([...BASE, 'files.read'])
    for (const [m, p] of [['files.mkdir', { path: 'x' }], ['files.delete', { paths: ['x'] }], ['files.pull', { url: 'https://cdn.example.net/x' }], ['files.writeBytes', { path: 'x', data: 'AA==' }]] as const)
      expect((await call(a.cookie, m, { server: rust.short_id, ...p })).data.code).toBe('plugin_permission')
  })

  test('pull only reaches hosts in the network list and passes the digest to the node', async () => {
    fakeNetwork()
    const { a, rust } = await setup([...BASE, 'files.write', 'network'], { games: ['rust'], network: ['cdn.example.net'] })
    const c = (p: Record<string, unknown>) => call(a.cookie, 'files.pull', { server: rust.short_id, ...p }).then((r) => r.data)
    expect(await c({ url: 'https://evil.example.org/x.zip' })).toMatchObject({ ok: false, code: 'plugin_permission' })
    expect(await c({ url: 'http://cdn.example.net/x.zip' })).toMatchObject({ ok: false, code: 'invalid' })
    expect(await c({ url: 'https://cdn.example.net/x.zip', sha256: 'nothex' })).toMatchObject({ ok: false, code: 'invalid' })
    expect(calls.some((x) => x.path.endsWith('/files/pull'))).toBe(false)
    const sha = 'ab'.repeat(32)
    reply('POST /api/servers/.*/files/pull', { path: '/oxide/x.zip', bytes: 10, verified: true })
    expect(await c({ url: 'https://cdn.example.net/x.zip', dir: 'oxide', name: 'x.zip', sha256: sha })).toMatchObject({ ok: true, value: { path: '/oxide/x.zip', bytes: 10, verified: true } })
    expect(calls.find((x) => x.path.endsWith('/files/pull'))?.body).toEqual({ root: '/oxide', url: 'https://cdn.example.net/x.zip', file_name: 'x.zip', sha256: sha })
    reply('POST /api/servers/.*/files/pull', { path: '/x.zip', bytes: 10 })
    expect((await c({ url: 'https://cdn.example.net/x.zip' })).value.verified).toBe(false)
  })

  test('writeBytes sends binary and caps the size at 16 MB', async () => {
    const { a, rust } = await setup([...BASE, 'files.write'])
    const bytes = new Uint8Array([0, 1, 2, 255, 128])
    const r = await call(a.cookie, 'files.writeBytes', { server: rust.short_id, path: 'maps/a.bin', data: Buffer.from(bytes).toString('base64') })
    expect(r.data).toMatchObject({ ok: true, value: { file: '/maps/a.bin', bytes: 5 } })
    const sent = calls.find((x) => x.path.endsWith('/files/write'))!
    expect(sent.query).toEqual({ file: '/maps/a.bin' })
    expect([...(sent.body as unknown as Uint8Array)]).toEqual([...bytes])
    const row = (await getPlugin('acme.notes'))!
    const big = 'A'.repeat(Math.ceil((16 * 1024 * 1024) / 3) * 4 + 8)
    await expect(panelCall(row, 'files.writeBytes', { server: rust.short_id, path: 'big.bin', data: big }, serviceIdentity(row))).rejects.toThrow('16 MB')
    expect((await call(a.cookie, 'files.writeBytes', { server: rust.short_id, path: 'x', data: '!!!' })).data.code).toBe('invalid')
  })
})

describe('startup and reinstall', () => {
  test('variables respect user_editable unless the plugin also holds servers.startup.admin', async () => {
    const { rust } = await setup([...BASE, 'servers.startup'])
    const [get, locked, ok] = await job([
      { method: 'servers.variables.get', params: { server: rust.short_id } },
      { method: 'servers.variables.set', params: { server: rust.short_id, values: { RCON_PORT: '1' } } },
      { method: 'servers.variables.set', params: { server: rust.short_id, values: { WORLD_SIZE: '4000' } } },
    ])
    expect(get.value.map((v: { env: string }) => v.env)).toEqual(['WORLD_SIZE', 'RCON_PORT'])
    expect(locked).toMatchObject({ ok: false, status: 403 })
    expect(ok.value.find((v: { env: string }) => v.env === 'WORLD_SIZE').value).toBe('4000')
  })

  test('servers.startup.admin unlocks hidden and locked variables for background code but not for regular users', async () => {
    const { w, rust } = await setup([...BASE, 'servers.startup', 'servers.startup.admin'])
    const [get, set] = await job([
      { method: 'servers.variables.get', params: { server: rust.short_id } },
      { method: 'servers.variables.set', params: { server: rust.short_id, values: { RCON_PORT: '28100', RCON_PASS: 'n3w' } } },
    ])
    expect(get.value.map((v: { env: string }) => v.env)).toEqual(['WORLD_SIZE', 'RCON_PORT', 'RCON_PASS'])
    expect(set.ok).toBe(true)
    const vals = await sql`select v.env, sv.value from server_variables sv join template_variables v on v.id = sv.variable_id order by v.env`
    expect(vals).toEqual([{ env: 'RCON_PASS', value: 'n3w' }, { env: 'RCON_PORT', value: '28100' }])
    expect((await call(w.cookie, 'servers.variables.set', { server: rust.short_id, values: { RCON_PORT: '1' } })).data).toMatchObject({ ok: false, status: 403 })
    const [audit] = await sql`select actor_id, after from audit_log where action = 'servers.variables'`
    expect(audit.actor_id).toBeNull()
    expect(audit.after.variables.sort()).toEqual(['RCON_PASS', 'RCON_PORT'])
  })

  test('startup.get, reinstall and waitFor', async () => {
    waitStep.ms = 10
    const { rust } = await setup([...BASE, 'servers.startup', 'servers.reinstall'])
    reply('GET /api/servers/[0-9a-f-]+', { state: 'running' })
    const [startup, reinstall, wait, waitOff] = await job([
      { method: 'servers.startup.get', params: { server: rust.short_id } },
      { method: 'servers.reinstall', params: { server: rust.short_id } },
      { method: 'servers.waitFor', params: { server: rust.short_id, state: 'running', timeout: 1000 } },
      { method: 'servers.waitFor', params: { server: rust.short_id, state: 'offline', timeout: 1000 } },
    ])
    expect(startup.value.startup).toBe('./RustDedicated -batchmode')
    expect(reinstall.value).toEqual({ status: 'installing' })
    expect(calls.some((c) => c.method === 'POST' && c.path === `/api/servers/${rust.uuid}/reinstall`)).toBe(true)
    expect(wait.value).toEqual({ state: 'running', reached: true })
    expect(waitOff.value).toEqual({ state: 'running', reached: false })
    const [bad] = await job([{ method: 'servers.waitFor', params: { server: rust.short_id, state: 'exploded' } }])
    expect(bad.ok).toBe(false)
    const [act] = await sql`select actor_kind from activity where event = 'server.reinstall'`
    expect(act.actor_kind).toBe('plugin')
  })
})

describe('first-party ids', () => {
  const official = (o: Record<string, unknown> = {}) => pkg(manifest({ id: 'imperium.rust', name: 'Rust', ...o }))

  test('imperium. ids need a registry signature with a source under github.com/imperiumhq', async () => {
    const a = await boss()
    const bytes = official()
    const unsigned = await upload(a.cookie, bytes)
    expect(unsigned.status).toBe(403)
    expect(unsigned.data.error.code).toBe('reserved_id')
    expect((await upload(a.cookie, bytes, await registrySign(bytes, 'imperium.rust', '1.0.0'))).data.error.code).toBe('reserved_id')
    expect((await upload(a.cookie, bytes, await registrySign(bytes, 'imperium.rust', '1.0.0', { source: 'https://github.com/evil/plugin-rust' }))).data.error.code).toBe('reserved_id')
    const ok = await upload(a.cookie, bytes, await registrySign(bytes, 'imperium.rust', '1.0.0', { source: 'https://github.com/imperiumhq/plugin-rust' }))
    expect(ok.status).toBe(201)
    expect(ok.data.plugin).toMatchObject({ id: 'imperium.rust', signature: 'verified' })
    expect((await api('POST', '/admin/plugins/imperium.rust/enable', { cookie: a.cookie })).status).toBe(200)
  })

  test('a first-party row whose signature loses its source is turned off on recheck', async () => {
    const a = await boss()
    const bytes = official()
    await upload(a.cookie, bytes, await registrySign(bytes, 'imperium.rust', '1.0.0', { source: 'https://github.com/imperiumhq/plugin-rust' }))
    await sql`update plugins set signature_json = ${await registrySign(bytes, 'imperium.rust', '1.0.0')} where id = 'imperium.rust'`
    const r = await api('POST', '/admin/plugins/imperium.rust/enable', { cookie: a.cookie })
    expect(r.status).toBe(409)
    const [row] = await sql`select enabled, disabled_reason from plugins where id = 'imperium.rust'`
    expect(row.enabled).toBe(false)
    expect(row.disabled_reason).toContain('imperium. namespace')
  })
})

describe('capabilities', () => {
  test('list the calls the plugin may make, in routes and in the background', async () => {
    const { a } = await setup([...BASE, 'console.read', 'files.write'])
    const caps = (await api('GET', '/plugins/acme.notes/caps', { cookie: a.cookie })).data
    expect(caps).toMatchObject({ protocol: 1, trusted: false, games: ['rust'], match: null, background: false })
    expect(caps.permissions.sort()).toEqual([...BASE, 'console.read', 'files.write'].sort())
    expect(caps.methods).toContain('console.socket')
    expect(caps.methods).toContain('files.mkdir')
    expect(caps.methods).not.toContain('files.pull')
    expect(caps.methods).not.toContain('files.read')
    expect(caps.methods).not.toContain('servers.reinstall')
    await job([])
    const [bg] = await sql`select value from plugin_kv where plugin_id = 'acme.notes' and user_id is null and key = 'caps'`
    expect(bg.value.background).toBe(true)
    expect(bg.value.methods).not.toContain('console.socket')
    expect(bg.value.methods).toContain('servers.list')
  })
})

describe('daemon events', () => {
  test('installs and crashes reported by the node reach scoped plugins', async () => {
    const { w, rust } = await setup(BASE)
    const secret = token()
    await sql`update nodes set token_enc = ${await seal(secret)} where id = ${w.node}`
    const [n] = await sql`select uuid::text from nodes where id = ${w.node}`
    const headers = { authorization: `Bearer ${n.uuid}.${secret}` }
    const kv = async (key: string) => (await sql`select value from plugin_kv where plugin_id = 'acme.notes' and key = ${key}`)[0]?.value
    expect((await api('POST', `/daemon/servers/${w.server.uuid}/install`, { headers, body: { ok: true } })).status).toBe(200)
    await settled()
    expect(await kv('installed')).toBeUndefined()
    await api('POST', `/daemon/servers/${rust.uuid}/install`, { headers, body: { ok: false, error: 'steamcmd failed' } })
    await settled()
    expect(await kv('installed')).toMatchObject({ server: 'rust0001', uuid: rust.uuid, name: 'Rust main', ok: false, reinstall: false, error: 'steamcmd failed' })
    const crash = { server: rust.uuid, file: 'crash-1.log', reason: 'Segfault', exit_code: 139 }
    expect((await api('POST', '/daemon/crashes', { headers, body: crash })).status).toBe(201)
    await settled()
    expect(await kv('crashed')).toMatchObject({ server: 'rust0001', file: 'crash-1.log', reason: 'Segfault', exitCode: 139, oomKilled: false })
    await sql`delete from plugin_kv where key = 'crashed'`
    await api('POST', '/daemon/crashes', { headers, body: crash })
    await settled()
    expect(await kv('crashed')).toBeUndefined()
  })
})

describe('cron jobs', () => {
  test('run on their schedule in their timezone', async () => {
    await setup(BASE)
    const jobs = await sql`select job, every_ms::int, cron, timezone, next_run_at from plugin_jobs order by job`
    expect(jobs.map((j: any) => [j.job, j.every_ms, j.cron, j.timezone])).toEqual([['nightly', 0, '30 4 * * *', 'Europe/Berlin'], ['work', 60_000, null, null]])
    const next = new Date(jobs[0].next_run_at)
    expect(next.getTime()).toBeGreaterThan(Date.now())
    expect(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit' }).format(next)).toBe('04:30')
    await sql`update plugin_jobs set next_run_at = now() - interval '1 second' where job = 'nightly'`
    expect(await runDueJobs()).toBe(1)
    expect((await sql`select value from plugin_kv where key = 'nightly'`)[0].value).toBe(true)
    const [after] = await sql`select next_run_at, last_error from plugin_jobs where job = 'nightly'`
    expect(after.last_error).toBeNull()
    expect(new Date(after.next_run_at).getTime()).toBe(next.getTime())
  })

  test('bad schedules stop the plugin from starting', async () => {
    const a = await boss()
    for (const job of [`{ id: 'x', cron: '61 * * * *', run() {} }`, `{ id: 'x', cron: '0 4 * * *', every: '1h', run() {} }`, `{ id: 'x', cron: '0 4 * * *', timezone: 'Mars/Olympus', run() {} }`, `{ id: 'x', every: '1h', timezone: 'UTC', run() {} }`]) {
      await sql`delete from plugins`
      await upload(a.cookie, pkg(manifest({ permissions: BASE, server: 'server.js' }), { 'server.js': `export default { jobs: [${job}] }` }))
      const e = await api('POST', '/admin/plugins/acme.notes/enable', { cookie: a.cookie })
      expect(e.status, job).not.toBe(200)
    }
  })
})
