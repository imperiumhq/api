import { Hono } from 'hono'
import type { ContentKind, ContentSource } from '../../contract/types'
import { daemonFor, type Daemon } from '../daemon/client'
import { sql, type Sql } from '../lib/db'
import { ApiError, bad, body, bool, conflict, int, notFound, str } from '../lib/http'
import { pushSpec } from '../lib/spec'
import { STATE_VARS, syncStateVars } from '../lib/state-vars'
import { raw } from '../lib/server-view'
import { access, log, type Access } from '../lib/servers'
import * as cf from '../lib/sources/curseforge'
import { getBytes } from '../lib/sources/fetch'
import * as hg from '../lib/sources/hangar'
import * as mr from '../lib/sources/modrinth'
import { index as readPack, loaderOf, safePath, serverFiles } from '../lib/sources/mrpack'
import * as steam from '../lib/sources/steam'
import * as umod from '../lib/sources/umod'
import { buildsFor, gameVersion, isSupported, versionsFor } from '../lib/sources/versions'
import { checkVersion, versionVars } from '../lib/template-version'
import { runWork } from '../daemon/tasks'
import { roomForBackup } from '../lib/backups'
import { backupFor, mustBeOff, namesIn, putAway, startInstall, stillOff } from '../lib/swap'
import { claim, ensureFree, type Work } from '../lib/work'
import { imageList } from '../lib/eggs'
import { offered } from '../lib/games'

export const content = new Hono()

const KINDS: ContentKind[] = ['plugin', 'mod', 'datapack', 'modpack', 'workshop', 'addon', 'resource', 'bedrock_pack', 'framework']
const SOURCES: ContentSource[] = ['modrinth', 'hangar', 'curseforge', 'spigot', 'steam', 'github', 'cfx', 'umod', 'upload', 'url']
const PLUGIN_SOFTWARE: Record<string, string[]> = {
  paper: ['paper', 'spigot', 'bukkit'],
  purpur: ['purpur', 'paper', 'spigot', 'bukkit'],
  folia: ['folia'],
  spigot: ['spigot', 'bukkit'],
  bukkit: ['bukkit'],
  velocity: ['velocity'],
  bungeecord: ['bungeecord', 'waterfall'],
  waterfall: ['waterfall', 'bungeecord'],
}
const MOD_SOFTWARE: Record<string, string[]> = { fabric: ['fabric'], quilt: ['quilt', 'fabric'], forge: ['forge'], neoforge: ['neoforge'] }
const HANGAR_PLATFORM: Record<string, string> = { paper: 'PAPER', purpur: 'PAPER', folia: 'PAPER', spigot: 'PAPER', velocity: 'VELOCITY', waterfall: 'WATERFALL', bungeecord: 'WATERFALL' }
const PACK_HOSTS = ['cdn.modrinth.com', 'github.com', 'raw.githubusercontent.com', 'gitlab.com']
const WORKSHOP_FILE = 'garrysmod/lua/autorun/server/imperium_workshop.lua'
const SCRATCH = '.imperium-modpack'

type Row = { id: string; kind: ContentKind; source: ContentSource; project_id: string; version_id: string | null; version_name: string | null; name: string; path: string; world: string | null; enabled: boolean; sort: number; sha512: string | null; depends_on: string[]; files: string[] }
type Srv = { game: string; software: string; version: string; template_id: string }
type Resolved = { projectId: string; name: string; versionId: string; versionName: string; url: string; filename: string; sha512: string | null; deps: { projectId: string; versionId: string | null }[]; dir?: string }

const cols = sql`id::text, kind, source, project_id, version_id, version_name, name, path, world, enabled, sort, sha512, depends_on::text[] as depends_on, files`

type Latest = { id: string; name: string } | null

const out = (r: Row, latest: Latest = null) => ({
  id: r.id,
  kind: r.kind,
  source: r.source,
  projectId: r.project_id,
  versionId: r.version_id,
  versionName: r.version_name,
  name: r.name,
  path: r.path,
  world: r.world,
  enabled: r.enabled,
  sort: r.sort,
  latest: latest?.id ?? null,
  latestName: latest?.name ?? null,
  dependsOn: (r.depends_on ?? []).map(String),
})

const current = (r: Row): Latest => (r.version_id ? { id: r.version_id, name: r.version_name ?? r.version_id } : null)

async function srv(a: Access): Promise<Srv> {
  const [s] = await sql`select game, software, version, template_id::text from servers where id = ${a.server.id}`
  return s as Srv
}

const daemon = (a: Access) => daemonFor(a.server.node_id)
const at = (a: Access, p: string) => `/api/servers/${a.server.uuid}/${p}`

const dirOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '')
const baseOf = (p: string) => p.slice(p.lastIndexOf('/') + 1)

function fileName(n: string) {
  const f = baseOf(n.replace(/\\/g, '/')).replace(/[^\w.+\-() ]/g, '_')
  if (!f || f === '.' || f === '..' || f.length > 200) throw new ApiError(502, 'bad_file', 'The source sent a file name we cannot use.')
  return f
}

function worldName(v: unknown) {
  const w = v === undefined || v === null || v === '' ? 'world' : str(v, 'world', { max: 64 })
  if (!/^[A-Za-z0-9_\-. ]+$/.test(w) || w === '.' || w === '..') throw bad('world has characters we do not allow.', 'world')
  return w
}

function loadersFor(kind: ContentKind, s: Srv): string[] {
  if (kind === 'datapack') {
    if (s.game !== 'minecraft') throw new ApiError(422, 'unsupported', 'Datapacks only work on Minecraft Java servers.')
    return ['datapack']
  }
  if (kind === 'plugin') {
    const l = PLUGIN_SOFTWARE[s.software]
    if (!l) throw new ApiError(422, 'unsupported', `Plugins need Paper, Purpur, Spigot or a proxy. This server runs ${s.software}.`)
    return l
  }
  if (kind === 'mod') {
    const l = MOD_SOFTWARE[s.software]
    if (!l) throw new ApiError(422, 'unsupported', `Mods need Fabric, Quilt, Forge or NeoForge. This server runs ${s.software}.`)
    return l
  }
  throw new ApiError(422, 'unsupported', `The panel can't install ${kind} content from this source yet.`)
}

