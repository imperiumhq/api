import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { sql } from '../src/lib/db'
import { ApiError } from '../src/lib/http'
import { clearCache, useFetch } from '../src/lib/sources/fetch'
import { settledWork } from '../src/lib/work'
import { gameVersion } from '../src/lib/sources/versions'
import { api, calls, reply, world } from './helpers'

type Hit = { url: string; init?: RequestInit }
const hits: Hit[] = []
const web = new Map<string, unknown>()

const on = (pattern: string, value: unknown) => web.set(pattern, value)

beforeEach(() => {
  hits.length = 0
  web.clear()
  clearCache()
  useFetch(async (url, init) => {
    hits.push({ url, init })
    for (const [k, v] of web) {
      if (!new RegExp(`^${k}$`).test(url)) continue
      const val = typeof v === 'function' ? (v as (u: string, i?: RequestInit) => unknown)(url, init) : v
      if (val instanceof Response) return val
      return Response.json(val)
    }
    return new Response('not found', { status: 404 })
  })
})

afterAll(() => useFetch())

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const MR = esc('https://api.modrinth.com/v2')
const H = esc('https://hangar.papermc.io/api/v1')
const STEAM_FILES = esc('https://api.steampowered.com/ISteamRemoteStorage/GetPublishedFileDetails/v1/')
const STEAM_COLLECTION = esc('https://api.steampowered.com/ISteamRemoteStorage/GetCollectionDetails/v1/')
const UMOD = esc('https://umod.org')

const daemon = (suffix: string) => calls.filter((c) => c.path.endsWith(suffix))

function mrVersion(id: string, project: string, number: string, date: string, type = 'release', loaders = ['paper']) {
  return { id, project_id: project, name: number, version_number: number, version_type: type, game_versions: ['1.21.4'], loaders, date_published: date, dependencies: [], files: [{ url: `https://cdn.modrinth.com/data/${project}/versions/${id}/x.jar`, filename: 'x.jar', primary: true, size: 1, hashes: {} }] }
}

async function install(serverId: string, row: { kind: string; source: string; projectId: string; versionId: string | null; versionName?: string | null; name: string; path?: string }) {
  const [r] = await sql`insert into content_installs (server_id, kind, source, project_id, version_id, version_name, name, path) values (${serverId}, ${row.kind}, ${row.source}, ${row.projectId}, ${row.versionId}, ${row.versionName ?? null}, ${row.name}, ${row.path ?? ''}) returning id::text`
  return r.id as string
}

function steamDetails(items: Record<string, { title: string; updated: number }>) {
  return (_: string, init?: RequestInit) => {
    const form = new URLSearchParams(String(init?.body ?? ''))
    const ids = [...form.entries()].filter(([k]) => k.startsWith('publishedfileids')).map(([, v]) => v)
    return { response: { publishedfiledetails: ids.map((id) => (items[id] ? { publishedfileid: id, result: 1, title: items[id]!.title, time_updated: items[id]!.updated } : { publishedfileid: id, result: 9 })) } }
  }
}

