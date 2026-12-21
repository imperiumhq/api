import { describe, expect, test } from 'bun:test'
import { liftExpiredBans } from '../src/jobs'
import { sql } from '../src/lib/db'
import { runJob } from '../src/plugins/supervisor'
import { emit, settled } from '../src/plugins/events'
import { runDueSchedules } from '../src/plugins/schedules'
import { network } from '../src/plugins/supervisor'
import { api, calls, reply, signIn, user, world } from './helpers'
import { manifest, outbound, pkg, raw, upload } from './plugin-kit'
import { clearImageCache } from '../src/plugins/images'
import { resetLimits } from '../src/lib/ratelimit'
import { validateManifest } from '../src/plugins/sdk/manifest'
import { createSocket } from 'node:dgram'
import { packet } from '../src/lib/rcon/source'
import { beRead, bePacket } from '../src/lib/rcon/battleye'

const SERVER = `
const attempt = async (fn) => {
  try { return { ok: true, value: await fn() } } catch (e) { return { ok: false, code: e.code, status: e.status, message: e.message } }
}
export default {
  routes(r) {
    r.post('/call', async (c) => {
      const b = await c.req.json()
      return c.json(await attempt(() => c.panel.call(b.method, b.params ?? {})))
    })
    r.post('/fetch', async (c) => {
      const b = await c.req.json()
      return c.json(await attempt(async () => {
        const res = await c.fetch(b.url, b.init ?? {})
        return { status: res.status, url: res.url, body: await res.text(), location: res.headers.get('location') }
      }))
    })
  },
  jobs: [{ id: 'work', every: '1m', run: async (ctx) => {
    const plan = (await ctx.kv.get('plan')) ?? []
    const results = []
    for (const step of plan) results.push(await attempt(() => ctx.panel.call(step.method, step.params ?? {})))
    await ctx.kv.set('results', results)
  } }],
}
`

const BASE = ['servers.read', 'routes', 'jobs', 'events', 'storage']

async function boss() {
  const u = await user({ username: 'boss', admin: true })
  return { ...u, cookie: await signIn(u.id) }
}

async function install(cookie: string, perms: string[], o: Record<string, unknown> = {}, server = SERVER) {
  const r = await upload(cookie, pkg(manifest({ permissions: perms, server: 'server.js', ...o }), { 'server.js': server }))
  expect(r.status).toBe(201)
  const e = await api('POST', '/admin/plugins/acme.notes/enable', { cookie })
  expect(e.status).toBe(200)
  return e.data
}

async function rustServer(ownerId: string, node: string, vars: [string, string, boolean][] = []) {
  const [tpl] = await sql`insert into templates (game, software, name, startup, images, install_image, install_entry, install_script) values ('rust', 'vanilla', 'Rust', './RustDedicated -batchmode', ${[{ label: 'rust', image: 'ghcr.io/imperiumhq/steam:latest' }]}, 'ghcr.io/imperiumhq/installers:debian', 'bash', ${'#!/bin/bash\nsteamcmd +app_update 258550'}) returning id::text`
  for (const [i, [env, value, editable]] of vars.entries()) await sql`insert into template_variables (template_id, env, name, default_value, user_editable, user_viewable, sort) values (${tpl.id}, ${env}, ${env}, ${value}, ${editable}, ${editable}, ${i})`
  const [alloc] = await sql`insert into allocations (node_id, ip, port) values (${node}, '127.0.0.1', 28015) returning id::text`
  const [srv] = await sql`insert into servers (owner_id, node_id, template_id, allocation_id, name, game, software, memory_mib, disk_mib, startup, image, short_id)
    values (${ownerId}, ${node}, ${tpl.id}, ${alloc.id}, 'Rust main', 'rust', 'vanilla', 8192, 51200, './RustDedicated -batchmode', 'ghcr.io/imperiumhq/steam:latest', 'rust0001') returning id::text, uuid::text, short_id`
  await sql`update allocations set server_id = ${srv.id} where id = ${alloc.id}`
  return { ...srv, template: tpl.id as string, allocation: alloc.id as string }
}

async function setup(perms: string[], o: Record<string, unknown> = { games: ['rust'] }, server = SERVER, vars: [string, string, boolean][] = []) {
  const w = await world()
  const a = await boss()
  const rust = await rustServer(w.owner.id, w.node, vars)
  await install(a.cookie, perms, o, server)
  return { w, a, rust }
}

const call = (cookie: string, method: string, params: Record<string, unknown>) => api('POST', '/plugins/acme.notes/call', { cookie, body: { method, params } })

async function job(plan: { method: string; params?: Record<string, unknown> }[]) {
  await sql`insert into plugin_kv (plugin_id, user_id, key, value) values ('acme.notes', null, 'plan', ${JSON.stringify(plan)}::text::jsonb)
    on conflict (plugin_id, coalesce(user_id, 0), key) do update set value = excluded.value`
  await runJob('acme.notes', 'work')
  const [r] = await sql`select value from plugin_kv where plugin_id = 'acme.notes' and user_id is null and key = 'results'`
  return r.value as { ok: boolean; value?: any; code?: string; message?: string }[]
}

const sentHeaders: Record<string, string>[] = []