function dirFor(kind: ContentKind, world: string | null) {
  if (kind === 'plugin') return 'plugins'
  if (kind === 'mod') return 'mods'
  if (kind === 'datapack') return `${world ?? 'world'}/datapacks`
  throw new ApiError(422, 'unsupported', `The panel can't place ${kind} files yet.`)
}

const CONTENT_PLACES = /^(plugins|mods|resources|oxide\/plugins|carbon\/plugins|garrysmod\/addons|[^/]+\/(disabled-)?datapacks)\/./

const gv = (s: Srv) => gameVersion(s.version, s.software)

async function resolve(source: ContentSource, kind: ContentKind, s: Srv, projectId: string, versionId?: string | null): Promise<Resolved> {
  if (source === 'umod') {
    if (s.game !== 'rust') throw new ApiError(422, 'unsupported', 'uMod plugins are for Rust servers.')
    if (kind !== 'plugin') throw new ApiError(422, 'unsupported', 'uMod only has plugins.')
    const p = await umod.plugin(projectId)
    const version = p.latest_release_version ?? 'latest'
    if (versionId && versionId !== version) throw new ApiError(422, 'no_version', `uMod only offers the latest version of ${p.title}, which is ${version}.`)
    return { projectId: p.slug, name: p.title, versionId: version, versionName: version, url: umod.downloadUrl(p), filename: fileName(`${p.name}.cs`), sha512: null, deps: [] }
  }
  const game = gv(s)
  if (source === 'modrinth') {
    const loaders = loadersFor(kind, s)
    const project = await mr.project(projectId)
    let v: mr.MrVersion | null
    if (versionId) {
      v = await mr.version(versionId)
      if (v.project_id !== project.id) throw bad('That version belongs to a different project.', 'versionId')
    } else v = await mr.latest(project.id, loaders, game ? [game] : [])
    if (!v) throw new ApiError(422, 'no_version', `${project.title} has no version for ${s.software} ${s.version}.`)
    const f = mr.primaryFile(v)
    if (!f) throw new ApiError(422, 'no_file', `${project.title} ${v.version_number} has no file to download.`)
    const deps = v.dependencies.filter((d) => d.dependency_type === 'required' && d.project_id).map((d) => ({ projectId: d.project_id!, versionId: d.version_id }))
    return { projectId: project.id, name: project.title, versionId: v.id, versionName: v.version_number, url: f.url, filename: fileName(f.filename), sha512: f.hashes.sha512 ?? null, deps }
  }
  if (source === 'hangar') {
    if (kind !== 'plugin') throw new ApiError(422, 'unsupported', 'Hangar only has plugins.')
    loadersFor(kind, s)
    const platform = HANGAR_PLATFORM[s.software]
    if (!platform) throw new ApiError(422, 'unsupported', `Hangar has no plugins for ${s.software}.`)
    const project = await hg.project(projectId)
    const slug = project.namespace.slug
    const v = versionId ? await hg.version(slug, versionId) : await hg.latest(slug, platform, game)
    if (!v) throw new ApiError(422, 'no_version', `${project.name} has no version for ${s.software} ${s.version}.`)
    const d = hg.download(slug, v, platform)
    if (!d) throw new ApiError(422, 'no_file', `${project.name} ${v.name} has no ${platform.toLowerCase()} download.`)
    return { projectId: slug, name: project.name, versionId: v.name, versionName: v.name, url: d.url, filename: fileName(d.filename), sha512: null, deps: [] }
  }
  if (source === 'curseforge') {
    if (kind !== 'mod' && kind !== 'plugin') throw new ApiError(422, 'unsupported', 'The panel only installs mods and plugins from CurseForge.')
    loadersFor(kind, s)
    const mod = await cf.mod(projectId)
    const f = versionId ? await cf.file(projectId, versionId) : await cf.latest(projectId, game, kind === 'mod' ? s.software : undefined)
    if (!f) throw new ApiError(422, 'no_version', `${mod.name} has no file for ${s.software} ${s.version}.`)
    return { projectId: String(mod.id), name: mod.name, versionId: String(f.id), versionName: f.displayName, url: cf.downloadUrl(f), filename: fileName(f.fileName), sha512: null, deps: [] }
  }
  throw new ApiError(422, 'unsupported', `Installing from ${source} is not ready yet.`)
}

const steamName = (t: number) => new Date(t * 1000).toISOString()
const UPDATABLE: ContentSource[] = ['modrinth', 'hangar', 'curseforge', 'umod']

const FRAMEWORK_VARS = ['FRAMEWORK', 'MODDING_FRAMEWORK', 'OXIDE', 'CARBON']

async function rustFramework(a: Access, d: Daemon): Promise<'oxide' | 'carbon'> {
  const vars = await sql`select v.env, coalesce(sv.value, v.default_value) as value from template_variables v join servers s on s.template_id = v.template_id left join server_variables sv on sv.variable_id = v.id and sv.server_id = s.id where s.id = ${a.server.id} and v.env = any(${FRAMEWORK_VARS})`
  for (const v of vars as { env: string; value: string }[]) {
    const val = String(v.value ?? '').toLowerCase()
    if (v.env === 'CARBON' && /^(1|true)$/.test(val)) return 'carbon'
    if (v.env === 'OXIDE' && /^(1|true)$/.test(val)) return 'oxide'
    if (val.includes('carbon')) return 'carbon'
    if (val.includes('oxide') || val.includes('umod')) return 'oxide'
  }
  const fw = await sql`select lower(project_id || ' ' || name) as n from content_installs where server_id = ${a.server.id} and kind = 'framework'`
  for (const f of fw as { n: string }[]) {
    if (f.n.includes('carbon')) return 'carbon'
    if (f.n.includes('oxide') || f.n.includes('umod')) return 'oxide'
  }
  const names = async (dir: string) => {
    try {
      const listed = await d.call<{ name: string }[] | { data?: { name: string }[] }>('GET', at(a, 'files/list-directory'), undefined, { directory: dir })
      return (Array.isArray(listed) ? listed : (listed?.data ?? [])).map((e) => String(e?.name ?? '').toLowerCase())
    } catch {
      return []
    }
  }
  const root = await names('/')
  if (root.includes('carbon')) return 'carbon'
  if (root.includes('oxide')) return 'oxide'
  const managed = await names('RustDedicated_Data/Managed')
  if (managed.some((n) => n.startsWith('carbon'))) return 'carbon'
  if (managed.some((n) => n.startsWith('oxide'))) return 'oxide'
  throw new ApiError(422, 'no_framework', 'Install Oxide or Carbon on this server before adding uMod plugins.')
}

