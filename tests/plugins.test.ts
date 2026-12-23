import { describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { SQL } from 'bun'
import { runJobs } from '../src/jobs'
import { sql } from '../src/lib/db'
import { settled } from '../src/plugins/events'
import { pluginRoot } from '../src/plugins/store'
import { runDueJobs } from '../src/plugins/supervisor'
import { api, calls, reply, signIn, user, world } from './helpers'
import { fakeNetwork, manifest, outbound, pkg, raw, sandboxed, SERVER_JS, upload } from './plugin-kit'

const PASSWORD = 'correct horse'

async function boss() {
  const u = await user({ username: 'boss', admin: true, password: PASSWORD })
  return { ...u, cookie: await signIn(u.id) }
}

const ALL = ['servers.read', 'console.write', 'storage', 'routes', 'jobs', 'events', 'network', 'users.read', 'ui.server']

const serverPlugin = (perms = ALL, o: Record<string, unknown> = {}) =>
  pkg(
    manifest({
      permissions: perms,
      ...(perms.includes('network') ? { network: ['api.example.net'] } : {}),
      server: 'server.js',
      client: 'client.js',
      settings: [
        { key: 'color', type: 'color', label: 'Colour', default: '#2563ff' },
        { key: 'webhook', type: 'secret', label: 'Webhook' },
      ],
      ...o,
    }),
    { 'server.js': SERVER_JS, 'client.js': 'export default 1', 'icon.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>' },
  )

async function installed(cookie: string, perms = ALL, o: Record<string, unknown> = {}) {
  const r = await upload(cookie, serverPlugin(perms, o))
  expect(r.status).toBe(201)
  const e = await api('POST', '/admin/plugins/acme.notes/enable', { cookie })
  expect(e.status).toBe(200)
  return e.data
}

const audits = async (action: string) => (await sql`select target, before, after, actor_id::text from audit_log where action = ${action} order by id`) as { target: string; before: any; after: any; actor_id: string | null }[]

describe('install and lifecycle', () => {
  test('install returns the manifest and permissions for review, disabled until approved', async () => {
    const a = await boss()
    const r = await upload(a.cookie, serverPlugin())
    expect(r.status).toBe(201)
    expect(r.data.update).toBe(false)
    expect(r.data.review).toMatchObject({ permissions: ALL, network: ['api.example.net'], signature: 'unverified', unverified: true, verification: { status: 'unverified', label: 'Unverified, not reviewed by Imperium' } })
    expect(r.data.plugin).toMatchObject({ id: 'acme.notes', enabled: false, trusted: false, permissions: [], requested: ALL, signature: 'unverified' })
    expect(r.data.plugin.packageHash).toMatch(/^[0-9a-f]{64}$/)
    const [row] = await sql`select enabled, granted, installed_by::text from plugins`
    expect(row).toEqual({ enabled: false, granted: [], installed_by: a.id })
    expect((await audits('plugins.install'))[0]).toMatchObject({ target: 'acme.notes', actor_id: a.id })
    expect((await upload(a.cookie, serverPlugin())).status).toBe(409)
  })

  test('only full admins manage plugins', async () => {
    const a = await boss()
    const u = await user({ username: 'pleb' })
    const cookie = await signIn(u.id)
    expect((await upload(cookie, serverPlugin())).status).toBe(403)
    const [role] = await sql`insert into admin_roles (name, permissions) values ('staff', ${['admin.settings', 'admin.users']}) returning id::text`
    await sql`update users set admin_role_id = ${role.id} where id = ${u.id}`
    expect((await upload(cookie, serverPlugin())).status).toBe(403)
    expect((await upload(a.cookie, serverPlugin())).status).toBe(201)
    expect((await api('POST', '/admin/plugins/acme.notes/enable', { cookie })).status).toBe(403)
    expect((await api('DELETE', '/admin/plugins/acme.notes', { cookie })).status).toBe(403)
  })

  test('enable, disable, trust and uninstall, all audited', async () => {
    const a = await boss()
    const on = await installed(a.cookie)
    expect(on).toMatchObject({ enabled: true, permissions: ALL })
    expect(on.runtime.state).toBe('running')
    expect(on.runtime.isolation).toBe(sandboxed ? 'sandbox' : 'process')
    expect((await audits('plugins.grant'))[0].after.permissions).toEqual(ALL)
    const off = await api('POST', '/admin/plugins/acme.notes/disable', { cookie: a.cookie })
    expect(off.data).toMatchObject({ enabled: false })
    expect(off.data.runtime.state).toBe('stopped')
    const t = await api('PUT', '/admin/plugins/acme.notes/trust', { cookie: a.cookie, body: { trusted: true, password: PASSWORD } })
    expect(t.data.trusted).toBe(true)
    expect((await api('PUT', '/admin/plugins/acme.notes/trust', { cookie: a.cookie, body: { trusted: 'yes' } })).status).toBe(422)
    const [schema] = await sql`select 1 from pg_namespace where nspname = 'plugin_acme_notes'`
    expect(schema).toBeTruthy()
    const del = await api('DELETE', '/admin/plugins/acme.notes', { cookie: a.cookie })
    expect(del.status).toBe(200)
    expect((await sql`select count(*)::int as n from plugins`)[0].n).toBe(0)
    expect(await sql`select 1 from pg_namespace where nspname = 'plugin_acme_notes'`).toHaveLength(0)
    expect(await sql`select 1 from pg_roles where rolname = 'plugin_acme_notes'`).toHaveLength(0)
    expect(existsSync(join(pluginRoot(), 'acme.notes'))).toBe(false)
    for (const action of ['plugins.install', 'plugins.enable', 'plugins.grant', 'plugins.disable', 'plugins.trust', 'plugins.uninstall']) expect((await audits(action)).length).toBeGreaterThan(0)
  })

  test('approving must match exactly what the plugin asks for', async () => {
    const a = await boss()
    await upload(a.cookie, serverPlugin())
    const r = await api('POST', '/admin/plugins/acme.notes/enable', { cookie: a.cookie, body: { permissions: ['storage'] } })
    expect(r.status).toBe(422)
  })

  test('an update that adds permissions turns the plugin off until it is approved again', async () => {
    const a = await boss()
    await installed(a.cookie, ['storage', 'routes'])
    const same = await upload(a.cookie, serverPlugin(['storage', 'routes'], { version: '1.0.1' }))
    expect(same.status).toBe(200)
    expect(same.data.plugin.enabled).toBe(true)
    const more = await upload(a.cookie, serverPlugin(['storage', 'routes', 'console.write'], { version: '1.1.0' }))
    expect(more.data.addedPermissions).toEqual(['console.write'])
    expect(more.data.plugin).toMatchObject({ enabled: false, permissions: ['storage', 'routes'], version: '1.1.0' })
    expect(more.data.plugin.disabledReason).toContain('console.write')
    expect((await audits('plugins.update')).length).toBe(2)
    expect((await upload(a.cookie, serverPlugin(['storage', 'routes'], { version: '0.9.0' }))).status).toBe(409)
  })

  test('engine ranges are checked against the panel version', async () => {
    const a = await boss()
    const r = await upload(a.cookie, serverPlugin(ALL, { engine: '>=99.0.0' }))
    expect(r.status).toBe(422)
    expect(r.data.error.code).toBe('incompatible')
  })

  test('install from a URL refuses private addresses', async () => {
    const a = await boss()
    const r = await api('POST', '/admin/plugins', { cookie: a.cookie, body: { url: 'https://127.0.0.1/x.imp' } })
    expect(r.status).toBe(422)
    fakeNetwork((url) => (url.endsWith('.sig') ? new Response('', { status: 404 }) : new Response(new Uint8Array(serverPlugin()))))
    const ok = await api('POST', '/admin/plugins', { cookie: a.cookie, body: { url: 'https://cdn.example.net/notes.imp' } })
    expect(ok.status).toBe(201)
    expect((await audits('plugins.install'))[0].after.source).toBe('https://cdn.example.net/notes.imp')
  })
})

describe('settings', () => {
  test('secrets are sealed, never returned to clients, and reach only the server side', async () => {
    const a = await boss()
    await installed(a.cookie)
    const s = await api('PUT', '/admin/plugins/acme.notes/settings', { cookie: a.cookie, body: { color: '#FF0000', webhook: 'https://hooks.example.net/very-secret' } })
    expect(s.status).toBe(200)
    expect(s.data.settings).toEqual({ color: '#ff0000', webhook: { set: true } })
    const [row] = await sql`select settings, secrets_enc::text as enc from plugins`
    expect(row.settings).toEqual({ color: '#ff0000' })
    expect(row.enc).not.toContain('very-secret')
    const w = await world()
    const list = await api('GET', '/plugins', { cookie: w.cookie })
    expect(JSON.stringify(list.data)).not.toContain('very-secret')
    expect(list.data.items[0].settings).toEqual({ color: '#ff0000' })
    expect(JSON.stringify((await api('GET', '/plugins', { cookie: a.cookie })).data)).not.toContain('very-secret')
    const rpc = await api('POST', '/plugins/acme.notes/rpc', { cookie: w.cookie, body: { method: 'settings.get' } })
    expect(rpc.data.result).toEqual({ color: '#ff0000' })
    const server = await api('GET', '/plugins/acme.notes/settings', { cookie: w.cookie })
    expect(server.data).toEqual({ color: '#ff0000', webhook: 'https://hooks.example.net/very-secret' })
    const [entry] = await audits('plugins.settings')
    expect(JSON.stringify(entry)).not.toContain('very-secret')
    expect(entry.after.webhook).toEqual({ set: true })
    expect((await api('PUT', '/admin/plugins/acme.notes/settings', { cookie: a.cookie, body: { color: 'red' } })).status).toBe(422)
    expect((await api('PUT', '/admin/plugins/acme.notes/settings', { cookie: a.cookie, body: { nope: 1 } })).status).toBe(422)
    const keep = await api('PUT', '/admin/plugins/acme.notes/settings', { cookie: a.cookie, body: { webhook: { set: true } } })
    expect(keep.data.settings.webhook).toEqual({ set: true })
    const cleared = await api('PUT', '/admin/plugins/acme.notes/settings', { cookie: a.cookie, body: { webhook: null } })
    expect(cleared.data.settings.webhook).toEqual({ set: false })
  })
})

describe('the plugin process', () => {
  test('cannot read panel secrets from its environment', async () => {
    const a = await boss()
    await installed(a.cookie)
    const r = await api('GET', '/plugins/acme.notes/env', { cookie: a.cookie })
    expect(r.status).toBe(200)
    const dump = JSON.stringify(r.data)
    for (const k of ['APP_KEY', 'DATABASE_URL', 'RESEND_API_KEY', 'LICENSE_PUBLIC_KEY', 'PLUGINS_VERIFIED_ONLY']) expect(r.data.keys).not.toContain(k)
    expect(dump).not.toContain(process.env.APP_KEY!)
    expect(dump).not.toContain('postgres://')
    expect(r.data.env.IMPERIUM_PLUGIN_ID).toBe('acme.notes')
  })

  test('its database role only reaches its own schema', async () => {
    const a = await boss()
    await installed(a.cookie)
    expect((await api('POST', '/plugins/acme.notes/notes', { cookie: a.cookie, body: { body: 'first' } })).status).toBe(201)
    expect((await api('GET', '/plugins/acme.notes/notes', { cookie: a.cookie })).data).toEqual([{ body: 'first' }])
    const steal = await api('GET', '/plugins/acme.notes/steal', { cookie: a.cookie })
    expect(steal.status).toBe(403)
    expect(steal.data.error).toContain('permission denied')
    const [t] = await sql`select schemaname from pg_tables where tablename = 'notes'`
    expect(t.schemaname).toBe('plugin_acme_notes')
    const [r] = await sql`select rolsuper, rolcreaterole, rolcreatedb, rolinherit, rolbypassrls from pg_roles where rolname = 'plugin_acme_notes'`
    expect(r).toEqual({ rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolinherit: false, rolbypassrls: false })
    const [{ ok }] = await sql`select has_table_privilege('plugin_acme_notes', 'public.users', 'select') as ok`
    expect(ok).toBe(false)
  })

  test('cannot reach the network or host files directly when sandboxed', async () => {
    if (!sandboxed) return
    const a = await boss()
    await installed(a.cookie)
    expect((await api('GET', '/plugins/acme.notes/direct', { cookie: a.cookie })).data).toEqual({ direct: false })
    const read = await api('GET', `/plugins/acme.notes/read?path=${encodeURIComponent(join(import.meta.dir, '..', 'package.json'))}`, { cookie: a.cookie })
    expect(read.data).toEqual({ read: false })
  })

  test('host fetch is limited to the network allowlist', async () => {
    const a = await boss()
    await installed(a.cookie)
    fakeNetwork(() => new Response('pong'))
    const ok = await api('GET', `/plugins/acme.notes/fetch?url=${encodeURIComponent('https://api.example.net/ping')}`, { cookie: a.cookie })
    expect(ok.data).toEqual({ status: 200, body: 'pong' })
    const no = await api('GET', `/plugins/acme.notes/fetch?url=${encodeURIComponent('https://evil.example.org/steal')}`, { cookie: a.cookie })
    expect(no.status).toBe(502)
    expect(outbound.map((o) => o.url)).toEqual(['https://api.example.net/ping'])
  })

  test('a plugin without the network permission cannot fetch at all', async () => {
    const a = await boss()
    await installed(a.cookie, ['routes'])
    fakeNetwork()
    const r = await api('GET', `/plugins/acme.notes/fetch?url=${encodeURIComponent('https://api.example.net/ping')}`, { cookie: a.cookie })
    expect(r.status).toBe(502)
    expect(outbound).toHaveLength(0)
  })

  test('routes are forwarded with params, the signed-in user, and safe headers', async () => {
    const a = await boss()
    await installed(a.cookie)
    expect((await api('GET', '/plugins/acme.notes/items/42?q=hi', { cookie: a.cookie })).data).toEqual({ item: '42', q: 'hi' })
    expect((await api('GET', '/plugins/acme.notes/me', { cookie: a.cookie })).data).toEqual({ id: a.id, username: 'boss', admin: true })
    expect((await api('GET', '/plugins/acme.notes/me')).status).toBe(401)
    expect((await api('GET', '/plugins/acme.notes/missing', { cookie: a.cookie })).status).toBe(404)
    const html = await raw('GET', '/plugins/acme.notes/html', { cookie: a.cookie })
    expect(html.headers.get('content-security-policy')).toContain('sandbox')
    expect(html.headers.get('x-content-type-options')).toBe('nosniff')
    expect(html.headers.get('set-cookie')).toBeNull()
    await api('POST', '/admin/plugins/acme.notes/disable', { cookie: a.cookie })
    expect((await api('GET', '/plugins/acme.notes/me', { cookie: a.cookie })).status).toBe(404)
  })

  test('a plugin without the routes permission gets no routes', async () => {
    const a = await boss()
    const r = await upload(a.cookie, pkg(manifest({ permissions: ['storage'], server: 'server.js' }), { 'server.js': 'export default { start() {} }' }))
    expect(r.status).toBe(201)
    await api('POST', '/admin/plugins/acme.notes/enable', { cookie: a.cookie })
    expect((await api('GET', '/plugins/acme.notes/anything', { cookie: a.cookie })).status).toBe(404)
  })

  test('kv storage', async () => {
    const a = await boss()
    await installed(a.cookie)
    expect((await api('GET', '/plugins/acme.notes/kv', { cookie: a.cookie })).data.a).toEqual({ n: 1 })
    const [row] = await sql`select key, value, user_id from plugin_kv`
    expect(row).toEqual({ key: 'a', value: { n: 1 }, user_id: null })
  })

  test('keeps crashing and is turned off with a notice to admins', async () => {
    const a = await boss()
    await installed(a.cookie)
    for (let i = 0; i < 3; i++) {
      const r = await api('GET', '/plugins/acme.notes/crash', { cookie: a.cookie })
      expect(r.status).toBe(503)
      if (i < 2) {
        for (let t = 0; t < 100; t++) {
          if ((await api('GET', '/plugins/acme.notes/me', { cookie: a.cookie })).status === 200) break
          await Bun.sleep(50)
        }
      }
    }
    for (let t = 0; t < 100 && (await sql`select enabled from plugins`)[0].enabled; t++) await Bun.sleep(50)
    const [row] = await sql`select enabled, disabled_reason from plugins`
    expect(row.enabled).toBe(false)
    expect(row.disabled_reason).toContain('crashed 3 times')
    const [n] = await sql`select kind, title from notifications where user_id = ${a.id}`
    expect(n).toMatchObject({ kind: 'plugin', title: 'Notes was turned off' })
    expect((await audits('plugins.auto_disable'))[0]).toMatchObject({ target: 'acme.notes', actor_id: null })
  })
})

describe('permissions', () => {
  test('a plugin without console.write cannot send commands, from the client or the server', async () => {
    const w = await world()
    const a = await boss()
    await installed(a.cookie, ['servers.read', 'routes'])
    const rpc = await api('POST', '/plugins/acme.notes/rpc', { cookie: w.cookie, body: { method: 'console.send', params: { server: w.server.short_id, command: 'op me' } } })
    expect(rpc.status).toBe(403)
    expect(rpc.data.error.code).toBe('plugin_permission')
    const srv = await api('POST', `/plugins/acme.notes/say?server=${w.server.short_id}`, { cookie: w.cookie })
    expect(srv.status).toBe(502)
    expect(calls.filter((c) => c.path.endsWith('/commands'))).toHaveLength(0)
  })

  test('with console.write the call runs as the signed-in user', async () => {
    const w = await world()
    const a = await boss()
    await installed(a.cookie)
    const ok = await api('POST', '/plugins/acme.notes/rpc', { cookie: w.cookie, body: { method: 'console.send', params: { server: w.server.short_id, command: 'say hello' } } })
    expect(ok.status).toBe(200)
    expect(calls.find((c) => c.path.endsWith('/commands'))?.body).toEqual({ commands: ['say hello'] })
    const [act] = await sql`select actor_id::text from activity where event = 'server.console.command'`
    expect(act.actor_id).toBe(w.owner.id)
    const stranger = await user({ username: 'stranger' })
    const sc = await signIn(stranger.id)
    const denied = await api('POST', '/plugins/acme.notes/rpc', { cookie: sc, body: { method: 'console.send', params: { server: w.server.short_id, command: 'say pwned' } } })
    expect(denied.status).toBe(404)
    const viaRoute = await api('POST', `/plugins/acme.notes/say?server=${w.server.short_id}`, { cookie: sc })
    expect(viaRoute.status).toBe(502)
    expect(calls.filter((c) => c.path.endsWith('/commands'))).toHaveLength(1)
    const list = await api('GET', '/plugins/acme.notes/servers', { cookie: sc })
    expect(list.data).toEqual([])
  })

  test('client rpc cannot exceed the user, even for admin-only methods', async () => {
    const w = await world()
    const a = await boss()
    await installed(a.cookie)
    const users = await api('POST', '/plugins/acme.notes/rpc', { cookie: w.cookie, body: { method: 'users.list' } })
    expect(users.status).toBe(403)
    const asAdmin = await api('POST', '/plugins/acme.notes/rpc', { cookie: a.cookie, body: { method: 'users.list' } })
    expect(asAdmin.status).toBe(200)
    const nodes = await api('POST', '/plugins/acme.notes/rpc', { cookie: a.cookie, body: { method: 'nodes.list' } })
    expect(nodes.data.error.code).toBe('plugin_permission')
    expect((await api('POST', '/plugins/acme.notes/rpc', { cookie: w.cookie, body: { method: 'db.query', params: { text: 'select 1' } } })).status).toBe(422)
  })

  test('client storage is per user', async () => {
    const w = await world()
    const a = await boss()
    await installed(a.cookie)
    await api('POST', '/plugins/acme.notes/rpc', { cookie: w.cookie, body: { method: 'storage.set', params: { key: 'k', value: 'mine' } } })
    expect((await api('POST', '/plugins/acme.notes/rpc', { cookie: w.cookie, body: { method: 'storage.get', params: { key: 'k' } } })).data.result).toBe('mine')
    expect((await api('POST', '/plugins/acme.notes/rpc', { cookie: a.cookie, body: { method: 'storage.get', params: { key: 'k' } } })).data.result).toBeNull()
  })

  test('a full store can still overwrite its keys', async () => {
    const w = await world()
    const a = await boss()
    await installed(a.cookie)
    const set = (key: string) => api('POST', '/plugins/acme.notes/rpc', { cookie: w.cookie, body: { method: 'storage.set', params: { key, value: 1 } } })
    await sql`insert into plugin_kv (plugin_id, user_id, key, value) select 'acme.notes', ${w.owner.id}, 'k' || g, '1'::jsonb from generate_series(1, 10000) g`
    expect((await set('k5')).status).toBe(200)
    expect((await set('new')).status).toBe(422)
  })
})

describe('jobs and events', () => {
  test('due jobs run inside the plugin', async () => {
    const a = await boss()
    await installed(a.cookie)
    const [job] = await sql`select job, every_ms::int from plugin_jobs`
    expect(job).toEqual({ job: 'tick', every_ms: 60_000 })
    expect(await runDueJobs()).toBe(0)
    await sql`update plugin_jobs set next_run_at = now() - interval '1 second'`
    const out = await runJobs()
    expect([out.pluginJobs, (await sql`select last_error from plugin_jobs`)[0].last_error]).toEqual([1, null])
    expect((await api('GET', '/plugins/acme.notes/kv', { cookie: a.cookie })).data.ticked).toBe(true)
    const [after] = await sql`select last_run_at is not null as ran, next_run_at > now() as later, last_error from plugin_jobs`
    expect(after).toEqual({ ran: true, later: true, last_error: null })
  })

  test('server.started and user.created reach subscribed plugins', async () => {
    const w = await world()
    const a = await boss()
    await installed(a.cookie)
    reply('POST /api/servers/.*/power', { state: 'starting' })
    expect((await api('POST', `/servers/${w.server.short_id}/power`, { cookie: w.cookie, body: { signal: 'start' } })).status).toBe(200)
    expect((await api('POST', '/admin/users', { cookie: a.cookie, body: { username: 'newbie', email: 'newbie@example.com', password: 'longpassword1' } })).status).toBe(201)
    await settled()
    const kv = (await api('GET', '/plugins/acme.notes/kv', { cookie: a.cookie })).data
    expect(kv.started).toMatchObject({ server: w.server.short_id, uuid: w.server.uuid, name: 'Survival SMP' })
    expect(kv.user).toMatchObject({ username: 'newbie' })
  })

  test('events need the matching read permission', async () => {
    const a = await boss()
    await installed(a.cookie, ['storage', 'routes', 'events', 'servers.read'])
    await api('POST', '/admin/users', { cookie: a.cookie, body: { username: 'newbie', email: 'newbie@example.com', password: 'longpassword1' } })
    await settled()
    expect((await api('GET', '/plugins/acme.notes/kv', { cookie: a.cookie })).data.user).toBeNull()
  })
})

describe('assets and the plugin list', () => {
  test('serves package files with integrity, immutable caching, nosniff and a strict CSP', async () => {
    const a = await boss()
    await installed(a.cookie)
    const w = await world()
    const list = await api('GET', '/plugins', { cookie: w.cookie })
    const p = list.data.items[0]
    expect(p).toMatchObject({ id: 'acme.notes', kind: 'plugin', trusted: false })
    expect(p.client.url).toMatch(/^\/api\/plugins\/acme\.notes\/asset\/client\.js\?v=[0-9a-f]{16}$/)
    expect(p.client.integrity).toMatch(/^sha384-/)
    expect(p.manifest).toBeUndefined()
    const res = await raw('GET', p.client.url.replace(/^\/api/, ''))
    expect(res.status).toBe(200)
    expect(res.text).toBe('export default 1')
    expect(res.headers.get('content-type')).toContain('text/javascript')
    expect(res.headers.get('cache-control')).toContain('immutable')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'")
    const digest = `sha384-${new Bun.CryptoHasher('sha384').update('export default 1').digest('base64')}`
    expect(p.client.integrity).toBe(digest)
    expect((await raw('GET', '/plugins/acme.notes/asset/server.js')).status).toBe(404)
    expect((await raw('GET', '/plugins/acme.notes/asset/..%2Fimperium.json')).status).toBe(404)
    expect((await raw('GET', '/plugins/acme.notes/asset/nope.js')).status).toBe(404)
    const again = await raw('GET', '/plugins/acme.notes/asset/client.js', { headers: { 'if-none-match': `"${digest}"` } })
    expect(again.status).toBe(304)
  })

  test('themes are sanitised, listed and can be the default', async () => {
    const a = await boss()
    const theme = pkg(
      { id: 'acme.midnight', kind: 'theme', name: 'Midnight', version: '1.0.0', engine: '>=0.5.0-beta.2', tweaks: { sidebar: 'floating' }, tokens: { dark: { accent: '#5b8cff' } }, fonts: [{ family: 'Acme Sans', file: 'fonts/a.woff2' }], css: 'theme.css', logo: 'logo.svg' },
      { 'theme.css': "body { background: url('logo.svg') }", 'fonts/a.woff2': new Uint8Array([1, 2, 3]), 'logo.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>' },
    )
    expect((await upload(a.cookie, theme)).status).toBe(201)
    expect((await api('PUT', '/admin/plugins/acme.midnight/default', { cookie: a.cookie, body: { default: true } })).status).toBe(422)
    await api('POST', '/admin/plugins/acme.midnight/enable', { cookie: a.cookie })
    expect((await api('PUT', '/admin/plugins/acme.midnight/trust', { cookie: a.cookie, body: { trusted: true } })).status).toBe(422)
    expect((await api('PUT', '/admin/plugins/acme.midnight/default', { cookie: a.cookie, body: { default: true } })).status).toBe(200)
    const w = await world()
    const list = await api('GET', '/plugins', { cookie: w.cookie })
    expect(list.data.theme).toMatchObject({ id: 'acme.midnight', theme: { tweaks: { sidebar: 'floating' }, tokens: { dark: { accent: '#5b8cff' } } } })
    const css = await raw('GET', list.data.theme.theme.css.url.replace(/^\/api/, ''))
    expect(css.text.startsWith('@layer imperium-theme {')).toBe(true)
    expect(css.headers.get('content-type')).toContain('text/css')
    const svg = await raw('GET', list.data.theme.theme.logo.url.replace(/^\/api/, ''))
    expect(svg.headers.get('content-security-policy')).toContain('sandbox')
    expect((await audits('plugins.default_theme'))[0].after).toEqual({ theme: 'acme.midnight' })
    const evil = pkg({ id: 'acme.evil', kind: 'theme', name: 'Evil', version: '1.0.0', engine: '>=0.5.0-beta.2', css: 'theme.css' }, { 'theme.css': "@import url('https://evil.example/x.css');" })
    const r = await upload(a.cookie, evil)
    expect(r.status).toBe(422)
    expect(r.data.error.code).toBe('invalid_css')
  })

  test('regular users only see enabled plugins', async () => {
    const a = await boss()
    await upload(a.cookie, serverPlugin())
    const w = await world()
    expect((await api('GET', '/plugins', { cookie: w.cookie })).data).toEqual({ items: [], theme: null })
    expect((await api('GET', '/plugins', { cookie: a.cookie })).data.items).toHaveLength(1)
    expect((await api('GET', '/plugins')).status).toBe(401)
    expect((await raw('GET', '/plugins/acme.notes/asset/client.js')).status).toBe(404)
    expect((await raw('GET', '/plugins/acme.notes/asset/client.js', { headers: { cookie: w.cookie } })).status).toBe(404)
    const own = await raw('GET', '/plugins/acme.notes/asset/client.js', { headers: { cookie: a.cookie } })
    expect(own.status).toBe(200)
    expect(own.headers.get('cache-control')).toBe('private, no-store')
  })
})

test('the plugin role cannot log in to read panel tables', async () => {
  const a = await boss()
  await installed(a.cookie)
  const [r] = await sql`select rolname from pg_roles where rolname = 'plugin_acme_notes'`
  expect(r).toBeTruthy()
  await sql.unsafe(`alter role "plugin_acme_notes" password 'probe-password'`)
  const u = new URL(process.env.DATABASE_URL!)
  u.username = 'plugin_acme_notes'
  u.password = 'probe-password'
  const conn = new SQL(u.toString(), { max: 1 })
  try {
    await expect(conn`select * from public.sessions`).rejects.toThrow(/permission denied/)
    await expect(conn`select * from public.panel_settings`).rejects.toThrow(/permission denied/)
    await expect(conn.unsafe('create table public.x (id int)')).rejects.toThrow(/permission denied/)
  } finally {
    await conn.close()
  }
})
