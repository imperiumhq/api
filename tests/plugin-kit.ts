import { afterAll, afterEach } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { sql } from '../src/lib/db'
import { bwrapAvailable, network, stopAll } from '../src/plugins/supervisor'
import { crc32, writeZip } from '../src/plugins/sdk/zip'
import { app } from './helpers'
import { TEST_REGISTRY_KEY_ID } from '../src/plugins/keys'
import { signPackage, signRevocations, type Revocations } from '../src/plugins/sdk/signature'

export const TEST_REGISTRY_PRIVATE_KEY = 'MC4CAQAwBQYDK2VwBCIEIOMc527huYgmGFZdst2Taeko7MFEW9L6QH8roZzJ79lZ'

const testKey = crypto.subtle.importKey('pkcs8', Buffer.from(TEST_REGISTRY_PRIVATE_KEY, 'base64'), { name: 'Ed25519' }, false, ['sign'])

export const sha256Hex = (bytes: Uint8Array) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex')

export async function registrySign(bytes: Uint8Array, id: string, version: string, opts: { keyId?: string; key?: CryptoKey; source?: string } = {}) {
  return JSON.stringify(await signPackage(opts.key ?? (await testKey), opts.keyId ?? TEST_REGISTRY_KEY_ID, id, version, sha256Hex(bytes), new Date('2026-12-01T12:00:00Z'), opts.source))
}

export async function revocationList(list: Revocations, key?: CryptoKey) {
  return JSON.stringify(await signRevocations(key ?? (await testKey), TEST_REGISTRY_KEY_ID, list))
}

const dir = mkdtempSync(join(tmpdir(), 'imperium-plugins-'))
process.env.DATA_DIR = dir
process.env.PLUGIN_RESTART_MS = '20'
process.env.PLUGIN_MAX_CRASHES = '3'
export const sandboxed = bwrapAvailable()
if (!sandboxed) process.env.PLUGIN_SANDBOX = 'off'

const realFetch = network.fetch
const realCheck = network.check

export const outbound: { url: string; method: string }[] = []

export function fakeNetwork(reply: (url: string) => Response = () => new Response('pong')) {
  network.fetch = async (url, init) => {
    outbound.push({ url, method: String(init.method ?? 'GET') })
    return reply(url)
  }
  network.check = async (url) => ({ url: new URL(url), ips: ['192.0.2.1'] })
}

export async function cleanPlugins() {
  await stopAll()
  network.fetch = realFetch
  network.check = realCheck
  outbound.length = 0
  for (const r of await sql`select nspname from pg_namespace where nspname like 'plugin\\_%'`) await sql.unsafe(`drop schema if exists "${r.nspname}" cascade`)
  for (const r of await sql`select rolname from pg_roles where rolname like 'plugin\\_%'`) {
    await sql.unsafe(`drop owned by "${r.rolname}" cascade`)
    await sql.unsafe(`drop role "${r.rolname}"`)
  }
}

afterEach(cleanPlugins)
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const enc = new TextEncoder()

export function pkg(manifest: Record<string, unknown>, files: Record<string, string | Uint8Array> = {}) {
  const all = { 'imperium.json': JSON.stringify(manifest), ...files }
  return writeZip(Object.entries(all).map(([name, data]) => ({ name, data: typeof data === 'string' ? enc.encode(data) : data })))
}

export const manifest = (o: Record<string, unknown> = {}) => ({ id: 'acme.notes', name: 'Notes', version: '1.0.0', kind: 'plugin', engine: '>=0.5.0-beta.2', ...o })

export type RawEntry = { name: string; data: Uint8Array | string; mode?: number; deflate?: boolean; claim?: number; madeBy?: number }