async function latestOne(r: Row, s: Srv): Promise<Latest> {
  try {
    if (!UPDATABLE.includes(r.source) || !['plugin', 'mod', 'datapack'].includes(r.kind)) return null
    const x = await resolve(r.source, r.kind, s, r.project_id)
    return { id: x.versionId, name: x.versionName }
  } catch {
    return null
  }
}

async function latestModrinth(rows: Row[], s: Srv, found: Map<string, Latest>) {
  const filters = new Map<string, { loaders: string[]; games: string[] }>()
  for (const r of rows) {
    try {
      const game = gv(s)
      filters.set(r.id, r.kind === 'modpack' ? { loaders: [], games: [] } : { loaders: loadersFor(r.kind, s), games: game ? [game] : [] })
    } catch {
      found.set(r.id, null)
    }
  }
  const wanted = rows.filter((r) => filters.has(r.id))
  if (!wanted.length) return
  let projects: mr.MrProject[] = []
  let versions: mr.MrVersion[] = []
  try {
    projects = await mr.projects(wanted.map((r) => r.project_id))
    const recent = projects.flatMap((p) => (p.versions ?? []).slice(-25))
    versions = recent.length ? await mr.versionsById(recent) : []
  } catch {
    await pool(wanted, 4, async (r) => {
      found.set(r.id, r.kind === 'modpack' ? await mr.latest(r.project_id, [], []).then((v) => (v ? { id: v.id, name: v.version_number } : null)).catch(() => null) : await latestOne(r, s))
    })
    return
  }
  for (const r of wanted) {
    const p = projects.find((x) => x.id === r.project_id || x.slug === r.project_id)
    if (!p) {
      found.set(r.id, null)
      continue
    }
    const f = filters.get(r.id)!
    const v = mr.pick(versions.filter((x) => x.project_id === p.id), f.loaders, f.games)
    if (v) {
      found.set(r.id, { id: v.id, name: v.version_number })
      continue
    }
    try {
      const l = await mr.latest(p.id, f.loaders, f.games)
      found.set(r.id, l ? { id: l.id, name: l.version_number } : null)
    } catch {
      found.set(r.id, null)
    }
  }
}

async function latestAll(rows: Row[], s: Srv): Promise<Map<string, Latest>> {
  const found = new Map<string, Latest>()
  const steamRows = rows.filter((r) => r.source === 'steam')
  const mrRows = rows.filter((r) => r.source === 'modrinth' && ['plugin', 'mod', 'datapack', 'modpack'].includes(r.kind))
  const rest = rows.filter((r) => !steamRows.includes(r) && !mrRows.includes(r))
  await Promise.all([
    (async () => {
      if (!steamRows.length) return
      const items = await steam.items(steamRows.map((r) => r.project_id)).catch(() => new Map<string, steam.WorkshopItem>())
      for (const r of steamRows) {
        const it = items.get(r.project_id)
        found.set(r.id, it?.updated ? { id: String(it.updated), name: steamName(it.updated) } : null)
      }
    })(),
    latestModrinth(mrRows, s, found),
    pool(rest, 4, async (r) => {
      found.set(r.id, await latestOne(r, s))
    }),
  ])
  return found
}

async function rowOf(a: Access, ref: string | undefined): Promise<Row> {
  if (!ref || !/^\d{1,18}$/.test(ref)) throw notFound('That install')
  const [r] = await sql`select ${cols} from content_installs where id = ${ref} and server_id = ${a.server.id}`
  if (!r) throw notFound('That install')
  return r as Row
}

async function ensureDir(d: Daemon, a: Access, dir: string, made: Set<string>) {
  const parts = dir.split('/').filter(Boolean)
  for (let i = 0; i < parts.length; i++) {
    const full = parts.slice(0, i + 1).join('/')
    if (made.has(full)) continue
    made.add(full)
    try {
      await d.call('POST', at(a, 'files/create-directory'), { name: parts[i], path: parts.slice(0, i).join('/') || '/' })
    } catch (e) {
      if (!(e instanceof ApiError)) throw e
    }
  }
}

async function pull(d: Daemon, a: Access, directory: string, url: string, filename: string, sha512: string | null, made = new Set<string>()) {
  await ensureDir(d, a, directory, made)
  await runWork(d, a.server.uuid, 'files/pull', { directory, url, file_name: filename, ...(sha512 ? { sha512 } : {}) })
}

async function removeFile(d: Daemon, a: Access, path: string) {
  try {
    await d.call('POST', at(a, 'files/delete'), { root: dirOf(path) || '/', files: [baseOf(path)] })
  } catch (e) {
    if (!(e instanceof ApiError) || !/does not exist|not found/i.test(e.message)) throw e
  }
}

const disabledPath = (r: Pick<Row, 'kind' | 'world'>, filename: string) => (r.kind === 'datapack' ? `${r.world ?? 'world'}/disabled-datapacks/${filename}` : `${dirFor(r.kind, r.world)}/${filename}.disabled`)
const enabledPath = (r: Pick<Row, 'kind' | 'world'>, filename: string) => `${dirFor(r.kind, r.world)}/${filename}`
const plainName = (r: Row) => baseOf(r.path).replace(/\.disabled$/, '')

async function installOne(a: Access, d: Daemon, kind: ContentKind, source: ContentSource, world: string | null, x: Resolved, dependsOn: string[] = []): Promise<Row> {
  const [dupe] = await sql`select id from content_installs where server_id = ${a.server.id} and kind = ${kind} and source = ${source} and project_id = ${x.projectId} and world is not distinct from ${world}`
  if (dupe) throw conflict(`${x.name} is already installed.`)
  const path = x.dir ? `${x.dir}/${x.filename}` : enabledPath({ kind, world }, x.filename)
  const [clash] = await sql`select name from content_installs where server_id = ${a.server.id} and (path = ${path} or path = ${`${path}.disabled`})`
  if (clash) throw conflict(`${clash.name} already uses ${path}.`)
  await pull(d, a, dirOf(path), x.url, x.filename, x.sha512)
  const [r] = await sql`
    insert into content_installs (server_id, kind, source, project_id, version_id, version_name, name, path, world, sha512, depends_on, installed_by)
    values (${a.server.id}, ${kind}, ${source}, ${x.projectId}, ${x.versionId}, ${x.versionName}, ${x.name}, ${path}, ${world}, ${x.sha512}, ${dependsOn.map(Number)}::bigint[], ${a.user.id})
    returning ${cols}`
  return r as Row
}