describe('latest versions', () => {
  test('modrinth rows are checked in two bulk requests, cached, and carry latestName', async () => {
    const w = await world()
    await install(w.server.id, { kind: 'plugin', source: 'modrinth', projectId: 'AAA', versionId: 'a1', versionName: '1.0', name: 'Alpha', path: 'plugins/a.jar' })
    await install(w.server.id, { kind: 'plugin', source: 'modrinth', projectId: 'BBB', versionId: 'b2', versionName: '2.0', name: 'Beta', path: 'plugins/b.jar' })
    on(`${MR}/projects\\?ids=.*`, [
      { id: 'AAA', slug: 'alpha', title: 'Alpha', project_type: 'plugin', versions: ['a1', 'a2', 'a3'] },
      { id: 'BBB', slug: 'beta', title: 'Beta', project_type: 'plugin', versions: ['b1', 'b2'] },
    ])
    on(`${MR}/versions\\?ids=.*`, [
      mrVersion('a1', 'AAA', '1.0', '2026-01-01T00:00:00Z'),
      mrVersion('a2', 'AAA', '1.1', '2026-02-01T00:00:00Z'),
      mrVersion('a3', 'AAA', '1.2-beta', '2026-03-01T00:00:00Z', 'beta'),
      mrVersion('b1', 'BBB', '1.0', '2026-01-01T00:00:00Z'),
      mrVersion('b2', 'BBB', '2.0', '2026-02-01T00:00:00Z'),
    ])
    const list = await api('GET', `/servers/${w.server.short_id}/content`, { cookie: w.cookie })
    expect(list.status).toBe(200)
    const alpha = list.data.find((x: { name: string }) => x.name === 'Alpha')
    expect(alpha).toMatchObject({ versionId: 'a1', versionName: '1.0', latest: 'a2', latestName: '1.1', dependsOn: [] })
    expect(list.data.find((x: { name: string }) => x.name === 'Beta')).toMatchObject({ latest: 'b2', latestName: '2.0' })
    expect(hits).toHaveLength(2)
    const ids = JSON.parse(new URL(hits[1]!.url).searchParams.get('ids')!)
    expect(ids.sort()).toEqual(['a1', 'a2', 'a3', 'b1', 'b2'])
    const updates = await api('POST', `/servers/${w.server.short_id}/content/updates`, { cookie: w.cookie })
    expect(updates.data.checked).toBe(2)
    expect(updates.data.items).toHaveLength(1)
    expect(updates.data.items[0]).toMatchObject({ name: 'Alpha', latest: 'a2', latestName: '1.1' })
    expect(hits).toHaveLength(2)
  })

  test('steam rows are checked in one request and named by their update time', async () => {
    const w = await world()
    await install(w.server.id, { kind: 'workshop', source: 'steam', projectId: '1111111', versionId: '100', name: 'Map' })
    await install(w.server.id, { kind: 'workshop', source: 'steam', projectId: '2222222', versionId: '200', name: 'Pack' })
    on(STEAM_FILES, steamDetails({ '1111111': { title: 'Map', updated: 1_700_000_000 }, '2222222': { title: 'Pack', updated: 200 } }))
    const list = await api('GET', `/servers/${w.server.short_id}/content`, { cookie: w.cookie })
    expect(list.data.find((x: { name: string }) => x.name === 'Map')).toMatchObject({ latest: '1700000000', latestName: new Date(1_700_000_000_000).toISOString() })
    expect(hits).toHaveLength(1)
  })

  test('hangar asks for the Release channel first, then falls back', async () => {
    const w = await world()
    const v = (name: string, channel: string) => ({ name, createdAt: '2026-01-01', channel: { name: channel }, platformDependencies: { PAPER: ['1.21.4'] }, downloads: { PAPER: { fileInfo: { name: `${name}.jar`, sizeBytes: 1, sha256Hash: 'x' }, externalUrl: null, downloadUrl: `https://hangarcdn.papermc.io/${name}.jar` } } })
    await install(w.server.id, { kind: 'plugin', source: 'hangar', projectId: 'ViaVersion', versionId: '5.0', name: 'ViaVersion', path: 'plugins/via.jar' })
    await install(w.server.id, { kind: 'plugin', source: 'hangar', projectId: 'Snappy', versionId: '0.1', name: 'Snappy', path: 'plugins/snappy.jar' })
    on(`${H}/projects/ViaVersion`, { name: 'ViaVersion', namespace: { owner: 'ViaVersion', slug: 'ViaVersion' } })
    on(`${H}/projects/Snappy`, { name: 'Snappy', namespace: { owner: 'me', slug: 'Snappy' } })
    on(`${H}/projects/ViaVersion/versions\\?.*channel=Release.*`, { result: [v('5.2.1', 'Release')] })
    on(`${H}/projects/Snappy/versions\\?.*channel=Release.*`, { result: [] })
    on(`${H}/projects/Snappy/versions\\?.*`, { result: [v('0.3-SNAPSHOT', 'Snapshot'), v('0.2', 'Beta')] })
    const list = await api('GET', `/servers/${w.server.short_id}/content`, { cookie: w.cookie })
    expect(list.data.find((x: { name: string }) => x.name === 'ViaVersion')).toMatchObject({ latest: '5.2.1', latestName: '5.2.1' })
    expect(list.data.find((x: { name: string }) => x.name === 'Snappy')).toMatchObject({ latest: '0.3-SNAPSHOT' })
    const q = new URL(hits.find((h) => h.url.includes('ViaVersion/versions'))!.url).searchParams
    expect(q.get('channel')).toBe('Release')
    expect(q.get('platformVersion')).toBe('1.21.4')
  })

  test('new year-style Minecraft versions are not read as 1.x', () => {
    expect(gameVersion('26.1.2', 'paper')).toBe('26.1.2')
    expect(gameVersion('1.21.4', 'paper')).toBe('1.21.4')
    expect(gameVersion('1.21.4-R0.1', 'paper')).toBe('1.21.4')
    expect(gameVersion('21.1.77', 'neoforge')).toBe('1.21.1')
  })
})

