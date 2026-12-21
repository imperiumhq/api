import { describe, expect, test } from 'bun:test'
import { sql } from '../src/lib/db'
import { runJob } from '../src/plugins/supervisor'
import { network } from '../src/plugins/supervisor'
import { api, calls, reply, signIn, user, world } from './helpers'
import { manifest, outbound, pkg, raw, upload } from './plugin-kit'
import { clearImageCache } from '../src/plugins/images'
import { resetLimits } from '../src/lib/ratelimit'
import { validateManifest } from '../src/plugins/sdk/manifest'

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
    return u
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
  const img = (body: Uint8Array | string, type: string) => () => new Response(body, { headers: { 'content-type': type } })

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