function web(routes: Record<string, (url: URL) => Response>, privateHosts: string[] = ['10.0.0.9', 'internal.example.net']) {
  network.fetch = async (url, init) => {
    outbound.push({ url, method: String(init.method ?? 'GET') })
    sentHeaders.push((init.headers ?? {}) as Record<string, string>)
    const u = new URL(url)
    const hit = routes[`${u.hostname}${u.pathname}`]
    return hit ? hit(u) : new Response('missing', { status: 404 })
  }
  network.check = async (url) => {
    const u = new URL(url)
    if (privateHosts.includes(u.hostname) || u.hostname === '127.0.0.1') throw new Error('private')
    return { url: u, ips: ['192.0.2.1'] }
  }
}

const to = (location: string, status = 302) => () => new Response(null, { status, headers: { location } })

describe('downloads that follow redirects', () => {
  const release = 'github.com/acme/mod/releases/download/v1/mod.zip'
  const asset = 'https://release-assets.githubusercontent.com/github-production-release-asset/1/mod.zip?sig=abc'

  test('pull resolves redirects on the panel and hands the node the final address and digest', async () => {
    web({ [release]: to(asset), 'release-assets.githubusercontent.com/github-production-release-asset/1/mod.zip': () => new Response('zip') })
    const { a, rust } = await setup([...BASE, 'files.write', 'network'], { games: ['rust'], network: ['github.com'] })
    reply('POST /api/servers/.*/files/pull', { path: '/oxide/mod.zip', bytes: 3, verified: true })
    const sha = 'cd'.repeat(32)
    const r = await call(a.cookie, 'files.pull', { server: rust.short_id, url: `https://${release}`, dir: 'oxide', sha256: sha })
    expect(r.data).toMatchObject({ ok: true, value: { path: '/oxide/mod.zip', verified: true, url: asset, redirects: 1 } })
    expect(calls.find((x) => x.path.endsWith('/files/pull'))?.body).toEqual({ root: '/oxide', url: asset, sha256: sha })
    expect(outbound.map((o) => new URL(o.url).hostname)).toEqual(['github.com', 'release-assets.githubusercontent.com'])
  })

  test('every hop must be allowed, public and https, and there are at most five', async () => {
    web({
      'github.com/a': to('https://evil.example.org/x.zip'),
      'github.com/b': to('https://internal.example.net/x.zip'),
      'github.com/c': to('http://objects.githubusercontent.com/x.zip'),
      'cdn.example.net/d': to('https://objects.githubusercontent.com/x.zip'),
      'github.com/loop': to('https://github.com/loop'),
      'github.com/gone': () => new Response('no', { status: 404 }),
      'cdn.example.net/e': to('https://cdn.example.net/f', 307),
      'cdn.example.net/f': () => new Response('ok'),
    }, ['internal.example.net'])
    const { a, rust } = await setup([...BASE, 'files.write', 'network'], { games: ['rust'], network: ['github.com', 'cdn.example.net', 'internal.example.net'] })
    const pull = async (url: string) => (await call(a.cookie, 'files.pull', { server: rust.short_id, url })).data
    expect(await pull('https://github.com/a')).toMatchObject({ ok: false, code: 'plugin_permission', message: expect.stringContaining('evil.example.org') })
    expect(await pull('https://github.com/b')).toMatchObject({ ok: false, code: 'plugin_permission', message: expect.stringContaining('not a public address') })
    expect(await pull('https://github.com/c')).toMatchObject({ ok: false, code: 'invalid' })
    expect(await pull('https://cdn.example.net/d')).toMatchObject({ ok: false, code: 'plugin_permission', message: expect.stringContaining('objects.githubusercontent.com') })
    expect(await pull('https://github.com/loop')).toMatchObject({ ok: false, code: 'fetch_failed', message: expect.stringContaining('5 times') })
    expect(await pull('https://github.com/gone')).toMatchObject({ ok: false, code: 'fetch_failed', message: expect.stringContaining('404') })
    expect(await pull('https://10.0.0.9/x.zip')).toMatchObject({ ok: false, code: 'plugin_permission' })
    expect(outbound.filter((o) => o.url === 'https://github.com/loop')).toHaveLength(5)
    expect(calls.some((x) => x.path.endsWith('/files/pull'))).toBe(false)
    reply('POST /api/servers/.*/files/pull', { path: '/f', bytes: 2 })
    expect(await pull('https://cdn.example.net/e')).toMatchObject({ ok: true, value: { url: 'https://cdn.example.net/f', redirects: 1 } })
  })

  test('asset hosts are only allowed after their origin, and only when the origin is listed', async () => {
    web({ 'api.github.com/repos/a/b/zipball': to('https://codeload.github.com/a/b/legacy.zip/main'), 'codeload.github.com/a/b/legacy.zip/main': () => new Response('zip') })
    const { a, rust } = await setup([...BASE, 'files.write', 'network'], { games: ['rust'], network: ['cdn.example.net'] })
    expect((await call(a.cookie, 'files.pull', { server: rust.short_id, url: 'https://codeload.github.com/a/b/legacy.zip/main' })).data).toMatchObject({ ok: false, code: 'plugin_permission' })
    expect((await call(a.cookie, 'files.pull', { server: rust.short_id, url: 'https://api.github.com/repos/a/b/zipball' })).data).toMatchObject({ ok: false, code: 'plugin_permission' })
  })

  test('ctx.fetch follows GET redirects under the same rules and can opt out', async () => {
    web({
      'api.github.com/repos/a/b/zipball': to('https://codeload.github.com/a/b/legacy.zip/main'),
      'codeload.github.com/a/b/legacy.zip/main': () => new Response('zipdata'),
      'api.github.com/bad': to('https://evil.example.org/'),
    })
    const { a } = await setup([...BASE, 'network'], { games: ['rust'], network: ['api.github.com'] })
    const f = async (url: string, init?: Record<string, unknown>) => (await api('POST', '/plugins/acme.notes/fetch', { cookie: a.cookie, body: { url, init } })).data
    expect(await f('https://api.github.com/repos/a/b/zipball', { headers: { authorization: 'token secret' } })).toMatchObject({ ok: true, value: { status: 200, body: 'zipdata', url: 'https://codeload.github.com/a/b/legacy.zip/main' } })
    expect(sentHeaders.at(-2)?.authorization).toBe('token secret')
    expect(sentHeaders.at(-1)?.authorization).toBeUndefined()
    expect(await f('https://api.github.com/repos/a/b/zipball', { redirect: 'manual' })).toMatchObject({ ok: true, value: { status: 302, location: 'https://codeload.github.com/a/b/legacy.zip/main' } })
    expect(await f('https://api.github.com/bad')).toMatchObject({ ok: false, code: 'plugin_permission' })
  })
})

