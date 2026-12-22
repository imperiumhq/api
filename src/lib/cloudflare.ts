import type { DnsRecord } from '../../contract/types'
import { ApiError } from './http'
import { setting } from './settings'

const API = 'https://api.cloudflare.com/client/v4'
const TIMEOUT_MS = 15_000

export const cloudflare = { fetch: (url: string, init: RequestInit): Promise<Response> => fetch(url, init) }

export type CfRecord = { id: string; type: string; name: string; content: string; ttl?: number; proxied?: boolean; comment?: string | null; data?: { priority?: number; weight?: number; port?: number; target?: string } | null }
type Answer<T> = { success?: boolean; result?: T; errors?: { code?: number; message?: string }[] }

export async function dnsToken(): Promise<string | null> {
  const { cloudflareToken } = await setting<{ cloudflareToken: string | null }>('domains')
  return cloudflareToken || process.env.CLOUDFLARE_TOKEN || null
}

const retry = (message: string) => new ApiError(503, 'dns_offline', message)
const refused = (message: string) => new ApiError(502, 'dns_refused', message)

async function call<T>(token: string, method: string, path: string, body?: unknown): Promise<T | null> {
  let res: Response
  try {
    res = await cloudflare.fetch(`${API}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch {
    throw retry('Cloudflare could not be reached. The panel tries again.')
  }
  const data = (await res.json().catch(() => null)) as Answer<T> | null
  if (res.ok && data?.success !== false) return data?.result ?? null
  if (res.status === 404 && method === 'DELETE') return null
  if (res.status === 429 || res.status >= 500) throw retry('Cloudflare is busy. The panel tries again.')
  if (res.status === 401 || res.status === 403) throw refused('Cloudflare refused the token. It needs the right to read zones and edit DNS for this domain.')
  const said = data?.errors?.map((e) => e.message).filter((m): m is string => typeof m === 'string').join(' ').slice(0, 300)
  if (res.status === 404) throw refused('Cloudflare does not know that record any more.')
  throw refused(said ? `Cloudflare said: ${said}` : `Cloudflare answered ${res.status}.`)
}

export async function findZone(token: string, domain: string): Promise<{ id: string; name: string }> {
  const parts = domain.split('.')
  for (let i = 0; i + 1 < parts.length; i++) {
    const name = parts.slice(i).join('.')
    const found = await call<{ id: string; name: string }[]>(token, 'GET', `/zones?name=${encodeURIComponent(name)}`)
    const hit = found?.find((z) => z.name === name)
    if (hit) return { id: hit.id, name: hit.name }
  }
  throw refused(`${domain} is not in the Cloudflare account of this token.`)
}

export async function checkZone(domain: string, token?: string | null): Promise<{ ok: boolean; zone: string | null; error: string | null }> {
  const t = token ?? (await dnsToken())
  if (!t) return { ok: false, zone: null, error: 'Add a Cloudflare token first.' }
  let made: { zone: string; id: string } | null = null
  try {
    const zone = await findZone(t, domain)
    const name = `_imperium-test-${Math.random().toString(36).slice(2, 10)}.${domain}`
    const r = await call<{ id: string }>(t, 'POST', `/zones/${zone.id}/dns_records`, { type: 'TXT', name, content: '"imperium test"', ttl: 60 })
    if (r?.id) made = { zone: zone.id, id: r.id }
    return { ok: true, zone: zone.name, error: null }
  } catch (e) {
    if (!(e instanceof ApiError)) throw e
    return { ok: false, zone: null, error: e.message }
  } finally {
    if (made) await deleteRecord(t, made.zone, made.id).catch(() => {})
  }
}

export const deleteRecord = (token: string, zone: string, id: string) => call(token, 'DELETE', `/zones/${zone}/dns_records/${encodeURIComponent(id)}`)

const TTL = 120

export function recordBody(r: DnsRecord, comment: string) {
  if (r.type !== 'SRV') return { type: r.type, name: r.name, content: r.value, ttl: TTL, proxied: false, comment }
  const [priority, weight, port, target] = r.value.split(' ')
  return { type: 'SRV', name: r.name, data: { priority: Number(priority), weight: Number(weight), port: Number(port), target }, ttl: TTL, comment }
}

export function sameRecord(have: CfRecord, want: DnsRecord) {
  if (have.type !== want.type || have.name.toLowerCase() !== want.name.toLowerCase() || have.proxied) return false
  if (want.type !== 'SRV') return have.content.toLowerCase() === want.value.toLowerCase()
  const d = have.data
  return !!d && `${d.priority} ${d.weight} ${d.port} ${String(d.target).replace(/\.$/, '')}`.toLowerCase() === want.value.toLowerCase()
}

const ADDRESS = ['A', 'AAAA']

const clash = (a: string, b: string) => a === b || a === 'CNAME' || b === 'CNAME' || (ADDRESS.includes(a) && ADDRESS.includes(b))

export async function writeRecords(token: string, zone: string, want: DnsRecord[], ours: { ids: string[]; comment: string }): Promise<string[]> {
  const mine: CfRecord[] = []
  for (const name of new Set(want.map((r) => r.name))) {
    const there = (await call<CfRecord[]>(token, 'GET', `/zones/${zone}/dns_records?name=${encodeURIComponent(name)}&per_page=100`)) ?? []
    for (const r of there) {
      if (ours.ids.includes(r.id) || r.comment === ours.comment) mine.push(r)
      else if (want.some((w) => w.name === name && clash(w.type, r.type))) throw new ApiError(409, 'dns_taken', `${name} is already used by another record in Cloudflare. Pick another name.`)
    }
  }
  const kept = new Set<string>()
  const todo: DnsRecord[] = []
  for (const w of want) {
    const same = mine.find((r) => !kept.has(r.id) && sameRecord(r, w))
    if (same) kept.add(same.id)
    else todo.push(w)
  }
  const gone = [...new Set([...mine.map((r) => r.id), ...ours.ids])].filter((id) => !kept.has(id))
  for (const w of [...todo]) {
    const old = mine.find((r) => gone.includes(r.id) && r.type === w.type && r.name.toLowerCase() === w.name.toLowerCase())
    if (!old) continue
    await call(token, 'PUT', `/zones/${zone}/dns_records/${old.id}`, recordBody(w, ours.comment))
    kept.add(old.id)
    gone.splice(gone.indexOf(old.id), 1)
    todo.splice(todo.indexOf(w), 1)
  }
  for (const id of gone) await deleteRecord(token, zone, id)
  for (const w of todo) {
    const made = await call<{ id: string }>(token, 'POST', `/zones/${zone}/dns_records`, recordBody(w, ours.comment))
    if (made?.id) kept.add(made.id)
  }
  return [...kept]
}
