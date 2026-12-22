import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { deflateRawSync } from 'node:zlib'
import { sql } from '../src/lib/db'
import { updateSettings } from '../src/lib/settings'
import { settledWork } from '../src/lib/work'
import { clearCache, useFetch, USER_AGENT } from '../src/lib/sources/fetch'
import { entries, index, read, serverFiles } from '../src/lib/sources/mrpack'
import { api, calls, reply, signIn, user, world } from './helpers'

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
      const val = typeof v === 'function' ? (v as (u: string) => unknown)(url) : v
      if (val instanceof Uint8Array) return new Response(new Blob([val as Uint8Array<ArrayBuffer>]), { status: 200 })
      if (val instanceof Response) return val
      return Response.json(val)
    }
    return new Response('not found', { status: 404 })
  })
})

afterAll(() => useFetch())

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const MR = esc('https://api.modrinth.com/v2')

function mrVersion(id: string, project: string, filename: string, deps: { project_id: string; version_id?: string | null; dependency_type: string }[] = [], number = '1.0.0') {
  return { id, project_id: project, name: number, version_number: number, version_type: 'release', game_versions: ['1.21.4'], loaders: ['paper'], date_published: '2026-01-01T00:00:00Z', dependencies: deps.map((d) => ({ version_id: null, ...d })), files: [{ url: `https://cdn.modrinth.com/data/${project}/versions/${id}/${filename}`, filename, primary: true, size: 10, hashes: { sha512: `sha-${id}`, sha1: 'x' } }] }
}

async function member(serverId: string, permissions: string[]) {
  const u = await user()
  await sql`insert into server_members (server_id, user_id, permissions) values (${serverId}, ${u.id}, ${permissions})`
  return signIn(u.id)
}

const daemon = (suffix: string) => calls.filter((c) => c.path.endsWith(suffix))