describe('plugin images from outside hosts', () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2, 3])
  const img = (body: Uint8Array | string, type: string) => () => new Response(body as BodyInit, { headers: { 'content-type': type } })

  async function imgSetup() {
    clearImageCache()
    resetLimits()
    web({
      'cdn.umod.org/a.png': img(png, 'image/png'),
      'cdn.umod.org/fake.png': img('<svg xmlns="http://www.w3.org/2000/svg"/>', 'image/png'),
      'cdn.umod.org/b.svg': img('<svg xmlns="http://www.w3.org/2000/svg"/>', 'image/svg+xml'),
      'cdn.umod.org/big.png': () => new Response(new Uint8Array(6 * 1024 * 1024), { headers: { 'content-type': 'image/png' } }),
      'cdn.umod.org/away': to('https://evil.example.org/a.png'),
      'cdn.umod.org/moved': to('https://img.umod.org/a.png'),
      'img.umod.org/a.png': img(png, 'image/png'),
    })
    return setup(['ui.server'], { games: ['rust'], images: ['cdn.umod.org', 'img.umod.org'] }, SERVER)
  }

  const sign = async (cookie: string, urls: unknown[]) => (await api('POST', '/plugins/acme.notes/rpc', { cookie, body: { method: 'images.sign', params: { urls } } })).data.result.urls as (string | null)[]

  test('signed addresses load without a session, only from listed hosts, as raster images', async () => {
    const { w } = await imgSetup()
    const [ok, fake, svg, big, away, moved, other, plain] = await sign(w.cookie, ['https://cdn.umod.org/a.png', 'https://cdn.umod.org/fake.png', 'https://cdn.umod.org/b.svg', 'https://cdn.umod.org/big.png', 'https://cdn.umod.org/away', 'https://cdn.umod.org/moved', 'https://evil.example.org/a.png', 'http://cdn.umod.org/a.png'])
    expect(other).toBeNull()
    expect(plain).toBeNull()
    const res = await raw('GET', ok!.slice(4))
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/png')
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'")
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect((await raw('GET', fake!.slice(4))).status).toBe(422)
    expect((await raw('GET', svg!.slice(4))).status).toBe(422)
    expect((await raw('GET', big!.slice(4))).status).toBe(502)
    expect((await raw('GET', away!.slice(4))).status).toBe(403)
    expect((await raw('GET', moved!.slice(4))).status).toBe(200)
    const before = outbound.length
    expect((await raw('GET', ok!.slice(4))).status).toBe(200)
    expect(outbound.length).toBe(before)
  })

  test('unsigned addresses need a session, tampered ones are refused, and the proxy is rate limited', async () => {
    const { w } = await imgSetup()
    const q = (u: string) => `/plugins/acme.notes/img?url=${encodeURIComponent(u)}`
    expect((await raw('GET', q('https://cdn.umod.org/a.png'))).status).toBe(401)
    expect((await raw('GET', q('https://cdn.umod.org/a.png'), { cookie: w.cookie })).status).toBe(200)
    expect((await raw('GET', q('https://evil.example.org/a.png'), { cookie: w.cookie })).status).toBe(403)
    const [signed] = await sign(w.cookie, ['https://cdn.umod.org/a.png'])
    expect((await raw('GET', signed!.slice(4).replace('a.png', 'b.svg'))).status).toBe(401)
    expect((await raw('GET', signed!.slice(4).replace(/exp=\d+/, 'exp=1'))).status).toBe(401)
    let last = 200
    for (let i = 0; i < 600 && last === 200; i++) last = (await raw('GET', q('https://cdn.umod.org/a.png'), { cookie: w.cookie })).status
    expect(last).toBe(429)
  })

  test('the manifest lists image hosts and the review shows them', () => {
    const v = (images: unknown) => validateManifest(manifest({ images }))
    expect(v(['cdn.umod.org', '*.steamstatic.com'])).toMatchObject({ ok: true, manifest: { images: ['cdn.umod.org', '*.steamstatic.com'] } })
    expect(v(['not a host']).ok).toBe(false)
    expect(v([]).ok).toBe(false)
    expect(v(Array.from({ length: 17 }, (_, i) => `h${i}.example.net`)).ok).toBe(false)
  })
})