describe('workshop', () => {
  test('resolves a collection with item titles', async () => {
    const w = await world()
    on(STEAM_COLLECTION, { response: { collectiondetails: [{ publishedfileid: '3000000', result: 1, children: [{ publishedfileid: '1000002', sortorder: 2, filetype: 0 }, { publishedfileid: '1000001', sortorder: 1, filetype: 0 }, { publishedfileid: '1000009', sortorder: 3, filetype: 2 }] }] } })
    on(STEAM_FILES, steamDetails({ '3000000': { title: 'My pack', updated: 1 }, '1000001': { title: 'First', updated: 10 }, '1000002': { title: 'Second', updated: 20 } }))
    const r = await api('GET', `/servers/${w.server.short_id}/workshop/collection/3000000`, { cookie: w.cookie })
    expect(r.status).toBe(200)
    expect(r.data.title).toBe('My pack')
    expect(r.data.items.map((x: { id: string }) => x.id)).toEqual(['1000001', '1000002'])
    expect(r.data.items[0]).toMatchObject({ title: 'First', found: true })
    const body = new URLSearchParams(String(hits[0]!.init!.body))
    expect(body.get('publishedfileids[0]')).toBe('3000000')
    on(STEAM_COLLECTION, { response: { collectiondetails: [{ publishedfileid: '3000001', result: 9 }] } })
    expect((await api('GET', `/servers/${w.server.short_id}/workshop/collection/3000001`, { cookie: w.cookie })).status).toBe(404)
    expect((await api('GET', `/servers/${w.server.short_id}/workshop/collection/abc`, { cookie: w.cookie })).status).toBe(422)
  })

  test('saving a collection uses the template variable when there is one', async () => {
    const w = await world()
    const r = await api('PUT', `/servers/${w.server.short_id}/workshop/collection`, { cookie: w.cookie, body: { collection: '3000000' } })
    expect(r.data).toEqual({ collection: '3000000', savedTo: 'game-state', variable: null })
    const [st] = await sql`select value from server_game_state where key = 'workshop'`
    expect(st.value).toEqual({ collection: '3000000' })
    await sql`insert into template_variables (template_id, env, name, default_value) values (${w.template}, 'HOST_WORKSHOP_COLLECTION', 'Collection', '')`
    const again = await api('PUT', `/servers/${w.server.short_id}/workshop/collection`, { cookie: w.cookie, body: { collection: '3000001' } })
    expect(again.data).toEqual({ collection: '3000001', savedTo: 'variable', variable: 'HOST_WORKSHOP_COLLECTION' })
    const [v] = await sql`select sv.value from server_variables sv join template_variables t on t.id = sv.variable_id where t.env = 'HOST_WORKSHOP_COLLECTION'`
    expect(v.value).toBe('3000001')
    const put = calls.find((c) => c.method === 'PUT' && c.path === `/api/servers/${w.server.uuid}`)
    expect((put?.body as { env: Record<string, string> }).env.HOST_WORKSHOP_COLLECTION).toBe('3000001')
    expect((await api('PUT', `/servers/${w.server.short_id}/workshop/collection`, { cookie: w.cookie, body: { collection: 'nope' } })).status).toBe(422)
  })

  test('updating a workshop item refreshes its timestamp without touching files', async () => {
    const w = await world()
    const id = await install(w.server.id, { kind: 'workshop', source: 'steam', projectId: '1111111', versionId: '100', name: 'Old name' })
    on(STEAM_FILES, steamDetails({ '1111111': { title: 'Map', updated: 500 } }))
    const r = await api('PATCH', `/servers/${w.server.short_id}/content/${id}`, { cookie: w.cookie, body: { versionId: null } })
    expect(r.status).toBe(200)
    expect(r.data).toMatchObject({ versionId: '500', versionName: new Date(500_000).toISOString(), name: 'Map', latest: '500' })
    expect(calls).toHaveLength(0)
  })
})

