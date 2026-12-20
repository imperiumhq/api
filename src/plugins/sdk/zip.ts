import { deflateRawSync, inflateRawSync } from 'node:zlib'

export const LIMITS = {
  packageBytes: 20 * 1024 * 1024,
  files: 1000,
  fileBytes: 16 * 1024 * 1024,
  totalBytes: 64 * 1024 * 1024,
  ratio: 100,
}

export type Limits = typeof LIMITS

export class ZipError extends Error {}

const TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

export function crc32(data: Uint8Array) {
  let c = 0xffffffff
  for (let i = 0; i < data.length; i++) c = TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

export function zipPath(p: string) {
  if (!p || p.length > 255) return false
  if (/[\u0000-\u001f\u007f\\:]/.test(p)) return false
  if (p.startsWith('/')) return false
  const parts = p.split('/')
  if (parts.length > 16) return false
  return parts.every((s) => s !== '' && s !== '.' && s !== '..' && s.trim() === s)
}

const EOCD = 0x06054b50
const CEN = 0x02014b50
const LOC = 0x04034b50
const S_IFMT = 0o170000
const S_IFREG = 0o100000
const S_IFDIR = 0o040000

const mb = (n: number) => Math.round(n / 1024 / 1024)

export function readZip(bytes: Uint8Array, limits: Limits = LIMITS): Map<string, Uint8Array> {
  if (bytes.length > limits.packageBytes) throw new ZipError(`The package is over the ${mb(limits.packageBytes)} MB limit.`)
  if (bytes.length < 22) throw new ZipError('That file is not a zip package.')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let end = -1
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 0xffff); i--) {
    if (view.getUint32(i, true) === EOCD && i + 22 + view.getUint16(i + 20, true) === bytes.length) {
      end = i
      break
    }
  }
  if (end < 0) throw new ZipError('That file is not a zip package.')
  const count = view.getUint16(end + 10, true)
  const cdSize = view.getUint32(end + 12, true)
  const cdOffset = view.getUint32(end + 16, true)
  if (view.getUint16(end + 4, true) !== 0 || view.getUint16(end + 6, true) !== 0 || view.getUint16(end + 8, true) !== count) throw new ZipError('Split zip files are not supported.')
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new ZipError('Zip64 packages are not supported.')
  if (count > limits.files) throw new ZipError(`The package has more than ${limits.files} files.`)
  if (cdOffset + cdSize > end) throw new ZipError('The zip directory is damaged.')
  const out = new Map<string, Uint8Array>()
  const seen = new Set<string>()
  const dirs = new Set<string>()
  const ranges: [number, number][] = []
  let total = 0
  let p = cdOffset
  const dec = new TextDecoder('utf-8', { fatal: true })
  for (let i = 0; i < count; i++) {
    if (p + 46 > cdOffset + cdSize || view.getUint32(p, true) !== CEN) throw new ZipError('The zip directory is damaged.')
    const madeBy = view.getUint16(p + 4, true)
    const flags = view.getUint16(p + 8, true)
    const method = view.getUint16(p + 10, true)
    const crc = view.getUint32(p + 16, true)
    const csize = view.getUint32(p + 20, true)
    const usize = view.getUint32(p + 24, true)
    const nameLen = view.getUint16(p + 28, true)
    const extraLen = view.getUint16(p + 30, true)
    const commentLen = view.getUint16(p + 32, true)
    const diskStart = view.getUint16(p + 34, true)
    const external = view.getUint32(p + 38, true)
    const local = view.getUint32(p + 42, true)
    if (p + 46 + nameLen + extraLen + commentLen > cdOffset + cdSize) throw new ZipError('The zip directory is damaged.')
    const nameBytes = bytes.subarray(p + 46, p + 46 + nameLen)
    let name: string
    try {
      name = dec.decode(nameBytes)
    } catch {
      throw new ZipError('A file name in the package is not valid UTF-8.')
    }
    p += 46 + nameLen + extraLen + commentLen
    if (diskStart !== 0) throw new ZipError('Split zip files are not supported.')
    if (flags & 0x1) throw new ZipError(`${name} is encrypted. Packages cannot contain encrypted files.`)
    if (csize === 0xffffffff || usize === 0xffffffff || local === 0xffffffff) throw new ZipError('Zip64 packages are not supported.')
    const mode = madeBy >> 8 === 3 ? external >>> 16 : 0
    const kind = mode & S_IFMT
    const isDir = name.endsWith('/') || (external & 0x10) !== 0 || kind === S_IFDIR
    if (kind && kind !== S_IFREG && kind !== S_IFDIR) throw new ZipError(`${name} is a link or special file. Packages can only contain plain files.`)
    const clean = isDir ? name.replace(/\/+$/, '') : name
    if (!zipPath(clean)) throw new ZipError(`${name} is not a safe path. Paths must stay inside the package.`)
    const folded = clean.toLowerCase()
    if (seen.has(folded)) throw new ZipError(`${clean} is in the package twice.`)
    seen.add(folded)
    if (isDir) {
      if (usize !== 0) throw new ZipError(`${name} is a folder with data.`)
      dirs.add(folded)
      continue
    }
    if (method !== 0 && method !== 8) throw new ZipError(`${name} uses a compression method other than deflate.`)
    if (usize > limits.fileBytes) throw new ZipError(`${name} is over the ${mb(limits.fileBytes)} MB file limit.`)
    total += usize
    if (total > limits.totalBytes) throw new ZipError(`The package unpacks to more than ${mb(limits.totalBytes)} MB.`)
    if (method === 0 && csize !== usize) throw new ZipError(`${name} has the wrong size.`)
    if (method === 8 && usize > 1024 * 1024 && usize / Math.max(csize, 1) > limits.ratio) throw new ZipError(`${name} compresses suspiciously well. It looks like a zip bomb.`)
    if (local + 30 > cdOffset || view.getUint32(local, true) !== LOC) throw new ZipError(`The entry for ${name} is damaged.`)
    if (view.getUint16(local + 6, true) & 0x1) throw new ZipError(`${name} is encrypted. Packages cannot contain encrypted files.`)
    const localNameLen = view.getUint16(local + 26, true)
    if (Buffer.compare(Buffer.from(bytes.subarray(local + 30, local + 30 + localNameLen)), Buffer.from(nameBytes)) !== 0) throw new ZipError(`The entry for ${name} does not match the zip directory.`)
    const start = local + 30 + localNameLen + view.getUint16(local + 28, true)
    const stop = start + csize
    if (stop > cdOffset) throw new ZipError(`The entry for ${name} is damaged.`)
    for (const [a, b] of ranges) if (local < b && stop > a) throw new ZipError(`The entry for ${name} overlaps another entry.`)
    ranges.push([local, stop])
    const raw = bytes.subarray(start, stop)
    let data: Uint8Array
    if (method === 0) data = raw
    else {
      try {
        data = new Uint8Array(inflateRawSync(raw, { maxOutputLength: Math.max(usize, 1) }))
      } catch {
        throw new ZipError(`${name} does not unpack to the size it claims. It may be a zip bomb.`)
      }
    }
    if (data.length !== usize) throw new ZipError(`${name} does not unpack to the size it claims.`)
    if (crc32(data) !== crc) throw new ZipError(`${name} is damaged (checksum mismatch).`)
    out.set(clean, new Uint8Array(data))
  }
  const files = new Set([...out.keys()].map((k) => k.toLowerCase()))
  for (const k of out.keys()) {
    const parts = k.toLowerCase().split('/')
    for (let i = 1; i < parts.length; i++) if (files.has(parts.slice(0, i).join('/'))) throw new ZipError(`${k} is inside a file.`)
  }
  for (const d of dirs) if (files.has(d)) throw new ZipError(`${d} is both a file and a folder.`)
  return out
}

