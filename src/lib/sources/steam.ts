import { cached, request } from './fetch'

const API = 'https://api.steampowered.com/ISteamRemoteStorage/GetPublishedFileDetails/v1/'
const WHO = 'Steam'

export type WorkshopItem = { id: string; title: string; updated: number | null; found: boolean }

export const isWorkshopId = (id: string) => /^\d{6,12}$/.test(id)

export async function items(ids: string[]): Promise<Map<string, WorkshopItem>> {
  const list = [...new Set(ids.filter(isWorkshopId))].sort()
  const out = new Map<string, WorkshopItem>()
  if (!list.length) return out
  const found = await cached(`steam:${list.join(',')}`, async () => {
    const form = new URLSearchParams({ itemcount: String(list.length) })
    list.forEach((id, i) => form.set(`publishedfileids[${i}]`, id))
    const res = await request(WHO, API, { method: 'POST', body: form.toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } })
    const data = (await res.json().catch(() => ({}))) as { response?: { publishedfiledetails?: { publishedfileid: string; result: number; title?: string; time_updated?: number }[] } }
    return data.response?.publishedfiledetails ?? []
  })
  for (const d of found) out.set(d.publishedfileid, { id: d.publishedfileid, title: d.title ?? `Workshop item ${d.publishedfileid}`, updated: d.time_updated ?? null, found: d.result === 1 })
  return out
}

export async function item(id: string): Promise<WorkshopItem> {
  return (await items([id])).get(id) ?? { id, title: `Workshop item ${id}`, updated: null, found: false }
}

const COLLECTION_API = 'https://api.steampowered.com/ISteamRemoteStorage/GetCollectionDetails/v1/'

export type Collection = { id: string; title: string; found: boolean; items: WorkshopItem[] }

export async function collection(id: string): Promise<Collection> {
  const children = await cached(`steam:collection:${id}`, async () => {
    const form = new URLSearchParams({ collectioncount: '1', 'publishedfileids[0]': id })
    const res = await request(WHO, COLLECTION_API, { method: 'POST', body: form.toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } })
    const data = (await res.json().catch(() => ({}))) as { response?: { collectiondetails?: { publishedfileid: string; result: number; children?: { publishedfileid: string; sortorder?: number; filetype?: number }[] }[] } }
    const d = data.response?.collectiondetails?.find((x) => x.publishedfileid === id)
    if (!d || d.result !== 1) return null
    return [...(d.children ?? [])].sort((a, b) => (a.sortorder ?? 0) - (b.sortorder ?? 0)).filter((c) => (c.filetype ?? 0) === 0 && isWorkshopId(c.publishedfileid)).map((c) => c.publishedfileid)
  })
  if (!children) return { id, title: `Workshop collection ${id}`, found: false, items: [] }
  const details = await items([id, ...children])
  const self = details.get(id)
  return { id, title: self?.title ?? `Workshop collection ${id}`, found: true, items: children.map((c) => details.get(c) ?? { id: c, title: `Workshop item ${c}`, updated: null, found: false }) }
}
