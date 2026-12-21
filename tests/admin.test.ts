import { expect, test } from 'bun:test'
import { routes } from '../contract/routes'
import { turnstile } from '../src/lib/captcha'
import { sql } from '../src/lib/db'
import { mailer, setting } from '../src/lib/settings'
import { api, signIn, user, world } from './helpers'

async function boss() {
  const u = await user({ username: 'boss', admin: true })
  return { ...u, cookie: await signIn(u.id) }
}

const fill = (path: string) => path.replace(/:[a-z]+/g, '1')

test('every admin route refuses people who are not admins', async () => {
  const plain = await user({ username: 'pleb' })
  const cookie = await signIn(plain.id)
  for (const r of routes.filter((r) => r.perm === 'admin' || r.perm?.startsWith('admin.'))) {
    const res = await api(r.method, fill(r.path), { cookie, body: r.method === 'GET' || r.method === 'DELETE' ? undefined : {} })
    expect(res.status, `${r.method} ${r.path}`).toBe(403)
    const anon = await api(r.method, fill(r.path))
    expect(anon.status, `${r.method} ${r.path} signed out`).toBe(401)
  }
})

test('overview counts users, servers by status and node capacity', async () => {
  const w = await world()
  const a = await boss()
  await sql`update nodes set last_seen_at = now(), daemon_version = '0.4.2' where id = ${w.node}`
  await sql`insert into audit_log (actor_id, action, target) values (${a.id}, 'nodes.update', 'Falkenstein 1')`
  const r = await api('GET', '/admin/overview', { cookie: a.cookie })
  expect(r.status).toBe(200)
  expect(r.data.users.total).toBe(2)
  expect(r.data.servers.total).toBe(1)
  expect(r.data.servers.byStatus.active).toBe(1)
  expect(r.data.nodes.online).toBe(1)
  expect(r.data.nodes.list[0]).toMatchObject({ name: 'Falkenstein 1', version: '0.4.2', online: true, memory: { usedMiB: 8192, totalMiB: 65536 }, disk: { usedMiB: 51200 } })
  expect(r.data.audit[0]).toMatchObject({ action: 'nodes.update', actor: { username: 'boss' } })
})

test('nodes count as offline after two quiet minutes', async () => {
  const w = await world()
  const a = await boss()
  await sql`update nodes set last_seen_at = now() - interval '3 minutes' where id = ${w.node}`
  const r = await api('GET', '/admin/overview', { cookie: a.cookie })
  expect(r.data.nodes.online).toBe(0)
})

test('settings hide secrets, keep them sealed and validate input', async () => {
  const a = await boss()
  const start = await api('GET', '/admin/settings', { cookie: a.cookie })
  expect(start.data.registration).toBe('invite')
  expect(start.data.mail.key).toEqual({ set: false })
  const put = await api('PUT', '/admin/settings', {
    cookie: a.cookie,
    body: { general: { name: 'Survival Hosting', url: 'https://panel.example.com/' }, mail: { provider: 'resend', from: 'Panel <panel@example.com>', key: 're_secret_123' }, registration: 'open', oauth: { discord: { enabled: true, clientId: '123', secret: 'disc-secret' } } },
  })
  expect(put.status).toBe(200)
  expect(put.data.general).toEqual({ name: 'Survival Hosting', url: 'https://panel.example.com' })
  expect(put.data.mail.key).toEqual({ set: true })
  expect(put.data.oauth.discord).toEqual({ enabled: true, clientId: '123', secret: { set: true } })
  const [oauth] = await sql`select value from panel_settings where key = 'oauth'`
  expect(typeof oauth.value.discord.secret_enc).toBe('string')
  expect(oauth.value.discord.secret).toBeUndefined()
  expect(JSON.stringify(put.data)).not.toContain('re_secret_123')
  const [raw] = await sql`select value from panel_settings where key = 'mail'`
  expect(JSON.stringify(raw.value)).not.toContain('re_secret_123')
  expect((await setting('mail')).key).toBe('re_secret_123')
  expect(put.data.addresses.oauth.github).toEndWith('/api/auth/oauth/github/callback')
  const keep = await api('PUT', '/admin/settings', { cookie: a.cookie, body: { mail: { from: 'Other <o@example.com>', key: { set: true } } } })
  expect(keep.data.mail.key).toEqual({ set: true })
  expect((await setting('mail')).key).toBe('re_secret_123')
  const clear = await api('PUT', '/admin/settings', { cookie: a.cookie, body: { mail: { key: null } } })
  expect(clear.data.mail.key).toEqual({ set: false })
  const [log] = await sql`select before, after from audit_log where action = 'settings.update' order by id limit 1`
  expect(JSON.stringify(log)).not.toContain('re_secret_123')
  expect(JSON.stringify(log)).not.toContain('disc-secret')
  expect((await api('PUT', '/admin/settings', { cookie: a.cookie, body: { registration: 'maybe' } })).status).toBe(422)
  expect((await api('PUT', '/admin/settings', { cookie: a.cookie, body: { nope: 1 } })).data.error.field).toBe('nope')
  expect((await api('PUT', '/admin/settings', { cookie: a.cookie, body: { general: { url: 'ftp://x' } } })).data.error.field).toBe('general.url')
  expect((await api('PUT', '/admin/settings', { cookie: a.cookie, body: { mail: { provider: 'pigeon' } } })).status).toBe(422)
  turnstile.fetch = async () => Response.json({ success: false, 'error-codes': ['invalid-input-response'] })
  expect((await api('PUT', '/admin/settings', { cookie: a.cookie, body: { creation: 'anyone', captcha: { enabled: true, siteKey: 'site', secret: 'cap' }, domains: { zone: 'example.com', cloudflareToken: 'cf' }, integrations: { steamWebKey: 'steam' } } })).data).toMatchObject({
    creation: 'anyone',
    captcha: { enabled: true, siteKey: 'site', secret: { set: true } },
    domains: { zone: 'example.com', cloudflareToken: { set: true } },
    integrations: { steamWebKey: { set: true }, curseforgeKey: { set: false } },
  })
})