describe('game query and rcon', () => {
  const RCON = (protocol: string) => ({ games: ['rust'], rcon: { protocol, portVar: ['RCON_PORT'], passwordVar: ['RCON_PASS', 'RCON_PASSWORD'] } })

  async function rconSetup(protocol: string, port: number, extra: string[] = []) {
    const s = await setup([...BASE, 'game.rcon', ...extra], RCON(protocol), SERVER, [['RCON_PORT', String(port), false], ['RCON_PASS', 'hunter2', false]])
    await sql`insert into allocations (node_id, ip, port, server_id) values (${s.w.node}, '127.0.0.1', ${port}, ${s.rust.id})`
    return s
  }

  const rconCall = async (cookie: string, server: string, command = 'status') => (await call(cookie, 'game.rcon', { server, command })).data

  test('query asks the node on one of the server ports, with an optional protocol', async () => {
    const { a, rust } = await setup(BASE)
    reply('POST /api/servers/.*/query', (c: { body: { protocol: string; port: number } }) => ({ online: true, players: 2, max: 50, list: [], asked: c.body }))
    expect((await call(a.cookie, 'game.query', { server: rust.short_id })).data).toMatchObject({ ok: true, value: { protocol: 'source', port: 28015, online: true, players: 2 } })
    expect((await call(a.cookie, 'game.query', { server: rust.short_id, protocol: 'tcp', port: 28015 })).data.value.asked).toEqual({ protocol: 'tcp', port: 28015 })
    expect((await call(a.cookie, 'game.query', { server: rust.short_id, port: 22 })).data).toMatchObject({ ok: false, status: 403 })
    expect((await call(a.cookie, 'game.query', { server: rust.short_id, protocol: 'http' })).data).toMatchObject({ ok: false, code: 'invalid' })
  })

  test('source rcon signs in with the server password the plugin never sees', async () => {
    const got: string[] = []
    const srv = Bun.listen<{ buf: Buffer }>({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        open(s) {
          s.data = { buf: Buffer.alloc(0) }
        },
        data(s, chunk) {
          s.data.buf = Buffer.concat([s.data.buf, Buffer.from(chunk)])
          while (s.data.buf.length >= 4) {
            const size = s.data.buf.readInt32LE(0)
            if (s.data.buf.length < 4 + size) return
            const id = s.data.buf.readInt32LE(4)
            const type = s.data.buf.readInt32LE(8)
            const body = s.data.buf.subarray(12, 4 + size - 2).toString()
            s.data.buf = s.data.buf.subarray(4 + size)
            if (type === 3) {
              s.write(packet(id, 0, ''))
              s.write(packet(body === 'hunter2' ? id : -1, 2, ''))
            } else if (type === 2) {
              got.push(body)
              s.write(packet(id, 0, 'hostname: Rust main\n'))
              s.write(packet(id, 0, 'players : 0'))
            } else s.write(packet(id, 0, ''))
          }
        },
      },
    })
    try {
      const { a, w, rust } = await rconSetup('source', srv.port)
      const r = await rconCall(a.cookie, rust.short_id)
      expect(r).toEqual({ ok: true, value: { output: 'hostname: Rust main\nplayers : 0', truncated: false, protocol: 'source' } })
      expect(JSON.stringify(r)).not.toContain('hunter2')
      expect(got).toEqual(['status'])
      const [act] = await sql`select event, subject, properties, actor_id::text from activity where event = 'server.rcon'`
      expect(act).toMatchObject({ subject: 'status', properties: { protocol: 'source', plugin: 'acme.notes' }, actor_id: a.id })
      expect(JSON.stringify(act)).not.toContain('hunter2')
      await sql`update server_variables set value = 'nope' where variable_id in (select id from template_variables where env = 'RCON_PASS')`
      await sql`insert into server_variables (server_id, variable_id, value) select ${rust.id}, id, 'wrong' from template_variables where env = 'RCON_PASS' on conflict do nothing`
      expect(await rconCall(a.cookie, rust.short_id)).toMatchObject({ ok: false, code: 'rcon_auth' })
      expect(await rconCall(a.cookie, rust.short_id, 'say a\nquit')).toMatchObject({ ok: false, code: 'invalid' })
      const sub = await user({ username: 'mod' })
      await sql`insert into server_members (server_id, user_id, permissions) values (${rust.id}, ${sub.id}, ${['console.read']})`
      expect(await rconCall(await signIn(sub.id), rust.short_id)).toMatchObject({ ok: false, status: 403 })
      expect(await rconCall(w.cookie, w.server.short_id)).toMatchObject({ ok: false, code: 'plugin_scope' })
    } finally {
      srv.stop(true)
    }
  })

  test('rcon only connects to the server own ports and needs the grant', async () => {
    const { a, rust } = await setup([...BASE, 'game.rcon'], RCON('source'), SERVER, [['RCON_PORT', '6379', false], ['RCON_PASS', 'hunter2', false]])
    expect(await rconCall(a.cookie, rust.short_id)).toMatchObject({ ok: false, code: 'rcon_port' })
    const rpc = await api('POST', '/plugins/acme.notes/rpc', { cookie: a.cookie, body: { method: 'game.rcon', params: { server: rust.short_id, command: 'status' } } })
    expect(rpc.data.error?.code ?? rpc.data.code).toBe('rcon_port')
    process.env.DEMO_MODE = '1'
    try {
      expect(await rconCall(a.cookie, rust.short_id)).toMatchObject({ ok: false, code: 'demo_read_only' })
    } finally {
      delete process.env.DEMO_MODE
    }
    await sql`delete from plugins`
    await install(a.cookie, BASE, { games: ['rust'] })
    expect(await rconCall(a.cookie, rust.short_id)).toMatchObject({ ok: false, code: 'plugin_permission' })
  })

  test('background jobs can use rcon as the plugin', async () => {
    const srv = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req, s) {
        return new URL(req.url).pathname === '/hunter2' && s.upgrade(req) ? undefined : new Response('no', { status: 401 })
      },
      websocket: {
        message(ws, msg) {
          const m = JSON.parse(String(msg))
          ws.send(JSON.stringify({ Identifier: -1, Message: 'chat noise', Type: 'Chat' }))
          ws.send(JSON.stringify({ Identifier: m.Identifier, Message: `ran ${m.Message}`, Type: 'Generic' }))
        },
      },
    })
    try {
      const { rust } = await rconSetup('webrcon', srv.port!)
      const [r] = await job([{ method: 'game.rcon', params: { server: rust.short_id, command: 'serverinfo' } }])
      expect(r).toMatchObject({ ok: true, value: { output: 'ran serverinfo', protocol: 'webrcon' } })
      const [act] = await sql`select actor_kind, properties from activity where event = 'server.rcon'`
      expect(act).toMatchObject({ actor_kind: 'plugin', properties: { plugin: 'acme.notes' } })
      await sql`update template_variables set default_value = 'bad' where env = 'RCON_PASS'`
      const [no] = await job([{ method: 'game.rcon', params: { server: rust.short_id, command: 'serverinfo' } }])
      expect(no).toMatchObject({ ok: false, code: 'rcon_auth' })
    } finally {
      srv.stop(true)
    }
  })

  test('telnet signs in at the password prompt and collects the reply', async () => {
    const srv = Bun.listen<{ authed: boolean }>({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        open(s) {
          s.data = { authed: false }
          s.write('*** Connected with 7DTD server.\r\nPlease enter password:\r\n')
        },
        data(s, chunk) {
          const line = Buffer.from(chunk).toString().trim()
          if (!s.data.authed) {
            if (line === 'hunter2') {
              s.data.authed = true
              s.write('Logon successful.\r\n')
            } else s.write('Password incorrect, please enter password:\r\n')
            return
          }
          if (line === 'exit') return void s.end()
          s.write(`Total of 0 in the game\r\n`)
        },
      },
    })
    try {
      const { a, rust } = await rconSetup('telnet', srv.port)
      expect(await rconCall(a.cookie, rust.short_id, 'lp')).toMatchObject({ ok: true, value: { output: 'Total of 0 in the game\r\n', protocol: 'telnet' } })
    } finally {
      srv.stop(true)
    }
  })

  test('battleye logs in over udp and joins multipart replies', async () => {
    const udp = createSocket('udp4')
    udp.on('message', (msg, from) => {
      const p = beRead(msg)
      if (!p) return
      const send = (b: Buffer) => udp.send(b, from.port, from.address)
      if (p.type === 0x00) return send(bePacket(0x00, Buffer.from([p.payload.toString() === 'hunter2' ? 1 : 0])))
      if (p.type === 0x01) {
        const seq = p.payload[0]!
        send(bePacket(0x02, Buffer.concat([Buffer.from([7]), Buffer.from('RCon admin #0 logged in')])))
        send(bePacket(0x01, Buffer.concat([Buffer.from([seq, 0, 2, 1]), Buffer.from(' 1 player')])))
        send(bePacket(0x01, Buffer.concat([Buffer.from([seq, 0, 2, 0]), Buffer.from('Players on server:')])))
      }
    })
    await new Promise<void>((r) => udp.bind(0, '127.0.0.1', () => r()))
    try {
      const { a, rust } = await rconSetup('battleye', udp.address().port)
      expect(await rconCall(a.cookie, rust.short_id, 'players')).toMatchObject({ ok: true, value: { output: 'Players on server: 1 player', protocol: 'battleye' } })
    } finally {
      udp.close()
    }
  })

  test('rcon profiles are validated and need the permission', () => {
    const v = (o: Record<string, unknown>) => validateManifest(manifest(o))
    expect(v({ permissions: ['game.rcon'], rcon: { protocol: 'webrcon', portVar: ['RCON_PORT'], passwordVar: ['RCON_PASS'] } })).toMatchObject({ ok: true, manifest: { rcon: [{ protocol: 'webrcon', portVar: ['RCON_PORT'], passwordVar: ['RCON_PASS'] }] } })
    expect(v({ permissions: ['game.rcon'] }).ok).toBe(false)
    expect(v({ rcon: { protocol: 'source', passwordVar: ['P'] } }).ok).toBe(false)
    expect(v({ permissions: ['game.rcon'], rcon: { protocol: 'ssh', passwordVar: ['P'] } }).ok).toBe(false)
    expect(v({ permissions: ['game.rcon'], rcon: { protocol: 'source', passwordVar: [] } }).ok).toBe(false)
    expect(v({ permissions: ['game.rcon'], rcon: [{ protocol: 'source', passwordVar: ['P'], games: ['gmod'] }, { protocol: 'webrcon', passwordVar: ['RCON_PASSWORD'], games: ['rust'] }] }).ok).toBe(true)
  })
})