async function withDeps(a: Access, d: Daemon, kind: ContentKind, s: Srv, world: string | null, x: Resolved, seen: Set<string>, added: Row[], missing: string[], depth: number): Promise<Row> {
  seen.add(x.projectId)
  const ids: string[] = []
  for (const dep of x.deps) {
    if (seen.has(dep.projectId)) continue
    const [have] = await sql`select id::text from content_installs where server_id = ${a.server.id} and source = 'modrinth' and project_id = ${dep.projectId} and kind = ${kind} and world is not distinct from ${world}`
    if (have) {
      ids.push(have.id)
      continue
    }
    if (depth >= 4) {
      missing.push(dep.projectId)
      continue
    }
    try {
      const r = await resolve('modrinth', kind, s, dep.projectId, dep.versionId)
      const row = await withDeps(a, d, kind, s, world, r, seen, added, missing, depth + 1)
      added.push(row)
      ids.push(row.id)
    } catch (e) {
      if (e instanceof ApiError && (e.status === 422 || e.status === 404 || e.status === 409)) missing.push(dep.projectId)
      else throw e
    }
  }
  return installOne(a, d, kind, 'modrinth', world, x, ids)
}

content.get('/servers/:id/content', async (c) => {
  const a = await access(c, 'content.read')
  const kind = c.req.query('kind') ?? ''
  if (kind && !KINDS.includes(kind as ContentKind)) throw bad(`kind must be one of ${KINDS.join(', ')}.`, 'kind')
  const s = await srv(a)
  const rows = (await sql`select ${cols} from content_installs where server_id = ${a.server.id} and (${kind === ''} or kind = ${kind}) order by kind, sort, lower(name)`) as Row[]
  const latest = await latestAll(rows, s)
  return c.json(rows.map((r) => out(r, latest.get(r.id) ?? null)))
})

content.post('/servers/:id/content', async (c) => {
  const a = await access(c, 'content.install')
  await ensureFree(a.server.id)
  const b = await body(c)
  const kind = str(b.kind, 'kind') as ContentKind
  if (!KINDS.includes(kind) || kind === 'modpack') throw bad(kind === 'modpack' ? 'Install modpacks with the modpack endpoint.' : `kind must be one of ${KINDS.join(', ')}.`, 'kind')
  const source = str(b.source, 'source') as ContentSource
  if (!SOURCES.includes(source)) throw bad(`source must be one of ${SOURCES.join(', ')}.`, 'source')
  const s = await srv(a)
  if (kind === 'workshop' || source === 'steam') {
    if (kind !== 'workshop' || source !== 'steam') throw bad('Workshop items come from Steam.', 'source')
    const id = str(b.projectId, 'projectId', { max: 12 })
    if (!steam.isWorkshopId(id)) throw bad('That is not a Steam Workshop id.', 'projectId')
    const [dupe] = await sql`select 1 from content_installs where server_id = ${a.server.id} and kind = 'workshop' and project_id = ${id}`
    if (dupe) throw conflict('That Workshop item is already in the list.')
    const it = await steam.item(id).catch(() => ({ id, title: `Workshop item ${id}`, updated: null, found: false }))
    const [r] = await sql`
      insert into content_installs (server_id, kind, source, project_id, version_id, name, path, sort, installed_by)
      values (${a.server.id}, 'workshop', 'steam', ${id}, ${it.updated ? String(it.updated) : null}, ${it.title}, '', (select coalesce(max(sort) + 1, 0) from content_installs where server_id = ${a.server.id} and kind = 'workshop'), ${a.user.id})
      returning ${cols}`
    await log(a, 'content.install', it.title, { kind, source, projectId: id })
    return c.json({ item: out(r as Row), dependencies: [], missing: [] }, 201)
  }
  if (source === 'upload') {
    const path = str(b.path, 'path', { max: 400 }).replace(/^\/+/, '')
    if (!safePath(path)) throw bad('path is not a valid file path.', 'path')
    if (!CONTENT_PLACES.test(path)) throw bad('path must be in a folder for plugins, mods, datapacks or resources.', 'path')
    const world = kind === 'datapack' ? worldName(b.world) : null
    const [dupe] = await sql`select 1 from content_installs where server_id = ${a.server.id} and path = ${path}`
    if (dupe) throw conflict('That file is already tracked.')
    const name = b.name === undefined ? baseOf(path) : str(b.name, 'name', { max: 128 })
    const [r] = await sql`
      insert into content_installs (server_id, kind, source, project_id, name, path, world, installed_by)
      values (${a.server.id}, ${kind}, 'upload', ${path}, ${name}, ${path}, ${world}, ${a.user.id})
      returning ${cols}`
    await log(a, 'content.install', name, { kind, source, path })
    return c.json({ item: out(r as Row), dependencies: [], missing: [] }, 201)
  }
  const projectId = str(b.projectId, 'projectId', { max: 128 })
  if (!/^[\w\-./]+$/.test(projectId)) throw bad('projectId has characters we do not allow.', 'projectId')
  const versionId = b.versionId === undefined || b.versionId === null ? null : str(b.versionId, 'versionId', { max: 128 })
  const world = kind === 'datapack' ? worldName(b.world) : null
  const x = await resolve(source, kind, s, projectId, versionId)
  const d = await daemon(a)
  if (source === 'umod') x.dir = `${await rustFramework(a, d)}/plugins`
  const added: Row[] = []
  const missing: string[] = []
  const row = source === 'modrinth' ? await withDeps(a, d, kind, s, world, x, new Set(), added, missing, 0) : await installOne(a, d, kind, source, world, x)
  await log(a, 'content.install', x.name, { kind, source, projectId: x.projectId, version: x.versionName, dependencies: added.map((r) => r.name) })
  return c.json({ item: out(row, { id: x.versionId, name: x.versionName }), dependencies: added.map((r) => out(r, current(r))), missing }, 201)
})