export type ZipEntry = { name: string; data: Uint8Array; mtime?: Date; mode?: number }

function dosTime(d: Date | undefined) {
  if (!d || d.getFullYear() < 1980) return { time: 0, date: 0x21 }
  return { time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate() }
}

export function writeZip(files: ZipEntry[]): Uint8Array {
  const enc = new TextEncoder()
  const parts: Uint8Array[] = []
  const centrals: Uint8Array[] = []
  let offset = 0
  const sorted = [...files].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  for (const f of sorted) {
    if (!zipPath(f.name)) throw new ZipError(`${f.name} is not a safe path.`)
    const name = enc.encode(f.name)
    const crc = crc32(f.data)
    const deflated = new Uint8Array(deflateRawSync(f.data, { level: 9 }))
    const stored = deflated.length >= f.data.length
    const body = stored ? f.data : deflated
    const method = stored ? 0 : 8
    const when = dosTime(f.mtime)
    const perm = (f.mode ?? 0o644) & 0o777
    const lh = new Uint8Array(30 + name.length)
    const lv = new DataView(lh.buffer)
    lv.setUint32(0, LOC, true)
    lv.setUint16(4, 20, true)
    lv.setUint16(6, 0x0800, true)
    lv.setUint16(8, method, true)
    lv.setUint16(10, when.time, true)
    lv.setUint16(12, when.date, true)
    lv.setUint32(14, crc, true)
    lv.setUint32(18, body.length, true)
    lv.setUint32(22, f.data.length, true)
    lv.setUint16(26, name.length, true)
    lh.set(name, 30)
    const ch = new Uint8Array(46 + name.length)
    const cv = new DataView(ch.buffer)
    cv.setUint32(0, CEN, true)
    cv.setUint16(4, (3 << 8) | 20, true)
    cv.setUint16(6, 20, true)
    cv.setUint16(8, 0x0800, true)
    cv.setUint16(10, method, true)
    cv.setUint16(12, when.time, true)
    cv.setUint16(14, when.date, true)
    cv.setUint32(16, crc, true)
    cv.setUint32(20, body.length, true)
    cv.setUint32(24, f.data.length, true)
    cv.setUint16(28, name.length, true)
    cv.setUint32(38, ((S_IFREG | perm) << 16) >>> 0, true)
    cv.setUint32(42, offset, true)
    ch.set(name, 46)
    parts.push(lh, body)
    centrals.push(ch)
    offset += lh.length + body.length
  }
  const cdSize = centrals.reduce((n, c) => n + c.length, 0)
  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, EOCD, true)
  ev.setUint16(8, sorted.length, true)
  ev.setUint16(10, sorted.length, true)
  ev.setUint32(12, cdSize, true)
  ev.setUint32(16, offset, true)
  const all = new Uint8Array(offset + cdSize + 22)
  let at = 0
  for (const part of [...parts, ...centrals, eocd]) {
    all.set(part, at)
    at += part.length
  }
  return all
}