describe('umod updates', () => {
  test('the old file stays until the new one is there', async () => {
    const w = await world()
    await sql`update servers set game = 'rust', software = 'oxide' where id = ${w.server.id}`
    const [r] = await sql`insert into content_installs (server_id, kind, source, project_id, version_id, version_name, name, path) values (${w.server.id}, 'plugin', 'umod', 'kits', '4.4.0', '4.4.0', 'Kits', 'oxide/plugins/Kits.cs') returning id::text`
    on(`${UMOD}/plugins/kits\\.json`, { name: 'Kits', title: 'Kits', slug: 'kits', latest_release_version: '4.4.1', download_url: 'https://umod.org/plugins/Kits.cs' })
    const done = await api('PATCH', `/servers/${w.server.short_id}/content/${r.id}`, { cookie: w.cookie, body: { versionId: '4.4.1' } })
    expect(done.status).toBe(200)
    expect(done.data).toMatchObject({ versionId: '4.4.1', path: 'oxide/plugins/Kits.cs' })
    expect(daemon('/files/pull')).toHaveLength(1)
    expect(daemon('/files/delete')).toHaveLength(0)
  })
})

describe('umod', () => {
  const kits = { name: 'Kits', title: 'Kits', slug: 'kits', description: 'Kits', author: 'k1lly0u', latest_release_version: '4.4.1', download_url: 'https://umod.org/plugins/Kits.cs', downloads: 10, icon_url: '', url: 'https://umod.org/plugins/kits' }

  async function rust() {
    const w = await world()
    await sql`update servers set game = 'rust', software = 'vanilla' where id = ${w.server.id}`
    return w
  }

  test('searches uMod for Rust plugins', async () => {
    const w = await rust()
    on(`${UMOD}/plugins/search\\.json\\?.*`, { data: [kits], current_page: 1, last_page: 3, total: 50 })
    const r = await api('GET', `/servers/${w.server.short_id}/content/search?source=umod&q=kits`, { cookie: w.cookie })
    expect(r.status).toBe(200)
    expect(r.data).toEqual({ items: [{ projectId: 'kits', name: 'Kits', description: 'Kits', author: 'k1lly0u', version: '4.4.1', downloads: 10, iconUrl: null, url: 'https://umod.org/plugins/kits' }], page: 1, pages: 3, total: 50 })
    const q = new URL(hits[0]!.url).searchParams
    expect(q.get('query')).toBe('kits')
    expect(q.getAll('categories[]')).toEqual(['rust'])
    expect((await api('GET', `/servers/${w.server.short_id}/content/search?source=modrinth&q=x`, { cookie: w.cookie })).status).toBe(422)
  })

  test('installs into oxide/plugins or carbon/plugins depending on the framework', async () => {
    const w = await rust()
    on(`${UMOD}/plugins/kits\\.json`, kits)
    reply('GET /api/servers/.*/files/list-directory', (c: { query?: Record<string, string> }) => (c.query?.directory === '/' ? [{ name: 'oxide' }, { name: 'server' }] : []))
    const r = await api('POST', `/servers/${w.server.short_id}/content`, { cookie: w.cookie, body: { kind: 'plugin', source: 'umod', projectId: 'kits' } })
    expect(r.status).toBe(201)
    expect(r.data.item).toMatchObject({ source: 'umod', projectId: 'kits', versionId: '4.4.1', path: 'oxide/plugins/Kits.cs' })
    expect(daemon('/files/pull')[0]!.body).toEqual({ directory: 'oxide/plugins', url: 'https://umod.org/plugins/Kits.cs', file_name: 'Kits.cs' })
    const list = await api('GET', `/servers/${w.server.short_id}/content`, { cookie: w.cookie })
    expect(list.data[0]).toMatchObject({ latest: '4.4.1', latestName: '4.4.1' })
    const off = await api('PATCH', `/servers/${w.server.short_id}/content/${r.data.item.id}`, { cookie: w.cookie, body: { enabled: false } })
    expect(off.data.path).toBe('oxide/plugins/Kits.cs.disabled')
    await sql`delete from content_installs`
    reply('GET /api/servers/.*/files/list-directory', [{ name: 'carbon' }])
    const carbon = await api('POST', `/servers/${w.server.short_id}/content`, { cookie: w.cookie, body: { kind: 'plugin', source: 'umod', projectId: 'kits' } })
    expect(carbon.data.item.path).toBe('carbon/plugins/Kits.cs')
  })

  test('refuses without a framework or on other games', async () => {
    const w = await rust()
    on(`${UMOD}/plugins/kits\\.json`, kits)
    reply('GET /api/servers/.*/files/list-directory', [])
    const r = await api('POST', `/servers/${w.server.short_id}/content`, { cookie: w.cookie, body: { kind: 'plugin', source: 'umod', projectId: 'kits' } })
    expect(r.status).toBe(422)
    expect(r.data.error.code).toBe('no_framework')
    expect(daemon('/files/pull')).toHaveLength(0)
    await sql`update servers set game = 'minecraft', software = 'paper' where id = ${w.server.id}`
    expect((await api('POST', `/servers/${w.server.short_id}/content`, { cookie: w.cookie, body: { kind: 'plugin', source: 'umod', projectId: 'kits' } })).status).toBe(422)
  })
})

