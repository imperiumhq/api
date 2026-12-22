import { ApiError } from '../http'

export type Fetcher = (url: string, init?: RequestInit) => Promise<Response>

export const USER_AGENT = 'imperiumhq/api (imperiumpanel.com)'

let current: Fetcher = (url, init) => fetch(url, init)

export const useFetch = (fn?: Fetcher) => {
  current = fn ?? ((url, init) => fetch(url, init))
}

const down = (who: string) => new ApiError(502, 'source_unavailable', `${who} is not answering right now. Try again in a minute.`)

export async function request(who: string, url: string, init: RequestInit = {}): Promise<Response> {
  let res: Response
  try {
    res = await current(url, { ...init, headers: { 'user-agent': USER_AGENT, accept: 'application/json', ...(init.headers as Record<string, string> | undefined) }, signal: init.signal ?? AbortSignal.timeout(20_000) })
  } catch {
    throw down(who)
  }
  if (res.status === 404) throw new ApiError(404, 'not_found', `${who} has no such project or version.`)
  if (res.status === 401 || res.status === 403) throw new ApiError(502, 'source_denied', `${who} refused the request. Check the API key in the panel settings.`)
  if (!res.ok) throw down(who)
  return res
}

export async function getJson<T>(who: string, url: string, init: RequestInit = {}): Promise<T> {
  const res = await request(who, url, init)
  try {
    return (await res.json()) as T
  } catch {
    throw down(who)
  }
}

export async function getBytes(who: string, url: string, max: number): Promise<Uint8Array> {
  const res = await request(who, url, { headers: { accept: '*/*' } })
  const len = Number(res.headers.get('content-length') ?? 0)
  if (len > max) throw new ApiError(422, 'too_large', `That file is over the ${Math.round(max / 1024 / 1024)} MB limit.`)
  const buf = new Uint8Array(await res.arrayBuffer())
  if (buf.length > max) throw new ApiError(422, 'too_large', `That file is over the ${Math.round(max / 1024 / 1024)} MB limit.`)
  return buf
}

const store = new Map<string, { at: number; value: Promise<unknown> }>()

const KEPT = 2000

export const cachedCount = () => store.size

export const TEN_MIN = 10 * 60_000

export function cached<T>(key: string, fn: () => Promise<T>, ttl = TEN_MIN): Promise<T> {
  const hit = store.get(key)
  if (hit && Date.now() - hit.at < ttl) return hit.value as Promise<T>
  const value = fn()
  store.delete(key)
  for (const old of store.keys()) {
    if (store.size < KEPT) break
    store.delete(old)
  }
  store.set(key, { at: Date.now(), value })
  value.catch(() => {
    if (store.get(key)?.value === value) store.delete(key)
  })
  return value
}

export const clearCache = () => store.clear()