function zip(files: Record<string, string>, deflate = true): Uint8Array {
  const enc = new TextEncoder()
  const locals: Uint8Array[] = []
  const centrals: Uint8Array[] = []
  let offset = 0
  for (const [name, text] of Object.entries(files)) {
    const n = enc.encode(name)
    const rawData = enc.encode(text)
    const data = deflate ? new Uint8Array(deflateRawSync(rawData)) : rawData
    const lh = new Uint8Array(30 + n.length + data.length)
    const lv = new DataView(lh.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(8, deflate ? 8 : 0, true)
    lv.setUint32(18, data.length, true)
    lv.setUint32(22, rawData.length, true)
    lv.setUint16(26, n.length, true)
    lh.set(n, 30)
    lh.set(data, 30 + n.length)
    const ch = new Uint8Array(46 + n.length)
    const cv = new DataView(ch.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(10, deflate ? 8 : 0, true)
    cv.setUint32(20, data.length, true)
    cv.setUint32(24, rawData.length, true)
    cv.setUint16(28, n.length, true)
    cv.setUint32(42, offset, true)
    ch.set(n, 46)
    locals.push(lh)
    centrals.push(ch)
    offset += lh.length
  }
  const cdSize = centrals.reduce((s, c) => s + c.length, 0)
  const end = new Uint8Array(22)
  const ev = new DataView(end.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(8, centrals.length, true)
  ev.setUint16(10, centrals.length, true)
  ev.setUint32(12, cdSize, true)
  ev.setUint32(16, offset, true)
  const all = new Uint8Array(offset + cdSize + 22)
  let p = 0
  for (const part of [...locals, ...centrals, end]) {
    all.set(part, p)
    p += part.length
  }
  return all
}

const packIndex = {
  formatVersion: 1,
  game: 'minecraft',
  versionId: '2.0',
  name: 'Tiny Pack',
  dependencies: { minecraft: '1.21.1', 'fabric-loader': '0.16.9' },
  files: [
    { path: 'mods/sodium.jar', hashes: { sha512: 'aaa', sha1: 'b' }, env: { client: 'required', server: 'unsupported' }, downloads: ['https://cdn.modrinth.com/data/sodium.jar'] },
    { path: 'mods/lithium.jar', hashes: { sha512: 'ccc', sha1: 'd' }, env: { client: 'optional', server: 'required' }, downloads: ['https://cdn.modrinth.com/data/lithium.jar'] },
    { path: 'config/ferrite.toml', hashes: { sha512: 'eee', sha1: 'f' }, downloads: ['https://cdn.modrinth.com/data/ferrite.toml'] },
    { path: 'mods/sketchy.jar', hashes: { sha512: 'ggg', sha1: 'h' }, downloads: ['https://evil.example.com/sketchy.jar'] },
    { path: '../escape.jar', hashes: { sha512: 'iii', sha1: 'j' }, downloads: ['https://cdn.modrinth.com/data/escape.jar'] },
  ],
}

describe('mrpack reader', () => {
  test('reads deflated and stored entries', () => {
    for (const deflate of [true, false]) {
      const buf = zip({ 'modrinth.index.json': JSON.stringify(packIndex), 'overrides/config/a.txt': 'one', 'server-overrides/config/a.txt': 'two', 'overrides/options.txt': 'x', 'overrides/../bad': 'no' }, deflate)
      const list = entries(buf)
      expect(list.map((e) => e.name)).toContain('overrides/config/a.txt')
      expect(new TextDecoder().decode(read(buf, list.find((e) => e.name === 'server-overrides/config/a.txt')!))).toBe('two')
      const { index: idx, overrides } = index(buf)
      expect(idx.name).toBe('Tiny Pack')
      expect(overrides.sort()).toEqual(['overrides/options.txt', 'server-overrides/config/a.txt'])
      const { keep, skipped } = serverFiles(idx)
      expect(keep.map((f) => f.path)).toEqual(['mods/lithium.jar', 'config/ferrite.toml', 'mods/sketchy.jar'])
      expect(skipped).toEqual(['mods/sodium.jar', '../escape.jar'])
    }
  })

  test('rejects things that are not modpacks', () => {
    expect(() => index(new TextEncoder().encode('hello'))).toThrow('damaged')
    expect(() => index(zip({ 'readme.txt': 'hi' }))).toThrow('modrinth.index.json')
  })
})

describe('installing content', () => {
  test('installs a Modrinth plugin into plugins with its hash', async () => {
    const w = await world()
    on(`${MR}/project/(luckperms|Vebnzrzj)`, { id: 'Vebnzrzj', slug: 'luckperms', title: 'LuckPerms', project_type: 'plugin' })
    on(`${MR}/project/Vebnzrzj/version\\?.*`, [mrVersion('v1', 'Vebnzrzj', 'LuckPerms-Bukkit-5.4.jar')])
    const r = await api('POST', `/servers/${w.server.short_id}/content`, { cookie: w.cookie, body: { kind: 'plugin', source: 'modrinth', projectId: 'luckperms' } })
    expect(r.status).toBe(201)
    expect(r.data.item).toMatchObject({ kind: 'plugin', source: 'modrinth', projectId: 'Vebnzrzj', versionId: 'v1', name: 'LuckPerms', path: 'plugins/LuckPerms-Bukkit-5.4.jar', enabled: true })
    const q = new URL(hits.find((h) => h.url.includes('/version?'))!.url).searchParams
    expect(JSON.parse(q.get('loaders')!)).toEqual(['paper', 'spigot', 'bukkit'])
    expect(JSON.parse(q.get('game_versions')!)).toEqual(['1.21.4'])
    expect((hits[0]!.init!.headers as Record<string, string>)['user-agent']).toBe(USER_AGENT)
    expect(daemon('/files/pull')[0]!.body).toEqual({ directory: 'plugins', url: 'https://cdn.modrinth.com/data/Vebnzrzj/versions/v1/LuckPerms-Bukkit-5.4.jar', file_name: 'LuckPerms-Bukkit-5.4.jar', sha512: 'sha-v1' })
    const [row] = await sql`select sha512 from content_installs`
    expect(row.sha512).toBe('sha-v1')
    const again = await api('POST', `/servers/${w.server.short_id}/content`, { cookie: w.cookie, body: { kind: 'plugin', source: 'modrinth', projectId: 'luckperms' } })
    expect(again.status).toBe(409)
    const list = await api('GET', `/servers/${w.server.short_id}/content?kind=plugin`, { cookie: w.cookie })
    expect(list.data).toHaveLength(1)
    expect(list.data[0].latest).toBe('v1')
  })

  test('mods need a mod loader', async () => {
    const w = await world()
    const r = await api('POST', `/servers/${w.server.short_id}/content`, { cookie: w.cookie, body: { kind: 'mod', source: 'modrinth', projectId: 'lithium' } })
    expect(r.status).toBe(422)
    expect(r.data.error.message).toContain('Fabric')
    expect(hits).toHaveLength(0)
  })

  test('installs required Modrinth dependencies and guards removal', async () => {
    const w = await world()
    await sql`update servers set software = 'fabric', version = '1.21.4' where id = ${w.server.id}`
    on(`${MR}/project/modmenu`, { id: 'mOgUt4GM', slug: 'modmenu', title: 'Mod Menu', project_type: 'mod' })
    on(`${MR}/project/mOgUt4GM/version\\?.*`, [mrVersion('mm1', 'mOgUt4GM', 'modmenu.jar', [{ project_id: 'P7dR8mSH', dependency_type: 'required' }, { project_id: 'optional1', dependency_type: 'optional' }])])
    on(`${MR}/project/P7dR8mSH`, { id: 'P7dR8mSH', slug: 'fabric-api', title: 'Fabric API', project_type: 'mod' })
    on(`${MR}/project/P7dR8mSH/version\\?.*`, [mrVersion('fa1', 'P7dR8mSH', 'fabric-api.jar')])
    const r = await api('POST', `/servers/${w.server.short_id}/content`, { cookie: w.cookie, body: { kind: 'mod', source: 'modrinth', projectId: 'modmenu' } })
    expect(r.status).toBe(201)
    expect(r.data.dependencies.map((d: { name: string }) => d.name)).toEqual(['Fabric API'])
    expect(r.data.missing).toEqual([])
    expect(r.data.item.dependsOn).toEqual([r.data.dependencies[0].id])
    expect(daemon('/files/pull').map((c) => (c.body as { file_name: string }).file_name)).toEqual(['fabric-api.jar', 'modmenu.jar'])
    const dep = r.data.dependencies[0].id
    const refused = await api('DELETE', `/servers/${w.server.short_id}/content/${dep}`, { cookie: w.cookie })
    expect(refused.status).toBe(409)
    expect(refused.data.error.message).toContain('Mod Menu')
    const forced = await api('DELETE', `/servers/${w.server.short_id}/content/${dep}`, { cookie: w.cookie, body: { force: true } })
    expect(forced.status).toBe(204)
    expect(daemon('/files/delete')[0]!.body).toEqual({ root: 'mods', files: ['fabric-api.jar'] })
    const [mm] = await sql`select depends_on::text[] as d from content_installs where id = ${r.data.item.id}`
    expect(mm.d).toEqual([])
  })

  test('a dependency already installed is linked, not pulled again', async () => {
    const w = await world()
    await sql`update servers set software = 'fabric' where id = ${w.server.id}`
    const [fa] = await sql`insert into content_installs (server_id, kind, source, project_id, name, path) values (${w.server.id}, 'mod', 'modrinth', 'P7dR8mSH', 'Fabric API', 'mods/fabric-api.jar') returning id::text`
    on(`${MR}/project/modmenu`, { id: 'mOgUt4GM', slug: 'modmenu', title: 'Mod Menu', project_type: 'mod' })
    on(`${MR}/project/mOgUt4GM/version\\?.*`, [mrVersion('mm1', 'mOgUt4GM', 'modmenu.jar', [{ project_id: 'P7dR8mSH', dependency_type: 'required' }, { project_id: 'gone', dependency_type: 'required' }])])
    const r = await api('POST', `/servers/${w.server.short_id}/content`, { cookie: w.cookie, body: { kind: 'mod', source: 'modrinth', projectId: 'modmenu' } })
    expect(r.status).toBe(201)
    expect(r.data.item.dependsOn).toEqual([fa.id])
    expect(r.data.missing).toEqual(['gone'])
    expect(daemon('/files/pull')).toHaveLength(1)
  })

  test('datapacks go into the world datapacks folder and disable by moving out', async () => {
    const w = await world()
    on(`${MR}/project/terralith`, { id: 'terra1', slug: 'terralith', title: 'Terralith', project_type: 'datapack' })
    on(`${MR}/project/terra1/version\\?.*`, [mrVersion('t1', 'terra1', 'Terralith.zip')])
    const r = await api('POST', `/servers/${w.server.short_id}/content`, { cookie: w.cookie, body: { kind: 'datapack', source: 'modrinth', projectId: 'terralith', world: 'survival' } })
    expect(r.status).toBe(201)
    expect(r.data.item.path).toBe('survival/datapacks/Terralith.zip')
    expect(JSON.parse(new URL(hits[1]!.url).searchParams.get('loaders')!)).toEqual(['datapack'])
    const off = await api('PATCH', `/servers/${w.server.short_id}/content/${r.data.item.id}`, { cookie: w.cookie, body: { enabled: false } })
    expect(off.data).toMatchObject({ enabled: false, path: 'survival/disabled-datapacks/Terralith.zip' })
    const on_ = await api('PATCH', `/servers/${w.server.short_id}/content/${r.data.item.id}`, { cookie: w.cookie, body: { enabled: true } })
    expect(on_.data.path).toBe('survival/datapacks/Terralith.zip')
    expect(daemon('/files/rename').map((c) => c.body)).toEqual([
      { root: '/', files: [{ from: 'survival/datapacks/Terralith.zip', to: 'survival/disabled-datapacks/Terralith.zip' }] },
      { root: '/', files: [{ from: 'survival/disabled-datapacks/Terralith.zip', to: 'survival/datapacks/Terralith.zip' }] },
    ])
    expect((await api('POST', `/servers/${w.server.short_id}/content`, { cookie: w.cookie, body: { kind: 'datapack', source: 'modrinth', projectId: 'x', world: '../etc' } })).status).toBe(422)
  })

  test('plugins disable with a .disabled suffix and update to a new version', async () => {
    const w = await world()
    on(`${MR}/project/(luckperms|Vebnzrzj)`, { id: 'Vebnzrzj', slug: 'luckperms', title: 'LuckPerms', project_type: 'plugin' })
    on(`${MR}/project/Vebnzrzj/version\\?.*`, [mrVersion('v2', 'Vebnzrzj', 'LuckPerms-5.5.jar', [], '5.5'), mrVersion('v1', 'Vebnzrzj', 'LuckPerms-5.4.jar', [], '5.4')])
    on(`${MR}/version/v1`, mrVersion('v1', 'Vebnzrzj', 'LuckPerms-5.4.jar', [], '5.4'))
    const r = await api('POST', `/servers/${w.server.short_id}/content`, { cookie: w.cookie, body: { kind: 'plugin', source: 'modrinth', projectId: 'luckperms', versionId: 'v1' } })
    expect(r.data.item.versionId).toBe('v1')
    const off = await api('PATCH', `/servers/${w.server.short_id}/content/${r.data.item.id}`, { cookie: w.cookie, body: { enabled: false } })
    expect(off.data.path).toBe('plugins/LuckPerms-5.4.jar.disabled')
    const updates = await api('POST', `/servers/${w.server.short_id}/content/updates`, { cookie: w.cookie })
    expect(updates.data.checked).toBe(1)
    expect(updates.data.items).toHaveLength(1)
    expect(updates.data.items[0]).toMatchObject({ versionId: 'v1', latest: 'v2', latestName: '5.5' })
    calls.length = 0
    const up = await api('PATCH', `/servers/${w.server.short_id}/content/${r.data.item.id}`, { cookie: w.cookie, body: { versionId: null } })
    expect(up.status).toBe(200)
    expect(up.data).toMatchObject({ versionId: 'v2', path: 'plugins/LuckPerms-5.5.jar.disabled', enabled: false })
    expect(daemon('/files/pull')[0]!.body).toMatchObject({ directory: 'plugins', file_name: 'LuckPerms-5.5.jar.disabled', sha512: 'sha-v2' })
    expect(daemon('/files/delete')[0]!.body).toEqual({ root: 'plugins', files: ['LuckPerms-5.4.jar.disabled'] })
    expect((await api('POST', `/servers/${w.server.short_id}/content/updates`, { cookie: w.cookie })).data.items).toHaveLength(0)
  })

  test('hangar plugins', async () => {
    const w = await world()
    const H = esc('https://hangar.papermc.io/api/v1')
    on(`${H}/projects/ViaVersion`, { name: 'ViaVersion', namespace: { owner: 'ViaVersion', slug: 'ViaVersion' } })
    on(`${H}/projects/ViaVersion/versions\\?.*`, { result: [{ name: '5.2.1', createdAt: '2026-01-01', channel: { name: 'Release' }, platformDependencies: { PAPER: ['1.21.4'] }, downloads: { PAPER: { fileInfo: { name: 'ViaVersion-5.2.1.jar', sizeBytes: 1, sha256Hash: 'x' }, externalUrl: null, downloadUrl: 'https://hangarcdn.papermc.io/plugins/ViaVersion/ViaVersion/versions/5.2.1/PAPER/ViaVersion-5.2.1.jar' } } }] })
    const r = await api('POST', `/servers/${w.server.short_id}/content`, { cookie: w.cookie, body: { kind: 'plugin', source: 'hangar', projectId: 'ViaVersion/ViaVersion' } })
    expect(r.status).toBe(201)
    expect(r.data.item).toMatchObject({ projectId: 'ViaVersion', versionId: '5.2.1', path: 'plugins/ViaVersion-5.2.1.jar' })
    const vq = new URL(hits.find((h) => h.url.includes('/versions?'))!.url).searchParams
    expect(vq.get('platform')).toBe('PAPER')
    expect(vq.get('platformVersion')).toBe('1.21.4')
  })

  test('curseforge needs a key, then uses it', async () => {
    const w = await world()
    await sql`update servers set software = 'neoforge', version = '1.21.1' where id = ${w.server.id}`
    const r = await api('POST', `/servers/${w.server.short_id}/content`, { cookie: w.cookie, body: { kind: 'mod', source: 'curseforge', projectId: '238222' } })
    expect(r.status).toBe(422)
    expect(r.data.error.code).toBe('curseforge_key')
    expect(hits).toHaveLength(0)
    await updateSettings({ integrations: { curseforgeKey: 'cf-secret' } }, w.owner.id)
    const C = esc('https://api.curseforge.com/v1')
    on(`${C}/mods/238222`, { data: { id: 238222, name: 'JEI', slug: 'jei' } })
    on(`${C}/mods/238222/files\\?.*`, { data: [{ id: 5101366, modId: 238222, displayName: 'jei-1.21.1-neoforge-19.21', fileName: 'jei-1.21.1-neoforge-19.21.jar', downloadUrl: 'https://edge.forgecdn.net/files/5101/366/jei-1.21.1-neoforge-19.21.jar', releaseType: 1, gameVersions: ['1.21.1'], hashes: [], dependencies: [] }] })
    const ok = await api('POST', `/servers/${w.server.short_id}/content`, { cookie: w.cookie, body: { kind: 'mod', source: 'curseforge', projectId: '238222' } })
    expect(ok.status).toBe(201)
    expect((hits.at(-1)!.init!.headers as Record<string, string>)['x-api-key']).toBe('cf-secret')
    const fq = new URL(hits.find((h) => h.url.includes('/files?'))!.url).searchParams
    expect(fq.get('modLoaderType')).toBe('6')
    expect(daemon('/files/pull')[0]!.body).toMatchObject({ directory: 'mods', url: 'https://edge.forgecdn.net/files/5101/366/jei-1.21.1-neoforge-19.21.jar' })
  })

  test('curseforge files of an author who blocks other downloads are refused', async () => {
    const w = await world()
    await sql`update servers set software = 'neoforge', version = '1.21.1' where id = ${w.server.id}`
    await updateSettings({ integrations: { curseforgeKey: 'cf-secret' } }, w.owner.id)
    const C = esc('https://api.curseforge.com/v1')
    on(`${C}/mods/300`, { data: { id: 300, name: 'Closed', slug: 'closed' } })
    on(`${C}/mods/300/files\\?.*`, { data: [{ id: 9, modId: 300, displayName: 'Closed 1.0', fileName: 'closed.jar', downloadUrl: null, releaseType: 1, gameVersions: ['1.21.1'], hashes: [], dependencies: [] }] })
    const r = await api('POST', `/servers/${w.server.short_id}/content`, { cookie: w.cookie, body: { kind: 'mod', source: 'curseforge', projectId: '300' } })
    expect(r.status).toBe(422)
    expect(r.data.error.code).toBe('author_blocked')
    expect(daemon('/files/pull')).toHaveLength(0)
  })

  test('upload just records a file', async () => {
    const w = await world()
    const r = await api('POST', `/servers/${w.server.short_id}/content`, { cookie: w.cookie, body: { kind: 'plugin', source: 'upload', path: 'plugins/Custom.jar' } })
    expect(r.status).toBe(201)
    expect(r.data.item).toMatchObject({ name: 'Custom.jar', path: 'plugins/Custom.jar', source: 'upload' })
    expect(daemon('/files/pull')).toHaveLength(0)
    expect((await api('POST', `/servers/${w.server.short_id}/content`, { cookie: w.cookie, body: { kind: 'plugin', source: 'upload', path: '../x.jar' } })).status).toBe(422)
  })

  test('permissions', async () => {
    const w = await world()
    const reader = await member(w.server.id, ['content.read'])
    expect((await api('GET', `/servers/${w.server.short_id}/content`, { cookie: reader })).status).toBe(200)
    expect((await api('POST', `/servers/${w.server.short_id}/content`, { cookie: reader, body: { kind: 'plugin', source: 'upload', path: 'plugins/a.jar' } })).status).toBe(403)
    const installer = await member(w.server.id, ['content.install'])
    const made = await api('POST', `/servers/${w.server.short_id}/content`, { cookie: installer, body: { kind: 'plugin', source: 'upload', path: 'plugins/a.jar' } })
    expect(made.status).toBe(201)
    expect((await api('DELETE', `/servers/${w.server.short_id}/content/${made.data.item.id}`, { cookie: installer })).status).toBe(403)
    expect((await api('POST', `/servers/${w.server.short_id}/content/modpack`, { cookie: installer, body: { source: 'modrinth', projectId: 'x', versionId: 'y' } })).status).toBe(403)
    expect((await api('GET', `/servers/${w.server.short_id}/versions`, { cookie: installer })).status).toBe(403)
    const stranger = await signIn((await user()).id)
    expect((await api('GET', `/servers/${w.server.short_id}/content`, { cookie: stranger })).status).toBe(404)
  })
})

describe('modpacks', () => {
  test('installs server files, skips client-only and foreign hosts, applies overrides', async () => {
    const w = await world()
    const pack = zip({ 'modrinth.index.json': JSON.stringify(packIndex), 'overrides/config/a.txt': 'one', 'server-overrides/config/a.txt': 'two', 'overrides/server.properties': 'motd=x' })
    on(`${MR}/project/tiny`, { id: 'tinyid', slug: 'tiny', title: 'Tiny', project_type: 'modpack' })
    on(`${MR}/version/pv1`, { ...mrVersion('pv1', 'tinyid', 'Tiny-2.0.mrpack', [], '2.0'), files: [{ url: 'https://cdn.modrinth.com/data/tinyid/versions/pv1/Tiny-2.0.mrpack', filename: 'Tiny-2.0.mrpack', primary: true, size: pack.length, hashes: {} }] })
    on(esc('https://cdn.modrinth.com/data/tinyid/versions/pv1/Tiny-2.0.mrpack'), pack)
    reply('GET /api/servers/.*/files/list-directory', (c: { query?: Record<string, string> }) => (c.query?.directory === 'config' ? [{ name: 'a.txt' }] : []))
    reply('POST /api/servers/.*/backup', { id: 'bk-1', bytes: 9 })
    reply('GET /api/servers/.*/backups', [{ id: 'bk-1', bytes: 9 }])
    const r = await api('POST', `/servers/${w.server.short_id}/content/modpack`, { cookie: w.cookie, body: { source: 'modrinth', projectId: 'tiny', versionId: 'pv1', backupFirst: true, clean: false } })
    expect(r.status).toBe(202)
    expect(r.data).toMatchObject({ state: 'running', installed: 0, skippedFiles: [], failed: [], warnings: [expect.stringContaining('still being installed')] })
    await settledWork()
    const { data: task } = await api('GET', `/servers/${w.server.short_id}/tasks/${r.data.task}`, { cookie: w.cookie })
    expect(task).toMatchObject({ kind: 'modpack', state: 'done', subject: 'Tiny', step: null, error: null })
    expect(task.result).toMatchObject({ installed: 2, skipped: 3, overrides: 2, software: 'fabric', version: '1.21.1', loader: '0.16.9' })
    expect(task.result.skippedFiles.sort()).toEqual(['../escape.jar', 'mods/sketchy.jar', 'mods/sodium.jar'])
    const pulls = daemon('/files/pull').map((c) => c.body as Record<string, string>)
    expect(pulls.filter((p) => p.directory !== '.imperium-modpack')).toEqual(
      expect.arrayContaining([
        { directory: 'mods', url: 'https://cdn.modrinth.com/data/lithium.jar', file_name: 'lithium.jar', sha512: 'ccc' },
        { directory: 'config', url: 'https://cdn.modrinth.com/data/ferrite.toml', file_name: 'ferrite.toml', sha512: 'eee' },
      ]),
    )
    expect(pulls.some((p) => p.url.includes('evil'))).toBe(false)
    expect(daemon('/files/decompress')[0]!.body).toEqual({ root: '.imperium-modpack', file: 'pack.zip' })
    const rename = daemon('/files/rename')[0]!.body as { files: { from: string; to: string }[] }
    expect(rename.files.sort((a, b) => a.to.localeCompare(b.to))).toEqual([
      { from: '.imperium-modpack/server-overrides/config/a.txt', to: 'config/a.txt' },
      { from: '.imperium-modpack/overrides/server.properties', to: 'server.properties' },
    ])
    expect(daemon('/files/delete').map((c) => c.body)).toEqual([{ root: 'config', files: ['a.txt'], trash: true, offline: true, spare: 20 * 1024 ** 3 }, { root: '/', files: ['.imperium-modpack'] }])
    expect(daemon('/backup')).toHaveLength(1)
    const [s] = await sql`select software, version from servers where id = ${w.server.id}`
    expect(s).toEqual({ software: 'fabric', version: '1.21.1' })
    const [row] = await sql`select kind, name, files from content_installs where kind = 'modpack'`
    expect(row.name).toBe('Tiny Pack')
    expect([...row.files].sort()).toEqual(['config/a.txt', 'config/ferrite.toml', 'mods/lithium.jar', 'server.properties'])
    const [b] = await sql`select name, ok from backups`
    expect(b).toEqual({ name: 'Before modpack install', ok: true })
  })

  test('leaves a played world alone and says when old files are gone for good', async () => {
    const w = await world()
    const pack = zip({ 'modrinth.index.json': JSON.stringify(packIndex), 'overrides/config/a.txt': 'one', 'overrides/world/level.dat': 'new', 'overrides/world/region/r.0.0.mca': 'new', 'overrides/lobby/level.dat': 'new' })
    on(`${MR}/project/tiny`, { id: 'tinyid', slug: 'tiny', title: 'Tiny', project_type: 'modpack' })
    on(`${MR}/version/pv1`, { ...mrVersion('pv1', 'tinyid', 'Tiny-2.0.mrpack', [], '2.0'), files: [{ url: 'https://cdn.modrinth.com/data/tinyid/versions/pv1/Tiny-2.0.mrpack', filename: 'Tiny-2.0.mrpack', primary: true, size: pack.length, hashes: {} }] })
    on(esc('https://cdn.modrinth.com/data/tinyid/versions/pv1/Tiny-2.0.mrpack'), pack)
    const there: Record<string, string[]> = { '/': ['world', 'config'], '/world': ['level.dat', 'region'], '/config': ['a.txt'], config: ['a.txt'] }
    reply('GET /api/servers/.*/files/list-directory', (c: { query?: Record<string, string> }) => (there[c.query?.directory ?? ''] ?? []).map((name) => ({ name })))
    reply('POST /api/servers/.*/files/delete', { trashed: false })
    const r = await api('POST', `/servers/${w.server.short_id}/content/modpack`, { cookie: w.cookie, body: { source: 'modrinth', projectId: 'tiny', versionId: 'pv1' } })
    await settledWork()
    const { data: task } = await api('GET', `/servers/${w.server.short_id}/tasks/${r.data.task}`, { cookie: w.cookie })
    expect(task.result).toMatchObject({ keptWorlds: ['world'], goneForGood: true })
    expect(task.result.warnings).toHaveLength(2)
    const moved = (daemon('/files/rename')[0]!.body as { files: { to: string }[] }).files.map((f) => f.to).sort()
    expect(moved).toEqual(['config/a.txt', 'lobby/level.dat'])
  })

  test('refuses a version from another project', async () => {
    const w = await world()
    on(`${MR}/project/tiny`, { id: 'tinyid', slug: 'tiny', title: 'Tiny', project_type: 'modpack' })
    on(`${MR}/version/pv1`, mrVersion('pv1', 'other', 'x.mrpack'))
    const r = await api('POST', `/servers/${w.server.short_id}/content/modpack`, { cookie: w.cookie, body: { source: 'modrinth', projectId: 'tiny', versionId: 'pv1' } })
    expect(r.status).toBe(422)
    expect(daemon('/files/pull')).toHaveLength(0)
  })
})

describe('workshop', () => {
  test('add, order and apply', async () => {
    const w = await world()
    await sql`update servers set game = 'gmod', software = 'darkrp' where id = ${w.server.id}`
    on(esc('https://api.steampowered.com/ISteamRemoteStorage/GetPublishedFileDetails/v1/'), (_u: string) => ({ response: { publishedfiledetails: [{ publishedfileid: '110286060', result: 1, title: 'Wire', time_updated: 1700000000 }, { publishedfileid: '108024198', result: 1, title: 'PAC3', time_updated: 1700000001 }] } }))
    const a = await api('POST', `/servers/${w.server.short_id}/content`, { cookie: w.cookie, body: { kind: 'workshop', source: 'steam', projectId: '110286060' } })
    const b = await api('POST', `/servers/${w.server.short_id}/content`, { cookie: w.cookie, body: { kind: 'workshop', source: 'steam', projectId: '108024198' } })
    const c3 = await api('POST', `/servers/${w.server.short_id}/content`, { cookie: w.cookie, body: { kind: 'workshop', source: 'steam', projectId: '104548572' } })
    expect(a.data.item).toMatchObject({ name: 'Wire', sort: 0 })
    expect(b.data.item.sort).toBe(1)
    expect((await api('POST', `/servers/${w.server.short_id}/content`, { cookie: w.cookie, body: { kind: 'workshop', source: 'steam', projectId: '110286060' } })).status).toBe(409)
    expect((await api('POST', `/servers/${w.server.short_id}/content`, { cookie: w.cookie, body: { kind: 'workshop', source: 'steam', projectId: 'abc' } })).status).toBe(422)
    const order = await api('PUT', `/servers/${w.server.short_id}/content/workshop/order`, { cookie: w.cookie, body: { order: [b.data.item.id, a.data.item.id] } })
    expect(order.data.map((x: { projectId: string }) => x.projectId)).toEqual(['108024198', '110286060', '104548572'])
    await api('PATCH', `/servers/${w.server.short_id}/content/${c3.data.item.id}`, { cookie: w.cookie, body: { enabled: false } })
    expect(daemon('/files/rename')).toHaveLength(0)
    const apply = await api('POST', `/servers/${w.server.short_id}/content/workshop/apply`, { cookie: w.cookie })
    expect(apply.data).toEqual({ file: 'garrysmod/lua/autorun/server/imperium_workshop.lua', items: 2 })
    const write = daemon('/files/write')[0]!
    expect(write.query).toEqual({ file: 'garrysmod/lua/autorun/server/imperium_workshop.lua' })
    expect(write.body).toBe('resource.AddWorkshop("108024198")\nresource.AddWorkshop("110286060")\n')
    expect((await api('PUT', `/servers/${w.server.short_id}/content/workshop/order`, { cookie: w.cookie, body: { order: ['999'] } })).status).toBe(422)
  })
})

describe('versions', () => {
  test('lists versions and builds for paper', async () => {
    const w = await world()
    on(esc('https://fill.papermc.io/v3/projects/paper'), { versions: { '1.21': ['1.21.4', '1.21.4-rc1', '1.21.3'], '1.20': ['1.20.6'] } })
    on(esc('https://fill.papermc.io/v3/projects/paper/versions/1.21.4/builds'), [{ id: 232 }, { id: 231 }])
    const r = await api('GET', `/servers/${w.server.short_id}/versions?version=1.21.4`, { cookie: w.cookie })
    expect(r.data).toEqual({ software: 'paper', current: '1.21.4', versions: ['1.21.4', '1.21.3', '1.20.6'], builds: ['232', '231'], supported: true })
    await api('GET', `/servers/${w.server.short_id}/versions`, { cookie: w.cookie })
    expect(hits.filter((h) => h.url.endsWith('/projects/paper'))).toHaveLength(1)
  })

  test('changing the version sets the template variables and reinstalls', async () => {
    const w = await world()
    await sql`insert into template_variables (template_id, env, name, default_value) values (${w.template}, 'MINECRAFT_VERSION', 'Version', 'latest'), (${w.template}, 'BUILD_NUMBER', 'Build', 'latest')`
    on(esc('https://fill.papermc.io/v3/projects/paper'), { versions: { '1.21': ['1.21.4', '1.21.3'] } })
    on(esc('https://fill.papermc.io/v3/projects/paper/versions/1.21.3/builds'), [{ id: 83 }])
    expect((await api('POST', `/servers/${w.server.short_id}/versions`, { cookie: w.cookie, body: { version: '9.9' } })).status).toBe(422)
    const r = await api('POST', `/servers/${w.server.short_id}/versions`, { cookie: w.cookie, body: { version: '1.21.3', build: '83' } })
    expect(r.status).toBe(202)
    expect(r.data.variables).toEqual({ MINECRAFT_VERSION: '1.21.3', BUILD_NUMBER: '83' })
    await settledWork()
    const vars = await sql`select v.env, sv.value from server_variables sv join template_variables v on v.id = sv.variable_id order by v.env`
    expect(vars).toEqual([{ env: 'BUILD_NUMBER', value: '83' }, { env: 'MINECRAFT_VERSION', value: '1.21.3' }])
    const [s] = await sql`select version from servers where id = ${w.server.id}`
    expect(s.version).toBe('1.21.3')
    expect(daemon('/reinstall')).toHaveLength(1)
    const put = calls.find((c) => c.method === 'PUT' && c.path === `/api/servers/${w.server.uuid}`)
    expect((put?.body as { env: Record<string, string> } | undefined)?.env?.MINECRAFT_VERSION).toBe('1.21.3')
    const [act] = await sql`select event from activity where event = 'server.version'`
    expect(act).toBeTruthy()
  })

  test('a template without a version variable is refused', async () => {
    const w = await world()
    on(esc('https://fill.papermc.io/v3/projects/paper'), { versions: { '1.21': ['1.21.4'] } })
    const r = await api('POST', `/servers/${w.server.short_id}/versions`, { cookie: w.cookie, body: { version: '1.21.4' } })
    expect(r.status).toBe(422)
    expect(r.data.error.code).toBe('no_version_variable')
    expect(daemon('/reinstall')).toHaveLength(0)
  })

  test('source outages come back as a friendly 502', async () => {
    const w = await world()
    on(esc('https://fill.papermc.io/v3/projects/paper'), new Response('oops', { status: 500 }))
    const r = await api('GET', `/servers/${w.server.short_id}/versions`, { cookie: w.cookie })
    expect(r.status).toBe(502)
    expect(r.data.error.message).toBe('PaperMC is not answering right now. Try again in a minute.')
  })
})
