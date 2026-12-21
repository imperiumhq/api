import { compareVersions, newer, sameVersion, validVersion } from './versions'

export const RELEASE_KEYS = ['66a87f258d53360020ffe74be3f82be975d3972de4c016c816fd5e0a9e37ee9a']
const INDEX_URL = 'https://github.com/imperiumhq/daemon/releases/download/release-index/index.json'
const CONTEXT = 'imperium-release-index-v1\n'
const MAX_BYTES = 2 * 1024 * 1024
const MAX_NOTES = 20_000

export type Channel = 'stable' | 'beta'
export type Release = { version: string; channel: Channel; releasedAt: number; minFrom: string | null; layout: number; notes: string; withdrawn: string | null }
export type ReleaseIndex = { issuedAt: number; releases: Release[] }

export class ReleaseError extends Error {}

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>
let fetcher: Fetcher = (u, i) => fetch(u, i)
let testKeys: string[] | undefined
const testing = () => process.env.NODE_ENV !== 'production'
const trusted = () => testKeys ?? (testing() && process.env.IMPERIUM_RELEASE_PUBKEY ? [process.env.IMPERIUM_RELEASE_PUBKEY] : RELEASE_KEYS)
const indexUrl = () => (testing() && process.env.IMPERIUM_INDEX_URL) || INDEX_URL
export function useReleases(o?: { fetch?: Fetcher; key?: string }) {
  fetcher = o?.fetch ?? ((u, i) => fetch(u, i))
  testKeys = o?.key ? [o.key] : undefined
}

export const plainNotes = (v: unknown) =>
  typeof v === 'string'
    ? v
        .replace(/\r\n?/g, '\n')
        .replace(/[^\P{C}\n\t]/gu, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
        .slice(0, MAX_NOTES)
    : ''

const whole = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0

function release(v: unknown): Release | null {
  const o = v && typeof v === 'object' ? (v as Record<string, unknown>) : {}
  if (!validVersion(o.version) || (o.channel !== 'stable' && o.channel !== 'beta') || !whole(o.released_at) || !whole(o.layout)) return null
  if (o.min_from !== undefined && o.min_from !== null && !validVersion(o.min_from)) return null
  return { version: o.version, channel: o.channel, releasedAt: o.released_at, minFrom: (o.min_from as string | null | undefined) ?? null, layout: o.layout, notes: plainNotes(o.notes), withdrawn: typeof o.withdrawn === 'string' ? plainNotes(o.withdrawn).slice(0, 300) || 'No reason was given.' : null }
}

export async function openIndex(text: string, keys = trusted()): Promise<ReleaseIndex> {
  let payload: Uint8Array<ArrayBuffer>
  let signature: Uint8Array<ArrayBuffer>
  try {
    const e = JSON.parse(text) as { payload: string; signature: string }
    payload = new Uint8Array(Buffer.from(e.payload, 'base64'))
    signature = new Uint8Array(Buffer.from(e.signature, 'base64'))
  } catch {
    throw new ReleaseError('The release list could not be read.')
  }
  const message = new Uint8Array(Buffer.concat([Buffer.from(CONTEXT), payload]))
  let signed = false
  for (const hex of keys) {
    const key = await crypto.subtle.importKey('raw', new Uint8Array(Buffer.from(hex, 'hex')), { name: 'Ed25519' }, false, ['verify'])
    signed ||= await crypto.subtle.verify('Ed25519', key, signature, message)
  }
  if (!signed) throw new ReleaseError('The release list is not signed by Imperium, so it was not used.')
  const index = JSON.parse(new TextDecoder().decode(payload)) as { schema?: unknown; issued_at?: unknown; releases?: unknown }
  if (index.schema !== 1 || !whole(index.issued_at) || !Array.isArray(index.releases)) throw new ReleaseError('The release list has a newer format. Update with the installer once.')
  return { issuedAt: index.issued_at, releases: index.releases.map(release).filter((r) => r !== null) }
}

export async function fetchIndex(version: string): Promise<ReleaseIndex> {
  let res: Response
  try {
    res = await fetcher(indexUrl(), { headers: { accept: 'application/json', 'user-agent': `imperium-panel/${version}` }, signal: AbortSignal.timeout(20_000) })
  } catch {
    throw new ReleaseError('Could not reach GitHub to check for updates.')
  }
  if (res.status === 404) throw new ReleaseError('No release list has been published yet.')
  if (!res.ok) throw new ReleaseError(`GitHub answered ${res.status} when checking for updates.`)
  if (Number(res.headers.get('content-length') ?? 0) > MAX_BYTES) throw new ReleaseError('The release list is too big.')
  const text = await res.text()
  if (text.length > MAX_BYTES) throw new ReleaseError('The release list is too big.')
  return openIndex(text)
}

export const channelOf = (version: string): Channel => (version.includes('-') ? 'beta' : 'stable')

const sorted = (list: Release[]) => [...list].sort((a, b) => compareVersions(b.version, a.version) ?? 0)

export function nextRelease(list: Release[], installed: string, channel: Channel): Release | null {
  return sorted(list).find((r) => !r.withdrawn && (channel === 'beta' || r.channel === 'stable') && newer(r.version, installed) && (!r.minFrom || !newer(r.minFrom, installed))) ?? null
}

export function nodeRelease(list: Release[], installed: string): Release | null {
  return list.find((r) => !r.withdrawn && sameVersion(r.version, installed)) ?? null
}