describe('version changes', () => {
  async function paper() {
    const w = await world()
    await sql`insert into template_variables (template_id, env, name, default_value) values (${w.template}, 'MINECRAFT_VERSION', 'Version', 'latest'), (${w.template}, 'BUILD_NUMBER', 'Build', 'latest'), (${w.template}, 'SERVER_JARFILE', 'Jar', 'server.jar')`
    on(esc('https://fill.papermc.io/v3/projects/paper'), { versions: { '1.21': ['1.21.4', '1.21.3'] } })
    on(esc('https://api.purpurmc.org/v2/purpur'), { versions: ['1.21.3', '1.21.4'] })
    return w
  }

  test('backupFirst makes a locked backup before reinstalling', async () => {
    const w = await paper()
    await sql`update servers set backup_limit = 2 where id = ${w.server.id}`
    reply('POST /api/servers/.*/backup', { id: 'bk-1', bytes: 42 })
    reply('GET /api/servers/.*/backups', [{ id: 'bk-1', bytes: 42 }])
    const r = await api('POST', `/servers/${w.server.short_id}/versions`, { cookie: w.cookie, body: { version: '1.21.3', backupFirst: true } })
    expect(r.status).toBe(202)
    await settledWork()
    const [b] = await sql`select id::text, locked, ok, name from backups`
    expect(b).toMatchObject({ locked: true, ok: true, name: 'Before 1.21.3' })
    const { data: task } = await api('GET', `/servers/${w.server.short_id}/tasks/${r.data.task}`, { cookie: w.cookie })
    expect(task).toMatchObject({ state: 'running', step: 'install', result: { version: '1.21.3', backup: b.id } })
    const order = calls.map((c) => c.path.split('/').pop())
    expect(order.indexOf('backup')).toBeLessThan(order.indexOf('reinstall'))
  })

  test('backupFirst fails cleanly when the node is unreachable', async () => {
    const w = await paper()
    await sql`update servers set backup_limit = 2 where id = ${w.server.id}`
    reply('POST /api/servers/.*/backup', () => {
      throw new ApiError(503, 'node_offline', 'The node is not answering right now.')
    })
    const r = await api('POST', `/servers/${w.server.short_id}/versions`, { cookie: w.cookie, body: { version: '1.21.3', backupFirst: true } })
    expect(r.status).toBe(202)
    await settledWork()
    const { data: task } = await api('GET', `/servers/${w.server.short_id}/tasks/${r.data.task}`, { cookie: w.cookie })
    expect(task.state).toBe('failed')
    expect(task.error).toContain('nothing was changed')
    expect((await sql`select status from servers`)[0].status).toBeNull()
    const [s] = await sql`select version from servers where id = ${w.server.id}`
    expect(s.version).toBe('1.21.4')
    expect(await sql`select 1 from server_variables`).toHaveLength(0)
    expect(daemon('/reinstall')).toHaveLength(0)
    await sql`update servers set backup_limit = 0 where id = ${w.server.id}`
    expect((await api('POST', `/servers/${w.server.short_id}/versions`, { cookie: w.cookie, body: { version: '1.21.3', backupFirst: true } })).status).toBe(409)
  })

  test('switches software to another template of the same game', async () => {
    const w = await paper()
    const [jar] = await sql`select id from template_variables where env = 'SERVER_JARFILE'`
    await sql`insert into server_variables (server_id, variable_id, value) values (${w.server.id}, ${jar.id}, 'custom.jar')`
    const [purpur] = await sql`insert into templates (game, software, name, startup, images) values ('minecraft', 'purpur', 'Purpur', 'java -jar purpur.jar', ${[{ label: 'java21', image: 'ghcr.io/imperiumhq/java:21' }]}) returning id::text`
    await sql`insert into template_variables (template_id, env, name, default_value) values (${purpur.id}, 'MINECRAFT_VERSION', 'Version', 'latest'), (${purpur.id}, 'SERVER_JARFILE', 'Jar', 'server.jar')`
    await sql`insert into templates (game, software, name, startup, images) values ('rust', 'carbon', 'Carbon', 'x', ${[{ label: 'a', image: 'b' }]})`
    expect((await api('POST', `/servers/${w.server.short_id}/versions`, { cookie: w.cookie, body: { version: '1.21.3', software: 'carbon' } })).status).toBe(422)
    const r = await api('POST', `/servers/${w.server.short_id}/versions`, { cookie: w.cookie, body: { version: '1.21.3', software: 'purpur' } })
    expect(r.status).toBe(202)
    expect(r.data).toMatchObject({ software: 'purpur', version: '1.21.3', template: purpur.id, variables: { MINECRAFT_VERSION: '1.21.3' } })
    await settledWork()
    const [s] = await sql`select template_id::text, software, startup, image, version from servers where id = ${w.server.id}`
    expect(s).toEqual({ template_id: purpur.id, software: 'purpur', startup: 'java -jar purpur.jar', image: 'ghcr.io/imperiumhq/java:21', version: '1.21.3' })
    const vars = await sql`select v.env, sv.value from server_variables sv join template_variables v on v.id = sv.variable_id where v.template_id = ${purpur.id} order by v.env`
    expect(vars).toEqual([{ env: 'MINECRAFT_VERSION', value: '1.21.3' }, { env: 'SERVER_JARFILE', value: 'custom.jar' }])
    expect(await sql`select 1 from server_variables sv join template_variables v on v.id = sv.variable_id where v.template_id = ${w.template}`).toHaveLength(0)
    expect(daemon('/reinstall')).toHaveLength(1)
  })
})