content.patch('/servers/:id/content/:item', async (c) => {
  const a = await access(c, 'content.install')
  await ensureFree(a.server.id)
  const r = await rowOf(a, c.req.param('item'))
  const b = await body(c)
  if (b.enabled === undefined && b.versionId === undefined) throw bad('Send enabled or versionId.', 'enabled')
  let row = r
  if (b.versionId !== undefined && r.kind === 'workshop') {
    if (b.versionId !== null) str(b.versionId, 'versionId', { max: 128 })
    const it = await steam.item(r.project_id)
    const versionId = it.updated ? String(it.updated) : r.version_id
    const versionName = it.updated ? steamName(it.updated) : r.version_name
    const [u] = await sql`update content_installs set version_id = ${versionId}, version_name = ${versionName}, name = ${it.found ? it.title : r.name}, updated_at = now() where id = ${r.id} returning ${cols}`
    row = u as Row
    if (versionId !== r.version_id) await log(a, 'content.update', r.name, { from: r.version_name, to: versionName })
  } else if (b.versionId !== undefined) {
    if (!UPDATABLE.includes(r.source) || !['plugin', 'mod', 'datapack'].includes(r.kind)) throw new ApiError(422, 'unsupported', `The panel can't change the version of ${r.name}.`)
    const versionId = b.versionId === null ? null : str(b.versionId, 'versionId', { max: 128 })
    const s = await srv(a)
    const x = await resolve(r.source, r.kind, s, r.project_id, versionId)
    if (x.versionId === r.version_id) return c.json(out(r, { id: x.versionId, name: x.versionName }))
    const d = await daemon(a)
    const path = r.source === 'umod' ? `${dirOf(r.path.replace(/\.disabled$/, ''))}/${x.filename}${r.enabled ? '' : '.disabled'}` : r.enabled ? enabledPath(r, x.filename) : disabledPath(r, x.filename)
    await pull(d, a, dirOf(path), x.url, baseOf(path), x.sha512)
    if (path !== r.path) await removeFile(d, a, r.path)
    const [u] = await sql`update content_installs set version_id = ${x.versionId}, version_name = ${x.versionName}, path = ${path}, sha512 = ${x.sha512}, updated_at = now() where id = ${r.id} returning ${cols}`
    row = u as Row
    await log(a, 'content.update', r.name, { from: r.version_name, to: x.versionName })
  }
  if (b.enabled !== undefined) {
    const enabled = bool(b.enabled, 'enabled')
    if (enabled !== row.enabled) {
      let path = row.path
      if (row.path && row.kind !== 'workshop') {
        const name = plainName(row)
        path = row.kind === 'datapack' ? (enabled ? enabledPath(row, name) : disabledPath(row, name)) : enabled ? row.path.replace(/\.disabled$/, '') : `${row.path}.disabled`
        const d = await daemon(a)
        await d.call('PUT', at(a, 'files/rename'), { root: '/', files: [{ from: row.path, to: path }] })
      }
      const [u] = await sql`update content_installs set enabled = ${enabled}, path = ${path}, updated_at = now() where id = ${row.id} returning ${cols}`
      row = u as Row
      await log(a, enabled ? 'content.enable' : 'content.disable', row.name)
    }
  }
  return c.json(out(row, current(row)))
})

content.delete('/servers/:id/content/:item', async (c) => {
  const a = await access(c, 'content.remove')
  await ensureFree(a.server.id)
  const r = await rowOf(a, c.req.param('item'))
  const b = await body(c)
  const force = b.force === undefined ? c.req.query('force') === '1' || c.req.query('force') === 'true' : bool(b.force, 'force')
  const users = await sql`select name from content_installs where server_id = ${a.server.id} and ${Number(r.id)}::bigint = any(depends_on)`
  if (users.length && !force) throw new ApiError(409, 'needed', `${r.name} is needed by ${users.map((u: { name: string }) => u.name).join(', ')}. Remove those first, or send force to remove it anyway.`)
  const d = await daemon(a)
  if (r.kind === 'modpack') {
    for (const f of r.files ?? []) await removeFile(d, a, f)
  } else if (r.path && r.kind !== 'workshop') await removeFile(d, a, r.path)
  await sql.begin(async (tx) => {
    await tx`update content_installs set depends_on = array_remove(depends_on, ${Number(r.id)}::bigint) where server_id = ${a.server.id}`
    await tx`delete from content_installs where id = ${r.id}`
  })
  await log(a, 'content.remove', r.name, { kind: r.kind, forced: users.length ? true : undefined })
  return c.body(null, 204)
})

content.post('/servers/:id/content/updates', async (c) => {
  const a = await access(c, 'content.read')
  const s = await srv(a)
  const rows = (await sql`select ${cols} from content_installs where server_id = ${a.server.id} order by kind, sort, lower(name)`) as Row[]
  const latest = await latestAll(rows, s)
  const items = rows.flatMap((r) => {
    const l = latest.get(r.id)
    return l && r.version_id && l.id !== r.version_id ? [out(r, l)] : []
  })
  return c.json({ checked: rows.length, items })
})

const packUrlOk = (u: string) => {
  try {
    const x = new URL(u)
    return x.protocol === 'https:' && PACK_HOSTS.includes(x.hostname)
  } catch {
    return false
  }
}

async function pool<T>(items: T[], n: number, fn: (t: T) => Promise<void>) {
  let i = 0
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]!)
  }))
}

const inPack = (n: string) => n.slice(n.indexOf('/') + 1)
const topOf = (path: string) => (path.includes('/') ? path.slice(0, path.indexOf('/')) : '')

export async function worldsAmong(d: Daemon, a: Access, paths: string[]) {
  const tops = new Set(paths.map(topOf).filter(Boolean))
  if (!tops.size) return []
  const there = await namesIn(d, a, '/')
  const worlds: string[] = []
  for (const dir of there.filter((n) => tops.has(n))) if ((await namesIn(d, a, `/${dir}`)).includes('level.dat')) worlds.push(dir)
  return worlds.sort()
}

