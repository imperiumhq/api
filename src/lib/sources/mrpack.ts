import { inflateRawSync } from 'node:zlib'
import { ApiError } from '../http'

export type ZipEntry = { name: string; method: number; size: number; compressed: number; offset: number }

const ENTRY_MAX = 16 * 1024 * 1024

const broken = () => new ApiError(422, 'bad_modpack', 'That modpack file is damaged or is not a zip.')

export function entries(buf: Uint8Array): ZipEntry[] {
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (v.getUint32(i, true) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw broken()
  const count = v.getUint16(eocd + 10, true)
  let p = v.getUint32(eocd + 16, true)
  const out: ZipEntry[] = []
  const dec = new TextDecoder()
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || v.getUint32(p, true) !== 0x02014b50) throw broken()
    const method = v.getUint16(p + 10, true)
    const compressed = v.getUint32(p + 20, true)
    const size = v.getUint32(p + 24, true)
    const nameLen = v.getUint16(p + 28, true)
    const extraLen = v.getUint16(p + 30, true)
    const commentLen = v.getUint16(p + 32, true)
    const offset = v.getUint32(p + 42, true)
    const name = dec.decode(buf.subarray(p + 46, p + 46 + nameLen))
    out.push({ name, method, size, compressed, offset })
    p += 46 + nameLen + extraLen + commentLen
  }
  return out
}

export function read(buf: Uint8Array, e: ZipEntry): Uint8Array {
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  if (e.offset + 30 > buf.length || v.getUint32(e.offset, true) !== 0x04034b50) throw broken()
  const start = e.offset + 30 + v.getUint16(e.offset + 26, true) + v.getUint16(e.offset + 28, true)
  const data = buf.subarray(start, start + e.compressed)
  if (e.size > ENTRY_MAX || data.length > ENTRY_MAX) throw new ApiError(422, 'bad_modpack', 'The file list of that modpack is too large.')
  if (e.method === 0) return data
  if (e.method === 8) {
    try {
      return new Uint8Array(inflateRawSync(data, { maxOutputLength: ENTRY_MAX }))
    } catch {
      throw broken()
    }
  }
  throw new ApiError(422, 'bad_modpack', 'That modpack uses a zip compression we cannot read.')
}

export type MrpackFile = { path: string; hashes: { sha1?: string; sha512?: string }; env?: { client?: string; server?: string }; downloads: string[]; fileSize?: number }
export type MrpackIndex = { formatVersion: number; game: string; versionId: string; name: string; files: MrpackFile[]; dependencies: Record<string, string> }

export function index(buf: Uint8Array): { index: MrpackIndex; overrides: string[] } {
  const list = entries(buf)
  const e = list.find((x) => x.name === 'modrinth.index.json')
  if (!e) throw new ApiError(422, 'bad_modpack', 'That file has no modrinth.index.json, so it is not a Modrinth modpack.')
  let parsed: MrpackIndex
  try {
    parsed = JSON.parse(new TextDecoder().decode(read(buf, e)))
  } catch {
    throw broken()
  }
  if (!parsed || !Array.isArray(parsed.files) || typeof parsed.dependencies !== 'object') throw broken()
  const overrides = overridePaths(list.map((x) => x.name))
  return { index: parsed, overrides }
}

export const safePath = (p: string) => typeof p === 'string' && p.length > 0 && p.length < 512 && !p.startsWith('/') && !p.includes('\\') && !p.split('/').some((s) => s === '..' || s === '.' || s === '') && !/[\0\r\n]/.test(p)

export function overridePaths(names: string[]): string[] {
  const out = new Map<string, string>()
  for (const prefix of ['overrides/', 'server-overrides/'])
    for (const n of names) {
      if (!n.startsWith(prefix) || n.endsWith('/')) continue
      const rel = n.slice(prefix.length)
      if (safePath(rel)) out.set(rel, n)
    }
  return [...out.values()]
}

export function serverFiles(idx: MrpackIndex) {
  const keep: MrpackFile[] = []
  const skipped: string[] = []
  for (const f of idx.files) {
    if (f.env?.server === 'unsupported' || !safePath(f.path) || !f.downloads?.length) skipped.push(f.path)
    else keep.push(f)
  }
  return { keep, skipped }
}

export function loaderOf(deps: Record<string, string>): { software: string | null; version: string | null; loader: string | null } {
  const version = deps.minecraft ?? null
  const pairs: [string, string][] = [['neoforge', 'neoforge'], ['forge', 'forge'], ['fabric-loader', 'fabric'], ['quilt-loader', 'quilt']]
  for (const [k, s] of pairs) if (deps[k]) return { software: s, version, loader: deps[k]! }
  return { software: null, version, loader: null }
}
