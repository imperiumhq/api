import { cached, getJson } from './fetch'

const API = 'https://hangar.papermc.io/api/v1'
const WHO = 'Hangar'

export type HgDownload = { fileInfo: { name: string; sizeBytes: number; sha256Hash: string } | null; externalUrl: string | null; downloadUrl: string | null }
export type HgVersion = { name: string; createdAt: string; channel: { name: string }; downloads: Record<string, HgDownload>; platformDependencies: Record<string, string[]>; pluginDependencies?: Record<string, { name: string; required: boolean }[]> }
export type HgProject = { name: string; namespace: { owner: string; slug: string } }

export const slugOf = (id: string) => id.split('/').pop() ?? id
const safe = (id: string) => encodeURIComponent(slugOf(id))

export function project(id: string) {
  return cached(`hg:project:${id}`, () => getJson<HgProject>(WHO, `${API}/projects/${safe(id)}`))
}

export function versions(id: string, platform: string, gameVersion?: string, channel?: string) {
  const q = new URLSearchParams({ limit: '25', platform })
  if (gameVersion) q.set('platformVersion', gameVersion)
  if (channel) q.set('channel', channel)
  return cached(`hg:versions:${id}:${q}`, () => getJson<{ result: HgVersion[] }>(WHO, `${API}/projects/${safe(id)}/versions?${q}`).then((r) => r.result))
}

export function version(id: string, name: string) {
  return cached(`hg:version:${id}:${name}`, () => getJson<HgVersion>(WHO, `${API}/projects/${safe(id)}/versions/${encodeURIComponent(name)}`))
}

const stable = (v: HgVersion) => !/beta|alpha|snapshot|dev|pre/i.test(v.channel.name)

export async function latest(id: string, platform: string, gameVersion?: string): Promise<HgVersion | null> {
  const releases = await versions(id, platform, gameVersion, 'Release').catch(() => [] as HgVersion[])
  if (releases.length) return releases[0]!
  const list = await versions(id, platform, gameVersion)
  return list.find(stable) ?? list[0] ?? null
}

export function download(id: string, v: HgVersion, platform: string): { url: string; filename: string } | null {
  const d = v.downloads[platform]
  if (!d) return null
  const url = d.downloadUrl ?? d.externalUrl ?? `${API}/projects/${safe(id)}/versions/${encodeURIComponent(v.name)}/${platform}/download`
  const filename = d.fileInfo?.name ?? `${slugOf(id)}-${v.name}.jar`
  return { url, filename }
}