async function applyOverrides(a: Access, d: Daemon, url: string, names: string[], made: Set<string>): Promise<{ moved: string[]; warning: string | null; trashed: boolean }> {
  let trashed = true
  if (!names.length) return { moved: [], warning: null, trashed }
  try {
    await pull(d, a, SCRATCH, url, 'pack.zip', null, made)
    await runWork(d, a.server.uuid, 'files/decompress', { root: SCRATCH, file: 'pack.zip' })
    const targets = names.map((n) => ({ from: `${SCRATCH}/${n}`, to: inPack(n) }))
    const byDir = new Map<string, string[]>()
    for (const t of targets) byDir.set(dirOf(t.to), [...(byDir.get(dirOf(t.to)) ?? []), baseOf(t.to)])
    for (const [dir, files] of byDir) {
      let existing: { name: string }[] = []
      try {
        const listed = await d.call<{ name: string }[] | { data?: { name: string }[] }>('GET', at(a, 'files/list-directory'), undefined, { directory: dir || '/' })
        existing = Array.isArray(listed) ? listed : (listed?.data ?? [])
      } catch {}
      const clash = files.filter((f) => existing.some((e) => e.name === f))
      if (!(await putAway(d, a, dir || '/', clash))) trashed = false
      if (dir) await ensureDir(d, a, dir, made)
    }
    await d.call('PUT', at(a, 'files/rename'), { root: '/', files: targets })
    return { moved: targets.map((t) => t.to), warning: null, trashed }
  } catch (e) {
    return { moved: [], warning: `Some config files from the pack could not be copied: ${e instanceof Error ? e.message : 'unknown error'}`, trashed }
  } finally {
    await d.call('POST', at(a, 'files/delete'), { root: '/', files: [SCRATCH] }).catch(() => {})
  }
}

content.post('/servers/:id/content/modpack', async (c) => {
  const a = await access(c, 'content.modpack')
  const b = await body(c)
  const source = str(b.source, 'source')
  if (source !== 'modrinth') throw bad('Only Modrinth modpacks can be installed for now.', 'source')
  const projectId = str(b.projectId, 'projectId', { max: 128 })
  const versionId = str(b.versionId, 'versionId', { max: 128 })
  const backupFirst = b.backupFirst === undefined ? false : bool(b.backupFirst, 'backupFirst')
  const clean = b.clean === undefined ? false : bool(b.clean, 'clean')
  const s = await srv(a)
  if (s.game !== 'minecraft') throw new ApiError(422, 'unsupported', 'Modpacks only work on Minecraft servers.')
  const project = await mr.project(projectId)
  const v = await mr.version(versionId)
  if (v.project_id !== project.id) throw bad('That version belongs to a different project.', 'versionId')
  const f = v.files.find((x) => x.primary && x.filename.endsWith('.mrpack')) ?? v.files.find((x) => x.filename.endsWith('.mrpack'))
  if (!f || !packUrlOk(f.url)) throw new ApiError(422, 'no_file', `${project.title} ${v.version_number} has no modpack file.`)
  const w = await claim(a, { kind: 'modpack', subject: project.title, steps: ['pack', ...(backupFirst ? ['backup'] : []), ...(clean ? ['files'] : []), 'download', 'configs'] })
  try {
    await mustBeOff(a, 'Stop the server before installing a modpack.')
  } catch (e) {
    await w.drop()
    throw e
  }
  w.run(() => installPack(a, w, { project, v, url: f.url, backupFirst, clean }))
  return c.json(
    {
      task: w.id,
      state: 'running',
      item: null,
      installed: 0,
      skipped: 0,
      skippedFiles: [],
      failed: [],
      overrides: 0,
      warnings: ['The pack is still being installed. This can take a few minutes, so do not start the server yet.'],
      software: null,
      version: null,
      loader: null,
    },
    202,
  )
})

type PackJob = { project: { id: string; title: string }; v: { id: string; version_number: string }; url: string; backupFirst: boolean; clean: boolean }

async function installPack(a: Access, w: Work, p: PackJob) {
  const bytes = await getBytes('Modrinth', p.url, 200 * 1024 * 1024)
  const { index, overrides } = readPack(bytes)
  const { keep, skipped } = serverFiles(index)
  const d = await daemon(a)
  const backup = p.backupFirst ? await backupFor(a, w, 'Before modpack install') : null
  let trashed = p.clean ? await removeOldMods(a, d, w) : true
  await w.step('download')
  await stillOff(a)
  const made = new Set<string>()
  const installed: string[] = []
  const failed: { path: string; error: string }[] = []
  const outside = keep.filter((x) => !packUrlOk(x.downloads[0]!))
  const allowed = keep.filter((x) => packUrlOk(x.downloads[0]!))
  const keptWorlds = await worldsAmong(d, a, [...allowed.map((x) => x.path), ...overrides.map(inPack)])
  const mine = (path: string) => keptWorlds.includes(topOf(path))
  const good = allowed.filter((x) => !mine(x.path))
  for (const x of allowed) if (mine(x.path)) skipped.push(x.path)
  for (const x of outside) skipped.push(x.path)
  for (const dir of [...new Set(good.map((x) => dirOf(x.path)).filter(Boolean))]) await ensureDir(d, a, dir, made)
  await pool(good, 4, async (x) => {
    try {
      await runWork(d, a.server.uuid, 'files/pull', { directory: dirOf(x.path) || '/', url: x.downloads[0], file_name: baseOf(x.path), ...(x.hashes?.sha512 ? { sha512: x.hashes.sha512 } : {}) })
      installed.push(x.path)
    } catch (e) {
      failed.push({ path: x.path, error: e instanceof Error ? e.message : 'failed' })
    }
  })
  await w.step('configs')
  await stillOff(a)
  const o = await applyOverrides(a, d, p.url, overrides.filter((n) => !mine(inPack(n))), made)
  trashed = o.trashed && trashed
  const loader = loaderOf(index.dependencies ?? {})
  const name = typeof index.name === 'string' && index.name ? index.name.slice(0, 128) : p.project.title
  await w.step('configs')
  const row = await sql.begin(async (tx) => {
    await tx`delete from content_installs where server_id = ${a.server.id} and kind = 'modpack'`
    const [r] = await tx`
      insert into content_installs (server_id, kind, source, project_id, version_id, version_name, name, path, files, installed_by)
      values (${a.server.id}, 'modpack', 'modrinth', ${p.project.id}, ${p.v.id}, ${p.v.version_number}, ${name}, '', ${[...installed, ...o.moved]}::text[], ${a.user.id})
      returning ${cols}`
    if (loader.software && loader.version) await tx`update servers set software = ${loader.software}, version = ${loader.version}, updated_at = now() where id = ${a.server.id}`
    return r
  })
  await w.done({
    item: out(row as Row, { id: p.v.id, name: p.v.version_number }),
    installed: installed.length,
    skipped: skipped.length,
    skippedFiles: skipped,
    failed,
    overrides: o.moved.length,
    warnings: [
      ...(o.warning ? [o.warning] : []),
      ...(keptWorlds.length ? [`The pack brings files for ${keptWorlds.join(', ')}. You have a world there, so it was left as it is.`] : []),
      ...(trashed ? [] : ['The node was short on space, so replaced files were deleted for good and are not in the trash.']),
    ],
    goneForGood: !trashed,
    keptWorlds,
    software: loader.software,
    version: loader.version,
    loader: loader.loader,
    backup,
  })
  await log(a, 'content.modpack', name, { version: p.v.version_number, installed: installed.length, skipped: skipped.length, failed: failed.length, software: loader.software, gameVersion: loader.version })
}