test('test mail goes through Resend with the sealed key', async () => {
  const a = await boss()
  const sent: { url: string; init?: RequestInit }[] = []
  const real = mailer.fetch
  mailer.fetch = async (url, init) => {
    sent.push({ url: String(url), init })
    return new Response(JSON.stringify({ id: 'mail_1' }), { status: 200 })
  }
  try {
    expect((await api('POST', '/admin/settings/mail/test', { cookie: a.cookie, body: {} })).status).toBe(422)
    await api('PUT', '/admin/settings', { cookie: a.cookie, body: { mail: { provider: 'resend', from: 'Panel <panel@example.com>', key: 're_live' } } })
    const r = await api('POST', '/admin/settings/mail/test', { cookie: a.cookie, body: { to: 'me@example.com' } })
    expect(r.status).toBe(200)
    expect(r.data).toEqual({ sent: true, id: 'mail_1' })
    expect(sent[0].url).toBe('https://api.resend.com/emails')
    expect((sent[0].init?.headers as Record<string, string>).authorization).toBe('Bearer re_live')
    expect(JSON.parse(String(sent[0].init?.body))).toMatchObject({ to: ['me@example.com'], from: 'Panel <panel@example.com>' })
    mailer.fetch = async () => new Response(JSON.stringify({ message: 'Invalid API key' }), { status: 401 })
    const bad = await api('POST', '/admin/settings/mail/test', { cookie: a.cookie, body: {} })
    expect(bad.status).toBe(502)
    expect(bad.data.error.message).toContain('Invalid API key')
    expect(bad.data.error.message).not.toContain('re_live')
  } finally {
    mailer.fetch = real
  }
})

test('users list searches and pages', async () => {
  const a = await boss()
  for (const n of ['alpha', 'bravo', 'charlie', 'delta']) await user({ username: n })
  const all = await api('GET', '/admin/users?limit=2', { cookie: a.cookie })
  expect(all.data.items).toHaveLength(2)
  expect(all.data.next).not.toBeNull()
  const more = await api('GET', `/admin/users?limit=2&cursor=${all.data.next}`, { cookie: a.cookie })
  expect(more.data.items).toHaveLength(2)
  const last = await api('GET', `/admin/users?limit=2&cursor=${more.data.next}`, { cookie: a.cookie })
  expect(last.data.items).toHaveLength(1)
  expect(last.data.next).toBeNull()
  const q = await api('GET', '/admin/users?q=rav', { cookie: a.cookie })
  expect(q.data.items.map((u: { username: string }) => u.username)).toEqual(['bravo'])
  expect((await api('GET', '/admin/users?q=100%25', { cookie: a.cookie })).data.items).toEqual([])
})

test('admins create users with a password or an invite', async () => {
  const a = await boss()
  const pw = await api('POST', '/admin/users', { cookie: a.cookie, body: { username: 'newbie', email: 'New@Example.com', password: 'correct horse' } })
  expect(pw.status).toBe(201)
  expect(pw.data.user).toMatchObject({ username: 'newbie', email: 'new@example.com', status: 'active', admin: false })
  expect(pw.data.invite).toBeNull()
  const inv = await api('POST', '/admin/users', { cookie: a.cookie, body: { username: 'guest', email: 'guest@example.com' } })
  expect(inv.data.user.status).toBe('invited')
  expect(inv.data.invite.sent).toBe(false)
  expect(inv.data.invite.url).toContain('/#/invite?account=')
  const [t] = await sql`select purpose from email_tokens e join users u on u.id = e.user_id where u.username = 'guest'`
  expect(t.purpose).toBe('invite')
  expect((await api('POST', '/admin/users', { cookie: a.cookie, body: { username: 'newbie', email: 'x@example.com' } })).status).toBe(409)
  expect((await api('POST', '/admin/users', { cookie: a.cookie, body: { username: 'other', email: 'new@example.com' } })).status).toBe(409)
  expect((await api('POST', '/admin/users', { cookie: a.cookie, body: { username: 'bad name!', email: 'b@example.com' } })).data.error.field).toBe('username')
  expect((await api('POST', '/admin/users', { cookie: a.cookie, body: { username: 'short', email: 's@example.com', password: 'abc' } })).data.error.field).toBe('password')
  const [log] = await sql`select after from audit_log where action = 'users.create' and target = 'newbie'`
  expect(JSON.stringify(log.after)).not.toContain('correct horse')
})

