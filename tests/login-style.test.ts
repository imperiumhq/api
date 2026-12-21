import { beforeEach, describe, expect, test } from 'bun:test'
import { forgetPublicServers } from '../src/routes/admin/branding'
import { sql } from '../src/lib/db'
import { resetLimits } from '../src/lib/ratelimit'
import { api, app, reply, signIn, user, world } from './helpers'

beforeEach(() => {
  resetLimits()
  forgetPublicServers()
})

async function boss() {
  const u = await user({ username: 'boss', admin: true })
  return { ...u, cookie: await signIn(u.id) }
}

function png(width: number, height: number, extra = 0) {
  const b = new Uint8Array(33 + extra)
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
  new DataView(b.buffer).setUint32(16, width)
  new DataView(b.buffer).setUint32(20, height)
  return b
}

function jpeg(width: number, height: number) {
  return new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8, height >> 8, height & 255, width >> 8, width & 255, 3, 0, 0, 0, 0, 0xff, 0xd9])
}

function webp(width: number, height: number) {
  const b = new Uint8Array(30)
  b.set([...'RIFF'].map((c) => c.charCodeAt(0)), 0)
  b.set([...'WEBPVP8X'].map((c) => c.charCodeAt(0)), 8)
  const w = width - 1
  const h = height - 1
  b.set([w & 255, (w >> 8) & 255, (w >> 16) & 255, h & 255, (h >> 8) & 255, (h >> 16) & 255], 24)
  return b
}

async function upload(cookie: string, bytes: Uint8Array, type: string) {
  const res = await app.request('/api/admin/branding/background', { method: 'PUT', headers: { cookie, 'content-type': type }, body: new Blob([bytes as Uint8Array<ArrayBuffer>]) })
  const text = await res.text()
  let data: any = text
  try {
    data = JSON.parse(text)
  } catch {}
  return { status: res.status, data }
}

describe('sign-in style', () => {
  test('defaults to the centered card and is saved with its options', async () => {
    const a = await boss()
    expect((await api('GET', '/branding')).data.login).toEqual({ style: 'centered', tagline: '', background: null, showServers: false })
    const r = await api('PUT', '/admin/branding/login', { cookie: a.cookie, body: { style: 'split', tagline: '  Servers for the crew  ' } })
    expect(r.status).toBe(200)
    expect(r.data.login).toEqual({ style: 'split', tagline: 'Servers for the crew', background: null, showServers: false })
    expect((await api('GET', '/branding')).data.login.style).toBe('split')
    const [log] = await sql`select action, target from audit_log where action = 'settings.login'`
    expect(log.target).toBe('style, tagline')
  })

  test('checks the fields', async () => {
    const a = await boss()
    const style = await api('PUT', '/admin/branding/login', { cookie: a.cookie, body: { style: 'sparkly' } })
    expect(style.status).toBe(422)
    expect(style.data.error.field).toBe('style')
    const long = await api('PUT', '/admin/branding/login', { cookie: a.cookie, body: { tagline: 'x'.repeat(141) } })
    expect(long.data.error.field).toBe('tagline')
    expect((await api('PUT', '/admin/branding/login', { cookie: a.cookie, body: { showServers: 'yes' } })).data.error.field).toBe('showServers')
    expect((await api('PUT', '/admin/branding/login', { cookie: a.cookie, body: { colour: 'red' } })).status).toBe(422)
    expect((await api('PUT', '/admin/branding/login', { cookie: a.cookie, body: {} })).status).toBe(422)
  })

  test('cannot be changed through the general settings route', async () => {
    const a = await boss()
    const r = await api('PUT', '/admin/settings', { cookie: a.cookie, body: { login: { style: 'console' } } })
    expect(r.status).toBe(422)
    expect((await api('GET', '/branding')).data.login.style).toBe('centered')
  })

  test('needs admin.settings', async () => {
    const a = await boss()
    const role = await api('POST', '/admin/roles', { cookie: a.cookie, body: { name: 'Design', permissions: ['admin.settings'] } })
    const u = await user({ username: 'designer' })
    await api('PUT', `/admin/users/${u.id}/role`, { cookie: a.cookie, body: { role: role.data.id } })
    const designer = await signIn(u.id)
    expect((await api('PUT', '/admin/branding/login', { cookie: designer, body: { style: 'minimal' } })).status).toBe(200)
    expect((await upload(designer, png(800, 600), 'image/png')).status).toBe(200)
    const plain = await signIn((await user({ username: 'nobody' })).id)
    expect((await api('PUT', '/admin/branding/login', { cookie: plain, body: { style: 'console' } })).status).toBe(403)
    expect((await upload(plain, png(800, 600), 'image/png')).status).toBe(403)
    expect((await api('DELETE', '/admin/branding/background', { cookie: plain })).status).toBe(403)
    expect((await api('PUT', '/admin/branding/login', { body: { style: 'console' } })).status).toBe(401)
  })
})