async function removeOldMods(a: Access, d: Daemon, w: Work): Promise<boolean> {
  let trashed = true
  await w.step('files')
  await stillOff(a)
  const old = (await sql`select ${cols} from content_installs where server_id = ${a.server.id} and (kind = 'modpack' or kind = 'mod')`) as Row[]
  const byDir = new Map<string, Set<string>>()
  for (const p of old.flatMap((r) => (r.kind === 'modpack' ? (r.files ?? []) : [r.path])).filter(Boolean)) byDir.set(dirOf(p), (byDir.get(dirOf(p)) ?? new Set()).add(baseOf(p)))
  await w.step('files', byDir.size > 0)
  for (const [dir, names] of byDir) {
    const there = await namesIn(d, a, dir || '/').catch((e) => {
      if (e instanceof ApiError && e.status !== 503) return []
      throw e
    })
    if (!(await putAway(d, a, dir || '/', there.filter((n) => names.has(n))))) trashed = false
  }
  await sql`delete from content_installs where server_id = ${a.server.id} and (kind = 'modpack' or kind = 'mod')`
  return trashed
}

content.get('/servers/:id/content/search', async (c) => {
  await access(c, 'content.read')
  const source = c.req.query('source') ?? ''
  if (source !== 'umod') throw bad('Search here only covers uMod. The panel searches Modrinth and Hangar itself.', 'source')
  const q = (c.req.query('q') ?? '').trim().slice(0, 100)
  const page = c.req.query('page') ? int(c.req.query('page'), 'page', { min: 1, max: 500 }) : 1
  const r = await umod.search(q, page)
  return c.json({ items: (r.data ?? []).map(umod.view), page: Number(r.current_page ?? page), pages: Number(r.last_page ?? 1), total: Number(r.total ?? 0) })
})

content.get('/servers/:id/workshop/collection/:collection', async (c) => {
  await access(c, 'content.read')
  const id = c.req.param('collection')
  if (!steam.isWorkshopId(id)) throw bad('That is not a Steam Workshop collection id.', 'collection')
  const col = await steam.collection(id)
  if (!col.found) throw notFound('That Workshop collection')
  return c.json({ id: col.id, title: col.title, items: col.items.map((x) => ({ id: x.id, title: x.title, updatedAt: x.updated ? steamName(x.updated) : null, found: x.found })) })
})

content.put('/servers/:id/workshop/collection', async (c) => {
  const a = await access(c, 'content.install')
  const b = await body(c)
  const id = b.collection === null || b.collection === '' ? null : str(b.collection, 'collection', { max: 12 })
  if (id !== null && !steam.isWorkshopId(id)) throw bad('That is not a Steam Workshop collection id.', 'collection')
  const saved = await sql.begin(async (tx) => {
    const [cur] = await tx`select value from server_game_state where server_id = ${a.server.id} and key = 'workshop'`
    const base = cur?.value && typeof cur.value === 'object' && !Array.isArray(cur.value) ? (cur.value as Record<string, unknown>) : {}
    const value = { ...base, collection: id ?? '' }
    await tx`insert into server_game_state (server_id, key, value) values (${a.server.id}, 'workshop', ${value}) on conflict (server_id, key) do update set value = excluded.value, updated_at = now()`
    const { variables } = await syncStateVars(tx as unknown as Sql, a.server.id, 'workshop', value)
    return { variables }
  })
  const variable = saved.variables.find((v) => STATE_VARS.workshop!.collection!.includes(v)) ?? null
  await log(a, 'content.workshop.collection', id ?? '', { variable })
  return c.json({ collection: id, savedTo: variable ? 'variable' : 'game-state', variable })
})

content.put('/servers/:id/content/workshop/order', async (c) => {
  const a = await access(c, 'content.install')
  const b = await body(c)
  if (!Array.isArray(b.order) || b.order.some((x) => typeof x !== 'string' || !/^\d{1,18}$/.test(x))) throw bad('order must be a list of install ids.', 'order')
  const order = b.order as string[]
  if (new Set(order).size !== order.length) throw bad('order has the same item twice.', 'order')
  const rows = (await sql`select ${cols} from content_installs where server_id = ${a.server.id} and kind = 'workshop'`) as Row[]
  const known = new Set(rows.map((r) => r.id))
  if (order.some((id) => !known.has(id))) throw bad('order has an item that is not in the Workshop list.', 'order')
  const rest = rows.filter((r) => !order.includes(r.id)).sort((x, y) => x.sort - y.sort)
  const all = [...order, ...rest.map((r) => r.id)]
  await sql.begin(async (tx) => {
    for (let i = 0; i < all.length; i++) await tx`update content_installs set sort = ${i} where id = ${all[i]!}`
  })
  const fresh = (await sql`select ${cols} from content_installs where server_id = ${a.server.id} and kind = 'workshop' order by sort`) as Row[]
  return c.json(fresh.map((r) => out(r, current(r))))
})

