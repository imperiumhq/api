import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import type { ServerWebSocket } from 'bun'
import { hash } from '../src/lib/crypto'
import { sql } from '../src/lib/db'
import { openRelays, relayLimits, stillAllowed, type Ticket } from '../src/lib/relay'
import { relayTimers } from '../src/routes/relay'
import { serving } from '../src/serve'
import { api, app, reply, signIn, user, world } from './helpers'

type Seen = { path: string; query: Record<string, string>; auth: string | null; cookie: string | null; body?: string }
const seen: Seen[] = []
const got: string[] = []
let sockets: ServerWebSocket<unknown>[] = []
let sent = 0
const MB = 1024 * 1024

const node = Bun.serve({
  port: 0,
  async fetch(req, server) {
    const u = new URL(req.url)
    const s: Seen = { path: u.pathname, query: Object.fromEntries(u.searchParams), auth: req.headers.get('authorization'), cookie: req.headers.get('cookie') }
    seen.push(s)
    if (u.pathname.endsWith('/ws')) return server.upgrade(req, { data: undefined }) ? undefined : new Response('no', { status: 400 })
    const token = u.searchParams.get('token')
    if (token === 'evil') return new Response('<script>alert(1)</script>', { headers: { 'content-type': 'text/html', 'content-disposition': 'inline', 'set-cookie': 'x=1' } })
    if (token === 'moved') return Response.redirect('http://169.254.169.254/', 302)
    if (token === 'spent') return Response.json({ error: 'that token was already used' }, { status: 400 })
    if (token === 'huge') {
      let i = 0
      return new Response(new ReadableStream({ pull: (c) => (i++ >= 400 ? c.close() : ((sent += MB), c.enqueue(new Uint8Array(MB)))) }, { highWaterMark: 1 }))
    }
    if (u.pathname === '/upload/file') {
      s.body = await req.text()
      return Response.json({ saved: ['a.txt'] }, { status: 201 })
    }
    return new Response('level data', { headers: { 'content-type': 'application/octet-stream', 'content-length': '10', 'content-disposition': 'attachment; filename="world.zip"' } })
  },
  websocket: {
    open(ws) {
      sockets.push(ws)
      ws.send(JSON.stringify({ event: 'status', args: ['running'] }))
    },
    message(ws, m) {
      got.push(String(m))
      if (String(m) === 'flood') for (let i = 0; i < 64; i++) ws.send('x'.repeat(MB))
      else ws.send(`echo ${m}`)
    },
    close: (ws) => void (sockets = sockets.filter((s) => s !== ws)),
  },
})

const panel = Bun.serve({ port: 0, ...serving(app) })
const here = (url: string) => {
  const u = new URL(url)
  return `${u.protocol}//127.0.0.1:${panel.port}${u.pathname}${u.search}`
}

afterAll(() => {
  panel.stop(true)
  node.stop(true)
})

beforeEach(() => {
  seen.length = got.length = sent = 0
  relayLimits.perUser = 30
  relayTimers.check = 60_000
})

const until = async (ok: () => boolean) => {
  for (let i = 0; i < 200 && !ok(); i++) await Bun.sleep(20)
  return ok()
}

async function ready(token = 'imp1.t.s') {
  const w = await world()
  await sql`update nodes set api_url = ${`http://127.0.0.1:${node.port}`} where id = ${w.node}`
  reply('POST /api/servers/.*/tokens', { token, expires_at: 2000000000 })
  return w
}

async function open(cookie: string) {
  const r = await api('GET', '/servers/smp00001/ws-token', { cookie })
  expect(r.status).toBe(200)
  return dial(here(r.data.url))
}

function dial(url: string) {
  const ws = new WebSocket(url)
  const lines: string[] = []
  const s = { ws, lines, code: 0, closed: false, open: false }
  ws.onmessage = (e) => void lines.push(String(e.data))
  ws.onopen = () => void (s.open = true)
  ws.onclose = (e) => {
    s.closed = true
    s.code = e.code
  }
  ws.onerror = () => {}
  return s
}