export function rawZip(entries: RawEntry[]) {
  const parts: Uint8Array[] = []
  const central: Uint8Array[] = []
  let offset = 0
  for (const e of entries) {
    const name = enc.encode(e.name)
    const data = typeof e.data === 'string' ? enc.encode(e.data) : e.data
    const body = e.deflate ? new Uint8Array(deflateRawSync(data)) : data
    const usize = e.claim ?? data.length
    const lh = new Uint8Array(30 + name.length)
    const lv = new DataView(lh.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true)
    lv.setUint16(8, e.deflate ? 8 : 0, true)
    lv.setUint32(14, crc32(data), true)
    lv.setUint32(18, body.length, true)
    lv.setUint32(22, usize, true)
    lv.setUint16(26, name.length, true)
    lh.set(name, 30)
    const ch = new Uint8Array(46 + name.length)
    const cv = new DataView(ch.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, e.madeBy ?? (3 << 8) | 20, true)
    cv.setUint16(6, 20, true)
    cv.setUint16(10, e.deflate ? 8 : 0, true)
    cv.setUint32(16, crc32(data), true)
    cv.setUint32(20, body.length, true)
    cv.setUint32(24, usize, true)
    cv.setUint16(28, name.length, true)
    cv.setUint32(38, ((e.mode ?? 0o100644) << 16) >>> 0, true)
    cv.setUint32(42, offset, true)
    ch.set(name, 46)
    parts.push(lh, body)
    central.push(ch)
    offset += lh.length + body.length
  }
  const size = central.reduce((n, c) => n + c.length, 0)
  const end = new Uint8Array(22)
  const ev = new DataView(end.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(8, entries.length, true)
  ev.setUint16(10, entries.length, true)
  ev.setUint32(12, size, true)
  ev.setUint32(16, offset, true)
  const out = new Uint8Array(offset + size + 22)
  let at = 0
  for (const p of [...parts, ...central, end]) {
    out.set(p, at)
    at += p.length
  }
  return out
}

export async function upload(cookie: string, bytes: Uint8Array, signature?: string) {
  const form = new FormData()
  form.append('file', new File([new Uint8Array(bytes)], 'plugin.imp', { type: 'application/zip' }))
  if (signature) form.append('signature', new File([signature], 'plugin.imp.sig', { type: 'application/json' }))
  const res = await app.request('/api/admin/plugins', { method: 'POST', headers: { cookie }, body: form })
  const text = await res.text()
  let data: any = text
  try {
    data = JSON.parse(text)
  } catch {}
  return { status: res.status, data, headers: res.headers }
}

export async function raw(method: string, path: string, opts: { cookie?: string; body?: string; headers?: Record<string, string> } = {}) {
  const res = await app.request(`/api${path}`, { method, headers: { ...(opts.cookie ? { cookie: opts.cookie } : {}), ...opts.headers }, body: opts.body })
  return { status: res.status, headers: res.headers, text: await res.text() }
}

export const SERVER_JS = `
export default {
  migrations: ['create table notes (id serial primary key, body text not null)'],
  routes(r) {
    r.get('/env', (c) => c.json({ keys: Object.keys(process.env), env: process.env }))
    r.get('/me', (c) => c.json(c.user))
    r.post('/notes', async (c) => {
      const b = await c.req.json()
      await c.db.query('insert into notes (body) values ($1)', [b.body])
      return c.json({ ok: true }, 201)
    })
    r.get('/notes', async (c) => c.json(await c.db.query('select body from notes order by id')))
    r.get('/steal', async (c) => {
      try {
        const rows = await c.db.query('select username from public.users')
        return c.json({ leaked: rows })
      } catch (e) {
        return c.json({ error: e.message }, 403)
      }
    })
    r.get('/settings', async (c) => c.json(await c.settings.all()))
    r.post('/say', async (c) => c.json(await c.panel.console.send(c.query('server'), 'say hi')))
    r.get('/servers', async (c) => c.json(await c.panel.servers.list()))
    r.get('/fetch', async (c) => {
      const res = await c.fetch(c.query('url'))
      return c.json({ status: res.status, body: await res.text() })
    })
    r.get('/direct', async (c) => {
      try {
        await fetch('http://127.0.0.1:9/')
        return c.json({ direct: true })
      } catch (e) {
        return c.json({ direct: false })
      }
    })
    r.get('/read', async (c) => {
      try {
        const fs = await import('node:fs')
        return c.json({ read: fs.readFileSync(c.query('path'), 'utf8').length })
      } catch (e) {
        return c.json({ read: false })
      }
    })
    r.get('/kv', async (c) => {
      await c.kv.set('a', { n: 1 })
      return c.json({ a: await c.kv.get('a'), ticked: await c.kv.get('ticked'), started: await c.kv.get('started'), user: await c.kv.get('user') })
    })
    r.get('/html', (c) => c.body('<script>alert(1)</script>', 200, { 'content-type': 'text/html', 'set-cookie': 'x=1' }))
    r.get('/crash', () => process.exit(3))
    r.get('/items/:item', (c) => c.json({ item: c.param('item'), q: c.query('q') }))
  },
  jobs: [{ id: 'tick', every: '1m', run: async (ctx) => { await ctx.kv.set('ticked', true) } }],
  events: {
    'server.started': async (e, ctx) => { await ctx.kv.set('started', e) },
    'user.created': async (e, ctx) => { await ctx.kv.set('user', e) },
  },
}
`
