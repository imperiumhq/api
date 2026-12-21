export type FrameKind = 'S' | 'F' | 'D' | 'G' | 'I' | 'K' | 'O' | 'E' | 'X' | 'R'

export const MAX_FRAME = 1024 * 1024
export const CHUNK = 64 * 1024
const HEAD = 5
const enc = new TextEncoder()

export type Frame = { kind: FrameKind; data: Uint8Array }

export function frame(kind: FrameKind, data: Uint8Array | string = ''): Uint8Array {
  const body = typeof data === 'string' ? enc.encode(data) : data
  if (body.length > MAX_FRAME) throw new Error('A frame is over 1 MB.')
  const out = new Uint8Array(HEAD + body.length)
  out[0] = kind.charCodeAt(0)
  new DataView(out.buffer).setUint32(1, body.length)
  out.set(body, HEAD)
  return out
}

export function* chunks(kind: FrameKind, data: Uint8Array) {
  for (let at = 0; at < data.length; at += CHUNK) yield frame(kind, data.subarray(at, at + CHUNK))
}

export function frameReader(onFrame: (f: Frame) => void) {
  let parts: Uint8Array[] = []
  let size = 0
  let need = HEAD
  const take = () => {
    const all = parts.length === 1 ? parts[0]! : Buffer.concat(parts)
    parts = []
    size = 0
    return all
  }
  return (chunk: Uint8Array) => {
    parts.push(chunk)
    size += chunk.length
    while (size >= need) {
      const all = take()
      const len = new DataView(all.buffer, all.byteOffset, all.byteLength).getUint32(1)
      if (len > MAX_FRAME) throw new Error('A frame is over 1 MB.')
      const end = HEAD + len
      if (all.length < end) {
        parts = [all]
        size = all.length
        need = end
        return
      }
      onFrame({ kind: String.fromCharCode(all[0]!) as FrameKind, data: all.slice(HEAD, end) })
      need = HEAD
      if (all.length > end) {
        parts = [all.subarray(end)]
        size = all.length - end
      }
    }
  }
}
