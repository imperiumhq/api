import { ApiError } from '../http'
import { setting } from '../settings'
import { cached, getJson } from './fetch'

const API = 'https://api.curseforge.com/v1'
const WHO = 'CurseForge'

export type CfFile = { id: number; modId: number; displayName: string; fileName: string; downloadUrl: string | null; releaseType: number; gameVersions: string[]; hashes: { value: string; algo: number }[]; dependencies: { modId: number; relationType: number }[] }
export type CfMod = { id: number; name: string; slug: string }

export const loaderType: Record<string, number> = { forge: 1, fabric: 4, quilt: 5, neoforge: 6 }

export async function key(): Promise<string> {
  const k = (await setting<{ curseforgeKey: string | null }>('integrations')).curseforgeKey
  if (typeof k !== 'string' || !k) throw new ApiError(422, 'curseforge_key', 'CurseForge needs an API key. An admin can add one under panel settings, integrations.')
  return k
}

const get = async <T>(path: string) => getJson<{ data: T }>(WHO, `${API}${path}`, { headers: { 'x-api-key': await key() } }).then((r) => r.data)

const numeric = (id: string) => {
  if (!/^\d{1,12}$/.test(id)) throw new ApiError(422, 'invalid', 'CurseForge project ids are numbers.', 'projectId')
  return id
}

export function mod(id: string) {
  return cached(`cf:mod:${id}`, () => get<CfMod>(`/mods/${numeric(id)}`))
}

export function files(id: string, gameVersion?: string, loader?: string) {
  const q = new URLSearchParams({ pageSize: '25' })
  if (gameVersion) q.set('gameVersion', gameVersion)
  if (loader && loaderType[loader]) q.set('modLoaderType', String(loaderType[loader]))
  return cached(`cf:files:${id}:${q}`, () => get<CfFile[]>(`/mods/${numeric(id)}/files?${q}`))
}

export function file(id: string, fileId: string) {
  return cached(`cf:file:${id}:${fileId}`, () => get<CfFile>(`/mods/${numeric(id)}/files/${numeric(fileId)}`))
}

export async function latest(id: string, gameVersion?: string, loader?: string): Promise<CfFile | null> {
  const list = await files(id, gameVersion, loader)
  return list.find((f) => f.releaseType === 1) ?? list[0] ?? null
}

export function downloadUrl(f: CfFile): string {
  if (f.downloadUrl) return f.downloadUrl
  throw new ApiError(422, 'author_blocked', `The author of ${f.displayName} does not allow downloads outside CurseForge. Download it from its CurseForge page and upload it to the server.`, 'projectId')
}
