import { ApiError } from '../http'
import { cached, getJson } from './fetch'

const SITE = 'https://umod.org'
const WHO = 'uMod'

export type UmodPlugin = { name: string; title: string; slug: string; description: string; author: string; latest_release_version: string | null; download_url: string; downloads: number; icon_url: string | null; url: string; games_detail?: { slug: string }[] }
type Page = { data: UmodPlugin[]; current_page: number; last_page: number; total: number }

const slugOk = (s: string) => /^[a-z0-9][a-z0-9-]{0,99}$/.test(s)

export function plugin(slug: string): Promise<UmodPlugin> {
  if (!slugOk(slug)) throw new ApiError(422, 'invalid', 'That is not a uMod plugin id.', 'projectId')
  return cached(`umod:plugin:${slug}`, () => getJson<UmodPlugin>(WHO, `${SITE}/plugins/${slug}.json`))
}

export function search(query: string, page: number, game = 'rust'): Promise<Page> {
  const q = new URLSearchParams({ query, page: String(page), sort: 'downloads', sortdir: 'desc' })
  q.append('categories[]', game)
  return cached(`umod:search:${q}`, () => getJson<Page>(WHO, `${SITE}/plugins/search.json?${q}`))
}

export function downloadUrl(p: UmodPlugin): string {
  try {
    const u = new URL(p.download_url)
    if (u.protocol === 'https:' && u.hostname === 'umod.org') return u.toString()
  } catch {}
  if (!/^[A-Za-z0-9_]{1,100}$/.test(p.name)) throw new ApiError(502, 'bad_file', 'uMod sent a plugin name we cannot use.')
  return `${SITE}/plugins/${p.name}.cs`
}

export const view = (p: UmodPlugin) => ({ projectId: p.slug, name: p.title, description: p.description ?? '', author: p.author ?? '', version: p.latest_release_version ?? null, downloads: Number(p.downloads ?? 0), iconUrl: p.icon_url || null, url: p.url })