test('suspending kills sessions and admins cannot lock themselves out', async () => {
  const a = await boss()
  const u = await user({ username: 'victim' })
  const theirs = await signIn(u.id)
  expect((await api('GET', '/admin/users', { cookie: theirs })).status).toBe(403)
  const r = await api('PATCH', `/admin/users/${u.id}`, { cookie: a.cookie, body: { suspended: true, reason: 'Chargeback' } })
  expect(r.status).toBe(200)
  expect(r.data).toMatchObject({ status: 'suspended', suspendedReason: 'Chargeback' })
  const [s] = await sql`select count(*)::int as n from sessions where user_id = ${u.id}`
  expect(s.n).toBe(0)
  const [log] = await sql`select before, after from audit_log where action = 'users.suspend'`
  expect(log.before.suspended).toBe(false)
  expect(log.after.suspended).toBe(true)
  const back = await api('PATCH', `/admin/users/${u.id}`, { cookie: a.cookie, body: { suspended: false } })
  expect(back.data.status).toBe('active')
  expect((await api('PATCH', `/admin/users/${a.id}`, { cookie: a.cookie, body: { admin: false } })).status).toBe(403)
  expect((await api('PATCH', `/admin/users/${a.id}`, { cookie: a.cookie, body: { suspended: true } })).status).toBe(403)
  const renamed = await api('PATCH', `/admin/users/${u.id}`, { cookie: a.cookie, body: { name: 'Vic', email: 'vic@example.com', admin: true } })
  expect(renamed.data).toMatchObject({ name: 'Vic', email: 'vic@example.com', admin: true, emailVerified: false })
  expect((await api('PATCH', `/admin/users/${u.id}`, { cookie: a.cookie, body: { email: 'boss@example.com' } })).status).toBe(409)
  expect((await api('PATCH', '/admin/users/999', { cookie: a.cookie, body: { name: 'x' } })).status).toBe(404)
})

test('deleting a user who owns servers needs someone to take them', async () => {
  const w = await world()
  const a = await boss()
  const heir = await user({ username: 'heir' })
  await sql`insert into server_members (server_id, user_id, permissions) values (${w.server.id}, ${heir.id}, '{console.read}')`
  const refused = await api('DELETE', `/admin/users/${w.owner.id}`, { cookie: a.cookie })
  expect(refused.status).toBe(409)
  expect(refused.data.error.message).toContain('owns 1 server')
  expect((await api('DELETE', `/admin/users/${a.id}`, { cookie: a.cookie })).status).toBe(403)
  const ok = await api('DELETE', `/admin/users/${w.owner.id}`, { cookie: a.cookie, body: { transferTo: heir.id } })
  expect(ok.status).toBe(204)
  const [s] = await sql`select owner_id::text from servers where id = ${w.server.id}`
  expect(s.owner_id).toBe(heir.id)
  const [m] = await sql`select count(*)::int as n from server_members where server_id = ${w.server.id}`
  expect(m.n).toBe(0)
  const plain = await user({ username: 'nobody' })
  expect((await api('DELETE', `/admin/users/${plain.id}`, { cookie: a.cookie })).status).toBe(204)
})

test('audit log pages and filters', async () => {
  const a = await boss()
  const other = await user({ username: 'other', admin: true })
  for (let i = 0; i < 3; i++) await sql`insert into audit_log (actor_id, action, target) values (${a.id}, 'nodes.update', ${`node${i}`})`
  await sql`insert into audit_log (actor_id, action, target) values (${other.id}, 'users.suspend', 'someone')`
  const page = await api('GET', '/admin/audit?limit=2', { cookie: a.cookie })
  expect(page.data.items).toHaveLength(2)
  expect(page.data.items[0].action).toBe('users.suspend')
  const next = await api('GET', `/admin/audit?limit=2&cursor=${page.data.next}`, { cookie: a.cookie })
  expect(next.data.items).toHaveLength(2)
  expect((await api('GET', '/admin/audit?action=nodes', { cookie: a.cookie })).data.items).toHaveLength(3)
  expect((await api('GET', `/admin/audit?actor=${other.id}`, { cookie: a.cookie })).data.items).toHaveLength(1)
  expect((await api('GET', '/admin/audit?target=node1', { cookie: a.cookie })).data.items).toHaveLength(1)
  expect((await api('GET', '/admin/audit?cursor=abc', { cookie: a.cookie })).status).toBe(422)
})
