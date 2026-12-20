import type { Context, MiddlewareHandler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { sql } from '../lib/db'
import { ApiError } from '../lib/http'
import { clientIp, limit } from '../lib/ratelimit'
import { allowlist, keyOf, match } from './allowlist'
import { DEMO_USERNAME, readOnlyMessage } from './mode'

export const MAX_BODY = 64 * 1024
export const FAKE_MARK = 'demo_fake_'
const MASK = '••••••••'

export const readOnly = () => new ApiError(403, 'demo_read_only', readOnlyMessage)

const SECRET_KEY = /(password|passwd|secret|token|api_?key|private_?key|licen[cs]e_?key|webhook|credential|dsn|smtp_?pass)/i
const unmasked = new Set(['GET /servers/:id/ws-token'])

export function scrub(v: unknown, key = ''): unknown {
  if (typeof v === 'string') {
    if (v.includes(FAKE_MARK)) return MASK
    if (key && SECRET_KEY.test(key) && v !== '') return MASK
    return v
  }
  if (Array.isArray(v)) return v.map((x) => scrub(x, key))
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, scrub(x, k)]))
  return v
}

async function isDemoUser(ref: string) {
  const [u] = await sql`select 1 from users where username = ${DEMO_USERNAME} and (id::text = ${ref} or uuid::text = ${ref} or username = ${ref}::citext)`
  return !!u
}

async function readBody(c: Context): Promise<{ text: string; json: unknown }> {
  if (c.req.method === 'GET' || c.req.method === 'HEAD') return { text: '', json: undefined }
  const text = await c.req.text()
  let json: unknown
  try {
    json = text ? JSON.parse(text) : undefined
  } catch {
    json = undefined
  }
  return { text, json }
}

const limitBody = bodyLimit({ maxSize: MAX_BODY, onError: (c) => c.json({ error: { code: 'too_large', message: 'That is too much data for the demo.' } }, 413) })

export const demoGuard: MiddlewareHandler = async (c, next) => {
  const path = c.req.path.replace(/^\/api(?=\/|$)/, '') || '/'
  const method = c.req.method
  const ip = clientIp(c) ?? 'unknown'
  limit(`demo:req:${ip}`, 300, 60_000)
  if (path === '/health' || path === '/demo') return next()
  if (path === '/demo/enter' && method === 'POST') {
    limit(`demo:enter:${ip}`, 20, 15 * 60_000)
    return next()
  }
  const hit = match(method, path)
  const key = hit ? keyOf(hit.route) : ''
  const rule = hit ? allowlist[key] : undefined
  if (!hit || !rule) throw readOnly()
  if (method !== 'GET') limit(`demo:write:${ip}`, 40, 60_000)
  if (rule.plugins && !rule.plugins.includes(hit.params.id ?? '')) throw readOnly()
  if (rule.notDemoUser && (await isDemoUser(hit.params[rule.notDemoUser] ?? ''))) throw readOnly()
  return limitBody(c, async () => {
    if (rule.keys || rule.maxBytes) {
      const b = await readBody(c)
      if (rule.maxBytes && new TextEncoder().encode(b.text).length > rule.maxBytes) throw new ApiError(422, 'too_large', 'The demo keeps edits small. Try something shorter.')
      if (rule.keys && b.json && typeof b.json === 'object' && !Array.isArray(b.json)) {
        for (const k of Object.keys(b.json)) if (!rule.keys.includes(k)) throw readOnly()
      }
    }
    if (rule.creates) limit(`demo:create:${ip}`, 30, 3_600_000)
    await next()
    if (unmasked.has(key) || key === 'GET /plugins/:id/asset/*') return
    const type = c.res.headers.get('content-type') ?? ''
    if (!type.includes('application/json')) return
    const text = await c.res.clone().text()
    if (!text) return
    let data: unknown
    try {
      data = JSON.parse(text)
    } catch {
      return
    }
    const headers = new Headers(c.res.headers)
    headers.delete('content-length')
    const status = c.res.status
    c.res = undefined as unknown as Response
    c.res = new Response(JSON.stringify(scrub(data)), { status, headers })
  })
}