describe('sign-in background', () => {
  test('takes PNG, JPEG and WebP and serves the current one with safe headers', async () => {
    const a = await boss()
    for (const [bytes, type, ext] of [[png(1600, 900), 'image/png', 'png'], [jpeg(1920, 1080), 'image/jpeg', 'jpg'], [webp(1200, 800), 'image/webp', 'webp']] as const) {
      const r = await upload(a.cookie, bytes, type)
      expect(r.status, type).toBe(200)
      expect(r.data.login.background).toMatch(new RegExp(`^/api/branding/background/[a-f0-9]{16}\\.${ext}$`))
      const url = (await api('GET', '/branding')).data.login.background
      expect(url).toBe(r.data.login.background)
      const res = await app.request(url)
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toBe(type)
      expect(res.headers.get('x-content-type-options')).toBe('nosniff')
      expect(res.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox")
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes)
    }
    expect((await sql`select count(*)::int as n from branding_assets`)[0].n).toBe(1)
  })

  test('refuses other files, fakes, huge and tiny images', async () => {
    const a = await boss()
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
    expect((await upload(a.cookie, svg, 'image/svg+xml')).data.error.field).toBe('file')
    expect((await upload(a.cookie, svg, 'image/png')).data.error.message).toBe('That file is not a PNG, JPEG or WebP image.')
    expect((await upload(a.cookie, png(800, 600), 'image/jpeg')).status).toBe(422)
    expect((await upload(a.cookie, png(9000, 600), 'image/png')).status).toBe(422)
    expect((await upload(a.cookie, png(20, 20), 'image/png')).status).toBe(422)
    expect((await upload(a.cookie, new Uint8Array(), 'image/png')).status).toBe(422)
    const big = await upload(a.cookie, png(800, 600, 4 * 1024 * 1024), 'image/png')
    expect([413, 422]).toContain(big.status)
    expect(big.data.error.code).toBe('too_large')
    expect((await sql`select count(*)::int as n from branding_assets`)[0].n).toBe(0)
  })

  test('old and unknown files are not served, and removing it clears the link', async () => {
    const a = await boss()
    const first = (await upload(a.cookie, png(800, 600), 'image/png')).data.login.background
    const second = (await upload(a.cookie, png(1024, 768), 'image/png')).data.login.background
    expect(first).not.toBe(second)
    expect((await app.request(first)).status).toBe(404)
    expect((await app.request(second.replace('.png', '.jpg'))).status).toBe(404)
    expect((await app.request('/api/branding/background/..%2F..%2Fetc%2Fpasswd')).status).toBe(404)
    const del = await api('DELETE', '/admin/branding/background', { cookie: a.cookie })
    expect(del.data.login.background).toBeNull()
    expect((await app.request(second)).status).toBe(404)
    expect((await sql`select count(*)::int as n from audit_log where action = 'settings.login-background'`)[0].n).toBe(3)
  })
})

describe('public servers on the sign-in page', () => {
  test('are off by default and list only servers an admin marked public', async () => {
    const w = await world()
    const a = await boss()
    expect((await api('GET', '/branding/servers')).status).toBe(404)
    await api('PUT', '/admin/branding/login', { cookie: a.cookie, body: { style: 'showcase', showServers: true } })
    expect((await api('GET', '/branding/servers')).data).toEqual({ items: [] })
    const patch = await api('PATCH', `/admin/servers/${w.server.short_id}`, { cookie: a.cookie, body: { public: true } })
    expect(patch.status).toBe(200)
    expect(patch.data.public).toBe(true)
    reply('GET /api/servers', [{ uuid: w.server.uuid, state: 'running' }])
    await sql`insert into usage_samples (server_id, at, cpu_pct, players) values (${w.server.id}, now(), 12, 7)`
    const r = await api('GET', '/branding/servers')
    expect(r.status).toBe(200)
    expect(r.headers.get('cache-control')).toBe('public, max-age=30')
    expect(r.data.items).toEqual([{ name: 'Survival SMP', game: 'minecraft', status: 'online', players: 7 }])
    expect(Object.keys(r.data.items[0]).sort()).toEqual(['game', 'name', 'players', 'status'])
    await api('PUT', '/admin/branding/login', { cookie: a.cookie, body: { showServers: false } })
    expect((await api('GET', '/branding/servers')).status).toBe(404)
  })

  test('are cached, so visitors cannot hammer the nodes', async () => {
    const w = await world()
    const a = await boss()
    await api('PUT', '/admin/branding/login', { cookie: a.cookie, body: { showServers: true } })
    await api('PATCH', `/admin/servers/${w.server.short_id}`, { cookie: a.cookie, body: { public: true } })
    let hits = 0
    reply('GET /api/servers', () => {
      hits++
      return [{ uuid: w.server.uuid, state: 'offline' }]
    })
    for (let i = 0; i < 5; i++) expect((await api('GET', '/branding/servers')).data.items[0]).toEqual({ name: 'Survival SMP', game: 'minecraft', status: 'offline', players: null })
    expect(hits).toBe(1)
  })

  test('are rate limited per visitor', async () => {
    const a = await boss()
    await api('PUT', '/admin/branding/login', { cookie: a.cookie, body: { showServers: true } })
    let last = 0
    for (let i = 0; i < 31; i++) last = (await api('GET', '/branding/servers')).status
    expect(last).toBe(429)
  })

  test('suspended servers show as offline and only admins can mark servers', async () => {
    const w = await world()
    const a = await boss()
    await api('PUT', '/admin/branding/login', { cookie: a.cookie, body: { showServers: true } })
    expect((await api('PATCH', `/admin/servers/${w.server.short_id}`, { cookie: w.cookie, body: { public: true } })).status).toBe(403)
    expect((await api('PATCH', `/admin/servers/${w.server.short_id}`, { cookie: a.cookie, body: { public: 'yes' } })).status).toBe(422)
    await api('PATCH', `/admin/servers/${w.server.short_id}`, { cookie: a.cookie, body: { public: true } })
    await sql`update servers set status = 'suspended' where id = ${w.server.id}`
    reply('GET /api/servers/.*', { state: 'running' })
    expect((await api('GET', '/branding/servers')).data.items[0].status).toBe('offline')
  })
})