describe('game-state sync', () => {
  test('only what changed is written, and the values of Startup are shown', async () => {
    const w = await world()
    await sql`insert into template_variables (template_id, env, name, default_value, rules) values (${w.template}, 'STEAM_BRANCH', 'Branch', 'public', 'nullable|string'), (${w.template}, 'AUTO_UPDATE', 'Update', '0', 'required|in:0,1')`
    const [branch] = await sql`select id from template_variables where env = 'STEAM_BRANCH'`
    await sql`insert into server_variables (server_id, variable_id, value) values (${w.server.id}, ${branch.id}, 'staging')`
    const path = `/servers/${w.server.short_id}/game-state/steam`
    const now = async () => (await api('GET', path, { cookie: w.cookie })).data.current
    expect(await now()).toEqual({ branch: 'staging', autoUpdate: '0' })
    const r = await api('PUT', path, { cookie: w.cookie, body: { value: { branch: 'public', autoUpdate: true }, fields: ['autoUpdate'] } })
    expect(r.data.variables).toEqual(['AUTO_UPDATE'])
    expect(await now()).toEqual({ branch: 'staging', autoUpdate: '1' })
    await api('PUT', path, { cookie: w.cookie, body: { value: { branch: 'public', autoUpdate: false } } })
    expect(await now()).toEqual({ branch: 'staging', autoUpdate: '0' })
    await api('PUT', path, { cookie: w.cookie, body: { value: { branch: 'beta', autoUpdate: false } } })
    expect(await now()).toEqual({ branch: 'beta', autoUpdate: '0' })
  })

  test('steam settings land in matching template variables', async () => {
    const w = await world()
    await sql`insert into template_variables (template_id, env, name, default_value, rules) values (${w.template}, 'STEAM_BRANCH', 'Branch', 'public', 'nullable|string'), (${w.template}, 'AUTO_UPDATE', 'Update', '0', 'required|in:0,1')`
    const r = await api('PUT', `/servers/${w.server.short_id}/game-state/steam`, { cookie: w.cookie, body: { value: { branch: 'staging', autoUpdate: true, other: 1 } } })
    expect(r.status).toBe(200)
    expect(r.data.variables.sort()).toEqual(['AUTO_UPDATE', 'STEAM_BRANCH'])
    const vars = await sql`select v.env, sv.value from server_variables sv join template_variables v on v.id = sv.variable_id order by v.env`
    expect(vars).toEqual([{ env: 'AUTO_UPDATE', value: '1' }, { env: 'STEAM_BRANCH', value: 'staging' }])
    const plain = await api('PUT', `/servers/${w.server.short_id}/game-state/cfx`, { cookie: w.cookie, body: { value: { branch: 'x' } } })
    expect(plain.data.variables).toEqual([])
  })
})