content.post('/servers/:id/content/workshop/apply', async (c) => {
  const a = await access(c, 'content.install')
  await ensureFree(a.server.id)
  const rows = (await sql`select ${cols} from content_installs where server_id = ${a.server.id} and kind = 'workshop' and enabled order by sort, id`) as Row[]
  const ids = rows.map((r) => r.project_id).filter(steam.isWorkshopId)
  const text = ids.map((id) => `resource.AddWorkshop("${id}")`).join('\n') + (ids.length ? '\n' : '')
  await raw(a.server.node_id, 'POST', at(a, 'files/write'), text, { file: WORKSHOP_FILE })
  await log(a, 'content.workshop.apply', WORKSHOP_FILE, { items: ids.length })
  return c.json({ file: WORKSHOP_FILE, items: ids.length })
})


content.get('/servers/:id/versions', async (c) => {
  const a = await access(c, 'settings.reinstall')
  const s = await srv(a)
  if (!isSupported(s.software)) return c.json({ software: s.software, current: s.version, versions: [], builds: [], supported: false })
  const versions = (await versionsFor(s.software)).slice(0, 64)
  const v = c.req.query('version')
  const builds = v ? (await buildsFor(s.software, v)).slice(0, 25) : []
  return c.json({ software: s.software, current: s.version, versions, builds, supported: true })
})

type Target = { id: string; name: string; software: string; startup: string; images: string[] }

async function targetTemplate(s: Srv, b: Record<string, unknown>, staff: boolean): Promise<Target | null> {
  const ref = b.template ?? b.software
  if (ref === undefined || ref === null || ref === '') return null
  const byId = b.template !== undefined && b.template !== null && b.template !== ''
  const want = byId ? (typeof b.template === 'number' ? String(b.template) : str(b.template, 'template', { max: 20 })) : str(b.software, 'software', { max: 40 })
  const field = byId ? 'template' : 'software'
  const rows = byId
    ? await sql`select id::text, name, game, software, startup, images from templates where id::text = ${want}`
    : await sql`select id::text, name, game, software, startup, images from templates where game = ${s.game} and software = ${want} order by (id = ${s.template_id}) desc, id limit 1`
  const t = rows[0]
  if (!t) throw bad(byId ? 'That template was not found.' : `There is no ${want} template for ${s.game} on this panel.`, field)
  if (t.game !== s.game) throw bad(`${t.name} is for ${t.game}. Use the switch game setting to change games.`, field)
  if (t.id === s.template_id) return null
  if (!staff && !(await offered(t.id))) throw bad(`${t.name} is not offered on this panel.`, field)
  const images = imageList(t.images).map((x) => x.image)
  if (!images.length) throw bad(`${t.name} has no images set up yet. Ask an admin.`, field)
  return { id: t.id, name: t.name, software: t.software, startup: t.startup, images }
}

content.post('/servers/:id/versions', async (c) => {
  const a = await access(c, 'settings.reinstall')
  const b = await body(c)
  const version = str(b.version, 'version', { max: 64 })
  const build = b.build === undefined || b.build === null || b.build === '' ? null : str(b.build, 'build', { max: 64 })
  const backupFirst = b.backupFirst === undefined || b.backupFirst === null ? false : bool(b.backupFirst, 'backupFirst')
  const s = await srv(a)
  const target = await targetTemplate(s, b, a.user.admin)
  const software = target?.software ?? s.software
  const templateId = target?.id ?? s.template_id
  await checkVersion(software, version, build)
  const { vars, version: vVar, build: bVar } = await versionVars(templateId)
  if (!vVar) throw new ApiError(422, 'no_version_variable', target ? `${target.name} has no version setting, so the panel can't switch to it.` : "This server's template has no version setting, so the panel can't change it.")
  const changed: Record<string, string> = { [vVar.env]: version }
  if (bVar) changed[bVar.env] = build ?? 'latest'
  const w = await claim(a, { kind: 'version', subject: `${target ? target.name : software} ${version}`, steps: [...(backupFirst ? ['backup'] : []), 'switch', 'install'] })
  try {
    await mustBeOff(a, 'Stop the server before changing its version.')
    if (backupFirst) await roomForBackup(a)
  } catch (e) {
    await w.drop()
    throw e
  }
  const plan = { software, version, build, variables: changed, template: templateId }
  w.run(async () => {
    const backup = backupFirst ? await backupFor(a, w, `Before ${target ? `${target.name} ` : ''}${version}`) : null
    await w.step('switch')
    await stillOff(a)
    await sql.begin(async (tx) => {
      if (target) {
        const old = await tx`select v.env, sv.value from server_variables sv join template_variables v on v.id = sv.variable_id where sv.server_id = ${a.server.id}`
        await tx`delete from server_variables where server_id = ${a.server.id}`
        for (const o of old as { env: string; value: string }[]) {
          const nv = vars.find((x) => x.env === o.env)
          if (nv && nv.id !== vVar.id && nv.id !== bVar?.id) await tx`insert into server_variables (server_id, variable_id, value) values (${a.server.id}, ${nv.id}, ${o.value})`
        }
        const [cur] = await tx`select image from servers where id = ${a.server.id}`
        const image = target.images.includes(cur.image) ? cur.image : target.images[0]!
        await tx`update servers set template_id = ${target.id}, software = ${target.software}, startup = ${target.startup}, image = ${image}, updated_at = now() where id = ${a.server.id}`
      }
      await tx`insert into server_variables (server_id, variable_id, value) values (${a.server.id}, ${vVar.id}, ${version}) on conflict (server_id, variable_id) do update set value = excluded.value`
      if (bVar) await tx`insert into server_variables (server_id, variable_id, value) values (${a.server.id}, ${bVar.id}, ${build ?? 'latest'}) on conflict (server_id, variable_id) do update set value = excluded.value`
      await tx`update servers set version = ${version}, updated_at = now() where id = ${a.server.id}`
      await w.hand('installing', 'install', { ...plan, backup }, tx as unknown as Sql)
      await pushSpec(a.server.id, tx)
    })
    await startInstall(a)
    await log(a, 'server.version', version, { from: s.version, to: version, build, software, ...(target ? { fromSoftware: s.software, template: target.id } : {}), ...(backup ? { backup } : {}) })
  })
  return c.json({ task: w.id, state: 'running', ...plan, backup: null }, 202)
})