describe('player providers', () => {
  const PROVIDER = SERVER.replace(
    'export default {',
    `export default {
  players: {
    async list(server, ctx) {
      if (await ctx.kv.get('fail')) throw new Error('rcon down')
      const inner = await ctx.panel.players.list(server)
      await ctx.kv.set('inner', inner.items.map((p) => p.name))
      await ctx.kv.set('who', ctx.user)
      return [{ name: 'Alice', id: 7, ping: 31, x: 10, y: 1, z: 20, identifiers: { steam: '76561198000000001', bad_key_toolong_aaaaaaaaaaaaaaaa: 'x' } }, { name: '' }, 'junk']
    },
    actions: ['kick', 'ban'],
    async action(server, input, ctx) {
      await ctx.kv.set('acted', { server, ...input })
      return { command: 'kick ' + input.player.identifiers.steam }
    },
  },`,
  )

  const perms = [...BASE, 'players.read', 'players.manage']

  test('the core players list and actions use the provider for servers in scope', async () => {
    const { w, rust } = await setup(perms, { games: ['rust'] }, PROVIDER)
    reply('POST /api/servers/.*/query', { online: true, list: [{ name: 'Bob' }] })
    const kv = async (k: string) => (await sql`select value from plugin_kv where plugin_id = 'acme.notes' and user_id is null and key = ${k}`)[0]?.value
    const list = await api('GET', `/servers/${rust.short_id}/players`, { cookie: w.cookie })
    expect(list.data.reachable).toBe(true)
    expect(list.data.items.map((p: { name: string }) => p.name)).toEqual(['Alice'])
    expect(list.data.items[0]).toMatchObject({ online: true, ping: 31, identifiers: { steam: '76561198000000001' } })
    expect(await kv('inner')).toEqual(['Bob'])
    expect(await kv('who')).toMatchObject({ username: 'owner' })
    const map = await api('GET', `/servers/${rust.short_id}/map`, { cookie: w.cookie })
    expect(map.status).toBe(200)
    expect(JSON.stringify(map.data)).toContain('Alice')
    const alice = list.data.items[0].id
    calls.length = 0
    const kick = await api('POST', `/servers/${rust.short_id}/players/${alice}/actions`, { cookie: w.cookie, body: { action: 'kick', reason: 'afk' } })
    expect(kick.status).toBe(201)
    expect(kick.data.command).toBe('kick 76561198000000001')
    expect(await kv('acted')).toMatchObject({ server: rust.short_id, action: 'kick', reason: 'afk', player: { name: 'Alice' } })
    expect(calls.some((c) => c.path.endsWith('/commands'))).toBe(false)
    const ban = await api('POST', `/servers/${rust.short_id}/players/${alice}/actions`, { cookie: w.cookie, body: { action: 'ban', reason: 'cheats' } })
    expect(ban.status).toBe(201)
    expect((await api('GET', `/servers/${rust.short_id}/bans`, { cookie: w.cookie })).data[0]).toMatchObject({ name: 'Alice', identifier: '7', reason: 'cheats' })
    const warn = await api('POST', `/servers/${rust.short_id}/players/${alice}/actions`, { cookie: w.cookie, body: { action: 'message', text: 'hi' } })
    expect(warn.status).toBe(201)
    expect(calls.some((c) => c.path.endsWith('/commands'))).toBe(true)
    const mc = await api('GET', `/servers/${w.server.short_id}/players`, { cookie: w.cookie })
    expect(mc.data.items.map((p: { name: string }) => p.name)).toEqual(['Bob'])
    const [bg] = await job([{ method: 'players.list', params: { server: rust.short_id } }])
    expect(bg.value.items.map((p: { name: string }) => p.name)).toEqual(['Alice'])
  })

  test('bans are lifted through the provider, by hand and when they run out', async () => {
    const { w, rust } = await setup(perms, { games: ['rust'] }, PROVIDER.replace("actions: ['kick', 'ban']", "actions: ['kick', 'ban', 'unban']"))
    const kv = async (k: string) => (await sql`select value from plugin_kv where plugin_id = 'acme.notes' and user_id is null and key = ${k}`)[0]?.value
    const add = async (until: string | null) => (await sql`insert into game_bans (server_id, identifier, name, reason, expires_at) values ((select id from servers where short_id = ${rust.short_id}), '7', 'Alice', 'cheats', ${until}) returning id::text`)[0].id as string
    calls.length = 0
    expect((await api('DELETE', `/servers/${rust.short_id}/bans/${await add(null)}`, { cookie: w.cookie })).status).toBe(204)
    expect(await kv('acted')).toMatchObject({ action: 'unban', player: { name: 'Alice', gameId: '7' } })
    await sql`delete from plugin_kv`
    await add('2026-01-01T00:00:00Z')
    expect(await liftExpiredBans()).toEqual({ lifted: 1, waiting: 0 })
    expect(await kv('acted')).toMatchObject({ action: 'unban', reason: 'The ban ran out.' })
    expect(calls.some((c) => c.path.endsWith('/commands'))).toBe(false)
  })

  test('a failing provider falls back to the game query', async () => {
    const { w, rust } = await setup(perms, { games: ['rust'] }, PROVIDER)
    reply('POST /api/servers/.*/query', { online: true, list: [{ name: 'Bob' }] })
    await sql`insert into plugin_kv (plugin_id, user_id, key, value) values ('acme.notes', null, 'fail', 'true'::jsonb)`
    expect((await api('GET', `/servers/${rust.short_id}/players`, { cookie: w.cookie })).data.items.map((p: { name: string }) => p.name)).toEqual(['Bob'])
  })

  test('providers without players.read are not used', async () => {
    const { w, rust } = await setup(BASE, { games: ['rust'] }, PROVIDER)
    reply('POST /api/servers/.*/query', { online: true, list: [{ name: 'Bob' }] })
    expect((await api('GET', `/servers/${rust.short_id}/players`, { cookie: w.cookie })).data.items.map((p: { name: string }) => p.name)).toEqual(['Bob'])
  })
})

