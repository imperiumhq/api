import type { Context, MiddlewareHandler } from 'hono'
import { ApiError } from './http'
import { keepPeer } from './ratelimit'

const KIB = 1024
const MIB = 1024 * KIB
export const SMALL = 64 * KIB

const OWN = /^\/(daemon|import\/takeover|relay)\//
const LIMITS: [RegExp, number][] = [
  [/^\/auth\/sso\/[^/]+\/callback$/, 3 * MIB],
  [/^\/auth\//, SMALL],
  [/^\/hooks\//, 25 * MIB],
  [/^\/scim\//, 4 * MIB],
]

const tooLarge = () => new ApiError(413, 'too_large', 'That is too much data.')

export async function readBody(c: Context<any>, max: number): Promise<Uint8Array> {
  if (Number(c.req.header('content-length') ?? 0) > max) throw tooLarge()
  const parts: Uint8Array[] = []
  let size = 0
  const reader = c.req.raw.body?.getReader()
  while (reader) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > max) {
      await reader.cancel().catch(() => {})
      throw tooLarge()
    }
    parts.push(value)
  }
  const all = new Uint8Array(size)
  let at = 0
  for (const p of parts) {
    all.set(p, at)
    at += p.length
  }
  c.req.bodyCache.arrayBuffer = Promise.resolve(all.buffer) as unknown as ArrayBuffer
  return all
}

export const smallBodies: MiddlewareHandler = async (c, next) => {
  const path = c.req.path.replace(/^\/api(?=\/)/, '')
  if (!c.req.raw.body || OWN.test(path)) return next()
  const known = LIMITS.find(([at]) => at.test(path))?.[1]
  if (known === undefined && c.get('auth')) return next()
  const { url, method, headers, signal } = c.req.raw
  let bytes: Uint8Array
  try {
    bytes = await readBody(c, known ?? SMALL)
  } catch (e) {
    if (known === undefined && e instanceof ApiError) throw new ApiError(401, 'unauthenticated', 'Sign in to continue.')
    throw e
  }
  keepPeer(c)
  c.req.bodyCache = {}
  c.req.raw = new Request(url, { method, headers, signal, body: bytes as unknown as BodyInit })
  return next()
}
