import { expect, test } from 'bun:test'
import { seal } from '../src/lib/crypto'
import { sql } from '../src/lib/db'
import { api, calls, signIn, user, world } from './helpers'

async function boss() {
  const u = await user({ username: 'boss', admin: true })
  return { ...u, cookie: await signIn(u.id) }
}

test('a node with servers cannot be deleted, an empty one can', async () => {
  const w = await world()
  const a = await boss()
  const busy = await api('DELETE', `/admin/nodes/${w.node}`, { cookie: a.cookie })
  expect(busy.status).toBe(409)
  const [n] = await sql`insert into nodes (name, fqdn, memory_mib, disk_mib) values ('Spare', 'spare.example.com', 1024, 1024) returning id::text`
  await sql`insert into allocations (node_id, ip, port) values (${n.id}, '10.0.0.9', 30000)`
  expect((await api('DELETE', `/admin/nodes/${n.id}`, { cookie: a.cookie })).status).toBe(204)
  expect((await sql`select count(*)::int as n from nodes where id = ${n.id}`)[0].n).toBe(0)
  expect((await sql`select action from audit_log where action = 'nodes.delete'`)).toHaveLength(1)
  expect((await api('DELETE', `/admin/nodes/${n.id}`, { cookie: a.cookie })).status).toBe(404)
  expect((await api('DELETE', `/admin/nodes/${w.node}`, { cookie: w.cookie })).status).toBe(403)
})

test('allocation alias and note can be changed', async () => {
  const w = await world()
  const a = await boss()
  const r = await api('PATCH', `/admin/nodes/${w.node}/allocations/${w.allocation}`, { cookie: a.cookie, body: { alias: 'play.example.com', note: 'main' } })
  expect(r.data).toEqual({ id: w.allocation, ip: '10.0.0.1', alias: 'play.example.com', port: 25565, note: 'main', dedicated: false })
  const cleared = await api('PATCH', `/admin/nodes/${w.node}/allocations/${w.allocation}`, { cookie: a.cookie, body: { alias: null } })
  expect(cleared.data).toMatchObject({ alias: null, note: 'main' })
  expect((await api('PATCH', `/admin/nodes/${w.node}/allocations/${w.allocation}`, { cookie: a.cookie, body: { alias: 'bad host!' } })).status).toBe(422)
  expect((await api('PATCH', `/admin/nodes/${w.node}/allocations/999`, { cookie: a.cookie, body: { note: 'x' } })).status).toBe(404)
  expect((await api('PATCH', `/admin/nodes/${w.node}/allocations/${w.allocation}`, { cookie: a.cookie, body: {} })).status).toBe(422)
})

test('admins see server databases without passwords', async () => {
  const w = await world()
  const a = await boss()
  const [h] = await sql`insert into database_hosts (name, host, port, username, password_enc) values ('db1', 'db.example.com', 3306, 'root', ${await seal('pw')}) returning id::text`
  await sql`insert into server_databases (server_id, host_id, name, username, password_enc) values (${w.server.id}, ${h.id}, 's1_main', 'u1_abc', ${await seal('secret')})`
  const r = await api('GET', '/admin/servers/smp00001/databases', { cookie: a.cookie })
  expect(r.data).toEqual([expect.objectContaining({ name: 's1_main', username: 'u1_abc', host: 'db.example.com', port: 3306, hostId: h.id, hostName: 'db1', remote: '%', password: null, state: 'unknown' })])
  expect(JSON.stringify(r.data)).not.toContain('secret')
  expect((await api('GET', '/admin/servers/nope/databases', { cookie: a.cookie })).status).toBe(404)
})

