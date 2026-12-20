import { ApiError } from '../http'
import { cached, getJson } from './fetch'

const FILL = 'https://fill.papermc.io/v3/projects'

const stable = (v: string) => !/(rc|pre|snapshot|beta|alpha|w\d|craftmine)/i.test(v)
const byVersion = (a: string, b: string) => b.localeCompare(a, undefined, { numeric: true })

export const supported = ['paper', 'folia', 'velocity', 'purpur', 'fabric', 'vanilla', 'neoforge'] as const
export type Software = (typeof supported)[number]
export const isSupported = (s: string): s is Software => (supported as readonly string[]).includes(s)

export function neoToMc(v: string) {
  const p = v.split('.').map(Number)
  if (p[0]! >= 26) return p.slice(0, p.length - 1).join('.')
  return p[1] ? `1.${p[0]}.${p[1]}` : `1.${p[0]}`
}

const neoAll = () => cached('v:neoforge:all', () => getJson<{ versions: string[] }>('NeoForge', 'https://maven.neoforged.net/api/maven/versions/releases/net/neoforged/neoforge').then((r) => r.versions.filter(stable)))

export function versionsFor(software: string): Promise<string[]> {
  if (!isSupported(software)) return Promise.reject(new ApiError(422, 'unsupported', `We can't list versions for ${software} yet.`))
  return cached(`v:${software}`, async () => {
    if (software === 'paper' || software === 'folia' || software === 'velocity')
      return getJson<{ versions: Record<string, string[]> }>('PaperMC', `${FILL}/${software}`).then((r) => Object.values(r.versions).flat().filter(stable).sort(byVersion))
    if (software === 'purpur') return getJson<{ versions: string[] }>('Purpur', 'https://api.purpurmc.org/v2/purpur').then((r) => r.versions.filter(stable).sort(byVersion))
    if (software === 'fabric') return getJson<{ version: string; stable: boolean }[]>('Fabric', 'https://meta.fabricmc.net/v2/versions/game').then((r) => r.filter((v) => v.stable).map((v) => v.version))
    if (software === 'vanilla') return getJson<{ versions: { id: string; type: string }[] }>('Mojang', 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json').then((r) => r.versions.filter((v) => v.type === 'release').map((v) => v.id))
    return neoAll().then((all) => [...new Set(all.map(neoToMc))].sort(byVersion))
  })
}

export function buildsFor(software: string, version: string): Promise<string[]> {
  if (!isSupported(software)) return Promise.reject(new ApiError(422, 'unsupported', `We can't list builds for ${software} yet.`))
  return cached(`b:${software}:${version}`, async () => {
    if (software === 'paper' || software === 'folia' || software === 'velocity')
      return getJson<{ id: number }[]>('PaperMC', `${FILL}/${software}/versions/${encodeURIComponent(version)}/builds`).then((r) => r.map((b) => String(b.id)))
    if (software === 'purpur') return getJson<{ builds: { all: string[] } }>('Purpur', `https://api.purpurmc.org/v2/purpur/${encodeURIComponent(version)}`).then((r) => [...r.builds.all].reverse())
    if (software === 'fabric') return getJson<{ version: string }[]>('Fabric', 'https://meta.fabricmc.net/v2/versions/loader').then((r) => r.map((l) => l.version))
    if (software === 'neoforge') return neoAll().then((all) => all.filter((v) => neoToMc(v) === version).sort(byVersion))
    return [version]
  })
}

export function gameVersion(version: string, software: string): string | undefined {
  const y = version.match(/^(\d{2})\.\d+(\.\d+)?/)
  if (y && Number(y[1]) >= 25 && software !== 'neoforge') return y[0]
  const m = version.match(/(?<![\d.])1\.\d+(\.\d+)?/)
  if (m) return m[0]
  if (software === 'neoforge') {
    const n = version.match(/(\d+)\.(\d+)/)
    if (n) return n[2] === '0' ? `1.${n[1]}` : `1.${n[1]}.${n[2]}`
  }
  const plain = version.match(/^\d{2}\.\d+(\.\d+)?$/)
  return plain ? plain[0] : undefined
}