describe('console relay', () => {
  test('carries both ways and gives the node its own token only', async () => {
    const w = await ready()
    const s = await open(w.cookie)
    expect(await until(() => s.lines.length === 1)).toBe(true)
    expect(JSON.parse(s.lines[0]!)).toEqual({ event: 'status', args: ['running'] })
    s.ws.send('hello')
    expect(await until(() => s.lines.includes('echo hello'))).toBe(true)
    expect(seen[0]).toEqual({ path: `/api/servers/${w.server.uuid}/ws`, query: { token: 'imp1.t.s' }, auth: null, cookie: null })
    s.ws.close()
    expect(await until(() => sockets.length === 0 && openRelays() === 0)).toBe(true)
  })

  test('commands and power go into the activity with the name behind them', async () => {
    const w = await ready()
    const boss = await user({ username: 'boss', admin: true })
    const as = await api('POST', `/admin/users/${w.owner.id}/sign-in-as`, { cookie: await signIn(boss.id) })
    const cookie = as.headers.getSetCookie().map((l) => l.split(';')[0]!).filter((l) => !l.endsWith('=')).join('; ')
    const s = await open(cookie)
    expect(await until(() => s.lines.length === 1)).toBe(true)
    s.ws.send(JSON.stringify({ event: 'send command', args: ['op steve'] }))
    s.ws.send('{"event":"set\\u0020state","args":["stop"]}')
    const rows = () => sql`select event, subject, properties from activity where event like 'server.%' order by id`
    for (let i = 0; i < 100 && (await rows()).length < 2; i++) await Bun.sleep(20)
    const found = (await rows()).map((r: { event: string; subject: string; properties: { by?: string } }) => [r.event, r.subject, r.properties.by]).sort()
    expect(found).toEqual([['server.console.command', 'op steve', 'boss'], ['server.power.stop', '', 'boss']])
    s.ws.close()
  })

  test('what the node will refuse is not written down', async () => {
    const w = await ready()
    const m = await user()
    await sql`insert into server_members (server_id, user_id, permissions) values (${w.server.id}, ${m.id}, '{console.read}')`
    const s = await open(await signIn(m.id))
    expect(await until(() => s.lines.length === 1)).toBe(true)
    s.ws.send(JSON.stringify({ event: 'send command', args: ['op steve'] }))
    expect(await until(() => s.lines.length === 2)).toBe(true)
    await Bun.sleep(50)
    expect(await sql`select 1 from activity where event like 'server.%'`).toHaveLength(0)
    s.ws.close()
  })

  test('a link works once, only as a console, and never without one', async () => {
    const w = await ready()
    const r = await api('GET', '/servers/smp00001/ws-token', { cookie: w.cookie })
    const as = await fetch(here(r.data.url).replace('ws:', 'http:').replace('/console', '/download'))
    expect(as.status).toBe(403)
    const first = dial(here(r.data.url))
    expect(await until(() => first.open)).toBe(true)
    for (const url of [here(r.data.url), here(r.data.url).replace(/token=.*/, 'token=made-up'), here(r.data.url).replace(/\?.*/, '')]) {
      const s = dial(url)
      expect(await until(() => s.closed)).toBe(true)
      expect(s.open).toBe(false)
    }
    expect(seen.filter((x) => x.path.endsWith('/ws'))).toHaveLength(1)
    first.ws.close()
  })

  test('closes when the person loses access, signs out or changes rights', async () => {
    relayTimers.check = 50
    const w = await ready()
    const u = await user({ username: 'mate' })
    await sql`insert into server_members (server_id, user_id, permissions) values (${w.server.id}, ${u.id}, ${sql.array(['console.read', 'console.send'], 'TEXT')})`
    const cookie = await signIn(u.id)
    const a = await open(cookie)
    expect(await until(() => a.open)).toBe(true)
    await Bun.sleep(150)
    expect(a.closed).toBe(false)
    await sql`update server_members set permissions = ${sql.array(['console.read'], 'TEXT')} where user_id = ${u.id}`
    expect(await until(() => a.closed)).toBe(true)
    expect(a.code).toBe(4003)
    const b = await open(cookie)
    expect(await until(() => b.open)).toBe(true)
    await sql`delete from sessions where id = ${hash(cookie.split('=')[1]!)}`
    expect(await until(() => b.closed)).toBe(true)
    expect(await until(() => sockets.length === 0)).toBe(true)
  })

  test('limits open consoles, message size and message rate', async () => {
    const w = await ready()
    relayLimits.perUser = 1
    const a = await open(w.cookie)
    expect(await until(() => a.open)).toBe(true)
    const b = await open(w.cookie)
    expect(await until(() => b.closed)).toBe(true)
    expect(b.open).toBe(false)
    a.ws.send('x'.repeat(70_000))
    expect(await until(() => a.closed)).toBe(true)
    expect(got).toEqual([])
    expect(await until(() => openRelays() === 0)).toBe(true)
    const c = await open(w.cookie)
    expect(await until(() => c.open)).toBe(true)
    for (let i = 0; i < 400; i++) c.ws.send('spam')
    expect(await until(() => c.closed)).toBe(true)
    expect(c.code).toBe(1008)
    expect(got.length).toBeLessThanOrEqual(200)
  })

  test('passes the end of the node connection on, and an unreachable node is refused', async () => {
    const w = await ready()
    const s = await open(w.cookie)
    expect(await until(() => s.open && sockets.length === 1)).toBe(true)
    sockets[0]!.close()
    expect(await until(() => s.closed)).toBe(true)
    expect(s.code).toBe(1012)
    await sql`update nodes set api_url = 'http://127.0.0.1:1' where id = ${w.node}`
    const t = await open(w.cookie)
    expect(await until(() => t.closed)).toBe(true)
    expect(t.open).toBe(false)
    expect(await until(() => openRelays() === 0)).toBe(true)
  })
})