describe('console commands from background code', () => {
  const EVENTS = SERVER.replace(
    'export default {',
    `export default {
  events: {
    'server.started': async (e, ctx) => {
      const r = await attempt(() => ctx.panel.console.send(e.server, 'say welcome back'))
      await ctx.kv.set('sent:' + e.server, r)
    },
  },`,
  )

  test('events send console commands as the plugin, and an unscoped plugin reaches every server', async () => {
    const { w, rust } = await setup([...BASE, 'console.write'], {}, EVENTS)
    emit('server.started', { server: rust.short_id, uuid: rust.uuid, name: 'Rust main' })
    await settled()
    const sent = async (s: string) => (await sql`select value from plugin_kv where plugin_id = 'acme.notes' and key = ${`sent:${s}`}`)[0]?.value
    expect(await sent(rust.short_id)).toMatchObject({ ok: true })
    expect(calls.find((c) => c.path === `/api/servers/${rust.uuid}/commands`)?.body).toEqual({ commands: ['say welcome back'] })
    const [act] = await sql`select actor_id, actor_kind, properties from activity where event = 'server.console.command'`
    expect(act).toMatchObject({ actor_id: null, actor_kind: 'plugin', properties: { plugin: 'acme.notes' } })
    const [mine] = await job([{ method: 'console.send', params: { server: w.server.short_id, command: 'op me' } }])
    expect(mine).toMatchObject({ ok: true })
  })

  test('without console.write or outside its scope background code cannot send', async () => {
    const { w, rust } = await setup(BASE, { games: ['rust'] }, EVENTS)
    emit('server.started', { server: rust.short_id, uuid: rust.uuid, name: 'Rust main' })
    await settled()
    expect((await sql`select value from plugin_kv where key = ${`sent:${rust.short_id}`}`)[0]?.value).toMatchObject({ ok: false, code: 'plugin_permission' })
    expect(calls.some((c) => c.path.endsWith('/commands'))).toBe(false)
    emit('server.started', { server: w.server.short_id, uuid: w.server.uuid, name: 'Survival SMP' })
    await settled()
    expect((await sql`select value from plugin_kv where key = ${`sent:${w.server.short_id}`}`)[0]).toBeUndefined()
  })
})

