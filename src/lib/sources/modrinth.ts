import { cached, getJson } from './fetch'

const API = 'https://api.modrinth.com/v2'
const WHO = 'Modrinth'

export type MrFile = { url: string; filename: string; primary: boolean; size: number; hashes: { sha512?: string; sha1?: string } }
export type MrDependency = { project_id: string | null; version_id: string | null; dependency_type: 'required' | 'optional' | 'incompatible' | 'embedded' }
export type MrVersion = { id: string; project_id: string; name: string; version_number: string; version_type: string; game_versions: string[]; loaders: string[]; files: MrFile[]; dependencies: MrDependency[]; date_published: string }
export type MrProject = { id: string; slug: string; title: string; project_type: string; server_side?: string; versions?: string[] }

const safe = (id: string) => encodeURIComponent(id)

export function project(id: string) {
  return cached(`mr:project:${id}`, () => getJson<MrProject>(WHO, `${API}/project/${safe(id)}`))
}

export function versions(id: string, loaders: string[], gameVersions: string[]) {
  const q = new URLSearchParams()
  if (loaders.length) q.set('loaders', JSON.stringify(loaders))
  if (gameVersions.length) q.set('game_versions', JSON.stringify(gameVersions))
  return cached(`mr:versions:${id}:${q}`, () => getJson<MrVersion[]>(WHO, `${API}/project/${safe(id)}/version?${q}`))
}

export function version(id: string) {
  return cached(`mr:version:${id}`, () => getJson<MrVersion>(WHO, `${API}/version/${safe(id)}`))
}

export async function latest(id: string, loaders: string[], gameVersions: string[]): Promise<MrVersion | null> {
  const list = await versions(id, loaders, gameVersions)
  return list.find((v) => v.version_type === 'release') ?? list[0] ?? null
}

export const primaryFile = (v: MrVersion): MrFile | null => v.files.find((f) => f.primary) ?? v.files[0] ?? null

const CHUNK = 80

async function chunked<T>(ids: string[], fn: (part: string[]) => Promise<T[]>): Promise<T[]> {
  const list = [...new Set(ids)].sort()
  const out: T[] = []
  for (let i = 0; i < list.length; i += CHUNK) out.push(...(await fn(list.slice(i, i + CHUNK))))
  return out
}

export function projects(ids: string[]): Promise<MrProject[]> {
  return chunked(ids, (part) => cached(`mr:projects:${part.join(',')}`, () => getJson<MrProject[]>(WHO, `${API}/projects?ids=${encodeURIComponent(JSON.stringify(part))}`)))
}

export function versionsById(ids: string[]): Promise<MrVersion[]> {
  return chunked(ids, (part) => cached(`mr:versions-by-id:${part.join(',')}`, () => getJson<MrVersion[]>(WHO, `${API}/versions?ids=${encodeURIComponent(JSON.stringify(part))}`)))
}

export function pick(list: MrVersion[], loaders: string[], gameVersions: string[]): MrVersion | null {
  const fit = list
    .filter((v) => (!loaders.length || v.loaders.some((l) => loaders.includes(l))) && (!gameVersions.length || v.game_versions.some((g) => gameVersions.includes(g))))
    .sort((a, b) => b.date_published.localeCompare(a.date_published))
  return fit.find((v) => v.version_type === 'release') ?? fit[0] ?? null
}