describe('file relay', () => {
  const link = async (cookie: string) => here((await api('GET', '/servers/smp00001/files/download-url?file=world.zip', { cookie })).data.url)

  test('downloads once, always as an attachment', async () => {
    const w = await ready()
    const url = await link(w.cookie)
    const r = await fetch(url)
    expect(await r.text()).toBe('level data')
    expect(r.headers.get('content-disposition')).toBe('attachment; filename="world.zip"')
    expect(r.headers.get('content-length')).toBe('10')
    expect((await fetch(url)).status).toBe(403)
    expect(openRelays()).toBe(0)
  })

  test('a node cannot serve a page, a cookie or a redirect from the panel', async () => {
    const w = await ready('evil')
    const r = await fetch(await link(w.cookie))
    expect(r.headers.get('content-type')).toBe('application/octet-stream')
    expect(r.headers.get('content-disposition')).toBe('attachment')
    expect(r.headers.get('x-content-type-options')).toBe('nosniff')
    expect(r.headers.get('content-security-policy')).toContain('sandbox')
    expect(r.headers.get('set-cookie')).toBeNull()
    await r.text()
    reply('POST /api/servers/.*/tokens', { token: 'moved' })
    expect((await fetch(await link(w.cookie))).status).toBe(503)
    reply('POST /api/servers/.*/tokens', { token: 'spent' })
    const spent = await fetch(await link(w.cookie))
    expect(spent.status).toBe(502)
    expect(await spent.text()).toContain('already used')
  })

  test('a slow reader slows the node down and leaving stops it', async () => {
    const w = await ready('huge')
    const r = await fetch(await link(w.cookie))
    const reader = r.body!.getReader()
    await reader.read()
    await Bun.sleep(1000)
    expect(sent).toBeLessThan(200 * MB)
    await reader.cancel()
    expect(await until(() => openRelays() === 0)).toBe(true)
  })

  test('uploads stream to the folder that was asked for', async () => {
    const w = await ready()
    const { data } = await api('POST', '/servers/smp00001/files/upload-url', { cookie: w.cookie, body: { directory: 'plugins' } })
    const form = new FormData()
    form.append('files', new File(['hello'], 'a.txt'))
    const url = `${here(data.url)}&directory=/etc`
    const r = await fetch(url, { method: 'POST', body: form })
    expect(r.status).toBe(200)
    expect(seen.at(-1)).toMatchObject({ path: '/upload/file', query: { token: 'imp1.t.s', directory: '/plugins' } })
    expect(seen.at(-1)!.body).toContain('hello')
    expect((await fetch(url, { method: 'POST', body: form })).status).toBe(403)
    expect(openRelays()).toBe(0)
  })

  test('other routes keep their body limit', async () => {
    const big = new ReadableStream({
      pull(c) {
        c.enqueue(new Uint8Array(8 * MB))
      },
    })
    const r = await fetch(`http://127.0.0.1:${panel.port}/api/auth/login`, { method: 'POST', body: big, headers: { 'content-type': 'application/json' } }).then(
      (x) => x.status,
      () => 0,
    )
    expect(r).not.toBe(200)
    expect(process.memoryUsage().rss).toBeLessThan(900 * MB)
  }, 20_000)
})

test('a console opened with an API key closes once the key is gone', async () => {
  const w = await world()
  const [k] = await sql`insert into api_keys (user_id, name, prefix, secret_hash, scopes) values (${w.owner.id}, 'bot', 'imp_relay', 'x', '{console.read}') returning id::text`
  const a = { user: { id: w.owner.id, username: 'owner', admin: false, suspended: false }, via: 'api', keyId: k.id, scopes: ['console.read'] } as never
  const t = { kind: 'console', node: w.node, server: 'smp00001', uuid: w.server.uuid, token: '', auth: a, permissions: ['x'], expires: 0 } as Ticket
  expect(await stillAllowed(t, () => ['x'])).toBe(true)
  await sql`delete from api_keys`
  expect(await stillAllowed(t, () => ['x'])).toBe(false)
})