describe('plugin schedules', () => {
  const SCHED = SERVER.replace(
    'export default {',
    `export default {
  schedule: async (run, ctx) => { await ctx.kv.set('ran:' + run.key, run) },`,
  ).replace("jobs: [{ id: 'work'", `jobs: [{ id: 'mk', every: '1m', run: async (ctx) => {
    const t = await ctx.kv.get('target')
    await ctx.kv.set('made', await attempt(() => ctx.schedules.set(t, 'bg', { cron: '0 * * * *' })))
  } }, { id: 'work'`).replace("r.post('/call'", `r.post('/sched', async (c) => c.json(await attempt(async () => { const b = await c.req.json(); return c.schedules.set(b.server, b.key, b) })))
    r.get('/sched', async (c) => c.json(await attempt(() => c.schedules.list(c.query('server')))))
    r.post('/call'`)

  const make = (cookie: string, body: Record<string, unknown>) => api('POST', '/plugins/acme.notes/sched', { cookie, body }).then((r) => r.data)
  const due = () => sql`update plugin_schedules set next_run_at = now() - interval '1 second'`
  const kv = async (k: string) => (await sql`select value from plugin_kv where plugin_id = 'acme.notes' and user_id is null and key = ${k}`)[0]?.value

  test('a schedule made by a person runs while they keep the permission, and is skipped and recorded once they lose it', async () => {
    const { w, rust } = await setup(BASE, { games: ['rust'] }, SCHED)
    const sub = await user({ username: 'mod' })
    const subCookie = await signIn(sub.id)
    await sql`insert into server_members (server_id, user_id, permissions) values (${rust.id}, ${sub.id}, ${['console.read']})`
    expect(await make(subCookie, { server: rust.short_id, key: 'wipe', cron: '0 18 * * 4', timezone: 'Europe/London', permission: 'power.stop' })).toMatchObject({ ok: false, status: 403 })
    await sql`update server_members set permissions = ${['console.read', 'power.stop']} where user_id = ${sub.id}`
    const made = await make(subCookie, { server: rust.short_id, key: 'wipe', cron: '0 18 * * 4', timezone: 'Europe/London', permission: 'power.stop', payload: { type: 'map' } })
    expect(made).toMatchObject({ ok: true, value: { server: rust.short_id, key: 'wipe', timezone: 'Europe/London', permission: 'power.stop', createdBy: { username: 'mod' }, enabled: true, lastStatus: null, payload: { type: 'map' } } })
    await due()
    expect(await runDueSchedules()).toBe(1)
    expect(await kv('ran:wipe')).toMatchObject({ server: rust.short_id, key: 'wipe', payload: { type: 'map' }, createdBy: { username: 'mod' } })
    await sql`delete from plugin_kv where key = 'ran:wipe'`
    await sql`update server_members set permissions = ${['console.read']} where user_id = ${sub.id}`
    await due()
    expect(await runDueSchedules()).toBe(0)
    expect(await kv('ran:wipe')).toBeUndefined()
    const [row] = await sql`select last_status, last_error, next_run_at from plugin_schedules where key = 'wipe'`
    expect(row).toMatchObject({ last_status: 'skipped', last_error: 'mod no longer has power.stop on this server.' })
    expect(new Date(row.next_run_at).getTime()).toBeGreaterThan(Date.now())
    const [act] = await sql`select actor_kind, event, subject, properties from activity where event = 'plugin.schedule.skipped'`
    expect(act).toMatchObject({ actor_kind: 'plugin', subject: 'wipe', properties: { plugin: 'acme.notes', by: 'mod' } })
    await sql`delete from users where id = ${sub.id}`
    await due()
    await runDueSchedules()
    expect((await sql`select last_error from plugin_schedules where key = 'wipe'`)[0].last_error).toBe('The person who made this schedule no longer has an account.')
    const list = (await api('GET', `/plugins/acme.notes/sched?server=${rust.short_id}`, { cookie: w.cookie })).data
    expect(list.value).toEqual([expect.objectContaining({ key: 'wipe', lastStatus: 'skipped', createdBy: null })])
  })

  test('schedules made in the background have no person to check, and suspended makers are skipped', async () => {
    const { w, rust } = await setup(BASE, { games: ['rust'] }, SCHED)
    await sql`insert into plugin_kv (plugin_id, user_id, key, value) values ('acme.notes', null, 'target', ${JSON.stringify(rust.short_id)}::text::jsonb)`
    await runJob('acme.notes', 'mk')
    expect(await kv('made')).toMatchObject({ ok: true, value: { key: 'bg', createdBy: null } })
    await make(w.cookie, { server: rust.short_id, key: 'owned', cron: '*/5 * * * *' })
    await sql`update users set suspended_at = now() where id = ${w.owner.id}`
    await due()
    expect(await runDueSchedules()).toBe(1)
    expect(await kv('ran:bg')).toMatchObject({ key: 'bg', createdBy: null })
    expect((await sql`select last_error from plugin_schedules where key = 'owned'`)[0].last_error).toBe('owner is suspended.')
  })

  test('schedules are checked, capped and scoped', async () => {
    const { w, rust } = await setup(BASE, { games: ['rust'] }, SCHED)
    expect(await make(w.cookie, { server: rust.short_id, key: 'x', cron: '61 * * * *' })).toMatchObject({ ok: false, code: 'invalid' })
    expect(await make(w.cookie, { server: rust.short_id, key: 'x', cron: '0 * * * *', timezone: 'Mars/Olympus' })).toMatchObject({ ok: false, code: 'invalid' })
    expect(await make(w.cookie, { server: rust.short_id, key: 'x', cron: '0 * * * *', permission: 'root' })).toMatchObject({ ok: false, code: 'invalid' })
    expect(await make(w.cookie, { server: rust.short_id, key: 'Bad Key', cron: '0 * * * *' })).toMatchObject({ ok: false, code: 'invalid' })
    expect(await make(w.cookie, { server: w.server.short_id, key: 'x', cron: '0 * * * *' })).toMatchObject({ ok: false, code: 'plugin_scope' })
    for (let i = 0; i < 20; i++) expect((await make(w.cookie, { server: rust.short_id, key: `k${i}`, cron: '0 * * * *' })).ok).toBe(true)
    expect(await make(w.cookie, { server: rust.short_id, key: 'k20', cron: '0 * * * *' })).toMatchObject({ ok: false, code: 'invalid' })
    expect((await make(w.cookie, { server: rust.short_id, key: 'k3', cron: '5 * * * *' })).value.cron).toBe('5 * * * *')
  })
})

describe('startup install script', () => {
  test('servers.startup.get includes the template install script, read only', async () => {
    const { a, rust } = await setup([...BASE, 'servers.startup'])
    const r = (await call(a.cookie, 'servers.startup.get', { server: rust.short_id })).data
    expect(r.value.install).toEqual({ image: 'ghcr.io/imperiumhq/installers:debian', entrypoint: 'bash', script: '#!/bin/bash\nsteamcmd +app_update 258550', readOnly: true })
    expect(r.value.startup).toBe('./RustDedicated -batchmode')
    const [bg] = await job([{ method: 'servers.startup.get', params: { server: rust.short_id } }])
    expect(bg.value.install.script).toContain('steamcmd')
    await sql`delete from plugins`
    await install(a.cookie, BASE, { games: ['rust'] })
    expect((await call(a.cookie, 'servers.startup.get', { server: rust.short_id })).data).toMatchObject({ ok: false, code: 'plugin_permission' })
  })
})