test('admins can move a server to another template, image and startup', async () => {
  const w = await world()
  const a = await boss()
  const [old] = await sql`insert into template_variables (template_id, env, name, default_value) values (${w.template}, 'MAX_PLAYERS', 'Max', '20'), (${w.template}, 'OLD_ONLY', 'Old', 'x') returning id::text`
  await sql`insert into server_variables (server_id, variable_id, value) select ${w.server.id}, id, '50' from template_variables where template_id = ${w.template}`
  const [t] = await sql`insert into templates (game, software, name, startup, images) values ('minecraft', 'purpur', 'Purpur', 'java -jar purpur.jar', ${[{ label: 'j21', image: 'ghcr.io/x/java:21' }]}) returning id::text`
  await sql`insert into template_variables (template_id, env, name, default_value) values (${t.id}, 'MAX_PLAYERS', 'Max', '10'), (${t.id}, 'NEW_ONLY', 'New', 'fresh')`
  const r = await api('PATCH', '/admin/servers/smp00001', { cookie: a.cookie, body: { templateId: t.id } })
  expect(r.status).toBe(200)
  expect(r.data).toMatchObject({ template: { id: t.id, name: 'Purpur' }, software: 'purpur', image: 'ghcr.io/x/java:21', startup: 'java -jar purpur.jar', synced: true })
  const spec = calls.find((c) => c.method === 'PUT' && c.path === `/api/servers/${w.server.uuid}`)!.body as any
  expect(spec.env).toEqual({ MAX_PLAYERS: '50', NEW_ONLY: 'fresh' })
  expect(old).toBeDefined()
  const r2 = await api('PATCH', '/admin/servers/smp00001', { cookie: a.cookie, body: { image: 'ghcr.io/custom/img:1', startup: './run.sh' } })
  expect(r2.data).toMatchObject({ image: 'ghcr.io/custom/img:1', startup: './run.sh' })
  expect((await api('PATCH', '/admin/servers/smp00001', { cookie: a.cookie, body: { templateId: '99999' } })).status).toBe(422)
})

test('reset two-factor clears the secret and recovery codes', async () => {
  const a = await boss()
  const u = await user({ username: 'locked' })
  expect((await api('POST', `/admin/users/${u.id}/reset-2fa`, { cookie: a.cookie })).status).toBe(409)
  await sql`update users set totp_secret = ${new Uint8Array([1, 2])}, totp_enabled_at = now() where id = ${u.id}`
  await sql`insert into recovery_codes (user_id, code_hash) values (${u.id}, 'h1'), (${u.id}, 'h2')`
  const r = await api('POST', `/admin/users/${u.id}/reset-2fa`, { cookie: a.cookie })
  expect(r.data.twoFactor).toBe(false)
  const [row] = await sql`select totp_secret, totp_enabled_at from users where id = ${u.id}`
  expect(row).toEqual({ totp_secret: null, totp_enabled_at: null })
  expect((await sql`select count(*)::int as n from recovery_codes where user_id = ${u.id}`)[0].n).toBe(0)
  expect(await sql`select action from audit_log where action = 'users.reset_2fa'`).toHaveLength(1)
})

test('signing a user out everywhere ends their sessions but keeps the admin signed in', async () => {
  const a = await boss()
  const u = await user({ username: 'roamer' })
  const c1 = await signIn(u.id)
  await signIn(u.id)
  const r = await api('DELETE', `/admin/users/${u.id}/sessions`, { cookie: a.cookie })
  expect(r.data).toEqual({ ended: 2 })
  expect((await api('GET', '/me', { cookie: c1 })).status).toBe(401)
  await signIn(a.id)
  expect((await api('DELETE', `/admin/users/${a.id}/sessions`, { cookie: a.cookie })).data).toEqual({ ended: 1 })
  expect((await api('GET', '/me', { cookie: a.cookie })).status).toBe(200)
})

test('saving a template keeps its egg source unless it is cleared', async () => {
  const w = await world()
  const a = await boss()
  await sql`update templates set source = ${{ meta: { version: 'PTDL_v2' } }} where id = ${w.template}`
  const body = { game: 'minecraft', software: 'paper', name: 'Paper', startup: 'java -jar server.jar', images: [{ label: 'java21', image: 'ghcr.io/imperiumhq/java:21' }] }
  const r = await api('PUT', `/admin/templates/${w.template}`, { cookie: a.cookie, body: { ...body, description: 'Edited' } })
  expect(r.data).toMatchObject({ description: 'Edited', imported: true })
  const [kept] = await sql`select source from templates where id = ${w.template}`
  expect(kept.source.meta.version).toBe('PTDL_v2')
  const cleared = await api('PUT', `/admin/templates/${w.template}`, { cookie: a.cookie, body: { ...body, source: null } })
  expect(cleared.data.imported).toBe(false)
})
