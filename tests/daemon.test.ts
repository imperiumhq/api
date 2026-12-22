import { expect, test } from 'bun:test'
import { allPermissions } from '../contract/permissions'
import { hash, seal, token } from '../src/lib/crypto'
import { resetLimits, strike } from '../src/lib/ratelimit'
import { sql } from '../src/lib/db'
import { api, calls, signIn, user, world } from './helpers'

async function linked(nodeId: string) {
  const secret = token()
  await sql`update nodes set token_enc = ${await seal(secret)} where id = ${nodeId}`
  const [n] = await sql`select uuid::text from nodes where id = ${nodeId}`
  return { authorization: `Bearer ${n.uuid}.${secret}` }
}

async function enrolToken(nodeId: string | null = null, expires = "now() + interval '1 hour'") {
  const t = token()
  await sql.unsafe(`insert into node_enrol_tokens (token_hash, node_id, expires_at) values ($1, $2, ${expires})`, [hash(t), nodeId])
  return t
}

test('enrol creates a node once and hands back a working token', async () => {
  const t = await enrolToken()
  const r = await api('POST', '/daemon/enrol', { body: { token: t, apiUrl: 'https://node1.example.com:8443/', version: '0.4.2', memoryMiB: 32768, diskMiB: 400000, cpuThreads: 16 } })
  expect(r.status).toBe(201)
  expect(r.data.nodeUuid).toMatch(/^[0-9a-f-]{36}$/)
  expect(r.data.token.length).toBeGreaterThan(30)
  const [n] = await sql`select name, fqdn, api_url, daemon_version, memory_mib, cpu_threads, token_enc, last_seen_at from nodes`
  expect(n).toMatchObject({ name: 'node1.example.com', fqdn: 'node1.example.com', api_url: 'https://node1.example.com:8443', daemon_version: '0.4.2', cpu_threads: 16 })
  expect(Number(n.memory_mib)).toBe(32768)
  expect(Buffer.from(n.token_enc).toString()).not.toContain(r.data.token)
  expect(n.last_seen_at).not.toBeNull()
  const again = await api('POST', '/daemon/enrol', { body: { token: t, apiUrl: 'https://node1.example.com:8443' } })
  expect(again.status).toBe(401)
  const servers = await api('GET', '/daemon/servers', { headers: { authorization: `Bearer ${r.data.nodeUuid}.${r.data.token}` } })
  expect(servers.status).toBe(200)
  expect(servers.data).toEqual([])
})

test('enrol binds to an existing node and rotates its token', async () => {
  const w = await world()
  const old = await linked(w.node)
  const t = await enrolToken(w.node)
  const r = await api('POST', '/daemon/enrol', { body: { token: t, apiUrl: 'http://10.0.0.1:8080', version: '0.5.0' } })
  expect(r.status).toBe(201)
  const [n] = await sql`select uuid::text, api_url, daemon_version from nodes where id = ${w.node}`
  expect(r.data.nodeUuid).toBe(n.uuid)
  expect(n).toMatchObject({ api_url: 'http://10.0.0.1:8080', daemon_version: '0.5.0' })
  expect((await api('GET', '/daemon/servers', { headers: old })).status).toBe(401)
  expect((await api('GET', '/daemon/servers', { headers: { authorization: `Bearer ${n.uuid}.${r.data.token}` } })).status).toBe(200)
})

test('enrol refuses expired, unknown and badly formed requests', async () => {
  const expired = await enrolToken(null, "now() - interval '1 minute'")
  expect((await api('POST', '/daemon/enrol', { body: { token: expired, apiUrl: 'https://n.example.com' } })).status).toBe(401)
  expect((await api('POST', '/daemon/enrol', { body: { token: 'made-up', apiUrl: 'https://n.example.com' } })).status).toBe(401)
  const t = await enrolToken()
  expect((await api('POST', '/daemon/enrol', { body: { token: t, apiUrl: 'javascript:alert(1)' } })).data.error.field).toBe('apiUrl')
  expect((await api('POST', '/daemon/enrol', { body: { apiUrl: 'https://n.example.com' } })).data.error.field).toBe('token')
  const ok = await api('POST', '/daemon/enrol', { body: { token: t, apiUrl: 'https://n.example.com' } })
  expect(ok.status).toBe(201)
})

test('enrol tokens from the admin page work end to end', async () => {
  const a = await user({ username: 'boss', admin: true })
  const made = await api('POST', '/admin/nodes/enrol-token', { cookie: await signIn(a.id), body: {} })
  const r = await api('POST', '/daemon/enrol', { body: { token: made.data.token, apiUrl: 'https://n.example.com', name: 'Falkenstein 9' } })
  expect(r.status).toBe(201)
  const [log] = await sql`select actor_id::text, target from audit_log where action = 'nodes.enrol'`
  expect(log).toEqual({ actor_id: a.id, target: 'Falkenstein 9' })
})

test('a new command for a node ends the older ones', async () => {
  const w = await world()
  const cookie = await signIn((await user({ username: 'boss', admin: true })).id)
  const make = async () => (await api('POST', '/admin/nodes/enrol-token', { cookie, body: { node: w.node } })).data.token as string
  const pair = async (token: string) => (await api('POST', '/daemon/enrol', { body: { token, apiUrl: 'https://n.example.com' } })).status
  const [first, second] = [await make(), await make()]
  expect(await pair(first)).toBe(401)
  expect(await pair(second)).toBe(201)
  expect((await sql`select count(*)::int as n from node_enrol_tokens where used_at is null or token_enc is not null`)[0].n).toBe(0)
})

test('daemon routes reject anything but a matching node token', async () => {
  const w = await world()
  const good = await linked(w.node)
  const [n] = await sql`select uuid::text from nodes where id = ${w.node}`
  const wrong = [undefined, 'Bearer ', `Bearer ${n.uuid}`, `Bearer ${n.uuid}.nope`, `Bearer 00000000-0000-0000-0000-000000000000.${good.authorization.split('.')[1]}`, `Basic ${n.uuid}`, 'Bearer not-a-uuid.secret']
  for (const h of wrong) {
    const r = await api('GET', '/daemon/servers', { headers: h ? { authorization: h } : {} })
    expect(r.status, String(h)).toBe(401)
  }
  for (const path of ['/daemon/activity', '/daemon/usage', '/daemon/crashes', '/daemon/sftp/auth', `/daemon/servers/${w.server.uuid}/install`]) expect((await api('POST', path, { body: {} })).status).toBe(401)
  const owner = await api('GET', '/daemon/servers', { cookie: w.cookie })
  expect(owner.status).toBe(401)
  await sql`update nodes set last_seen_at = null where id = ${w.node}`
  expect((await api('GET', '/daemon/servers', { headers: good })).status).toBe(200)
  const [seen] = await sql`select last_seen_at from nodes where id = ${w.node}`
  expect(seen.last_seen_at).not.toBeNull()
})

test('server config has the spec the daemon create endpoint takes', async () => {
  const w = await world()
  const h = await linked(w.node)
  await sql`update templates set startup = 'java -Xmx{{SERVER_MEMORY}}M -jar {{SERVER_JARFILE}} --port {{env.SERVER_PORT}} {{UNKNOWN}}', stop = 'stop', config_startup = ${{ done: ')! For help' }}, config_files = ${{ 'server.properties': { parser: 'properties' } }}, install_script = 'echo hi', features = '{eula}' where id = ${w.template}`
  await sql`update servers set startup = (select startup from templates where id = ${w.template}) where id = ${w.server.id}`
  const [v] = await sql`insert into template_variables (template_id, env, name, default_value) values (${w.template}, 'SERVER_JARFILE', 'Jar', 'server.jar'), (${w.template}, 'MINECRAFT_VERSION', 'Version', 'latest') returning id::text`
  await sql`insert into server_variables (server_id, variable_id, value) values (${w.server.id}, ${v.id}, 'paper.jar')`
  const [extra] = await sql`insert into allocations (node_id, ip, port, server_id) values (${w.node}, '10.0.0.1', 25575, ${w.server.id}) returning id::text`
  await sql`insert into extra_ports (server_id, variable, allocation_id) values (${w.server.id}, 'RCON_PORT', ${extra.id})`
  const [m] = await sql`insert into mounts (name, source, target) values ('maps', '/srv/maps', '/home/container/maps') returning id`
  await sql`insert into mount_nodes values (${m.id}, ${w.node})`
  await sql`insert into mount_templates values (${m.id}, ${w.template})`
  const r = await api('GET', `/daemon/servers/${w.server.uuid}`, { headers: h })
  expect(r.status).toBe(200)
  expect(r.data).toMatchObject({
    uuid: w.server.uuid,
    name: 'Survival SMP',
    image: 'ghcr.io/imperiumhq/java:21',
    startup: 'java -Xmx8192M -jar paper.jar --port 25565 {{UNKNOWN}}',
    env: { SERVER_JARFILE: 'paper.jar', MINECRAFT_VERSION: 'latest', RCON_PORT: '25575' },
    limits: { memory_mb: 8192, cpu_percent: 0, disk_mb: 51200 },
    ports: [
      { ip: '10.0.0.1', port: 25565, protocol: 'both' },
      { ip: '10.0.0.1', port: 25575, protocol: 'both' },
    ],
    stop: { method: { type: 'command', value: 'stop' }, timeout_secs: 30 },
    install: { image: 'ghcr.io/pterodactyl/installers:alpine', entrypoint: 'ash', script: 'echo hi' },
    egg: { name: 'Paper', done: [')! For help'], config_files: { 'server.properties': { parser: 'properties' } }, features: ['eula'] },
    crash: { restart: true, clean_exit_is_crash: true },
    mounts: [{ source: '/srv/maps', target: '/home/container/maps', read_only: true }],
    suspended: false,
  })
  const list = await api('GET', '/daemon/servers', { headers: h })
  expect(list.data).toHaveLength(1)
  const other = await sql`insert into nodes (name, fqdn, memory_mib, disk_mib) values ('Other', 'o.example.com', 1, 1) returning id::text`
  const oh = await linked(other[0].id)
  expect((await api('GET', `/daemon/servers/${w.server.uuid}`, { headers: oh })).status).toBe(404)
  expect((await api('GET', '/daemon/servers/not-a-uuid', { headers: h })).status).toBe(404)
})

test('install results clear the status and tell the owner', async () => {
  const w = await world()
  const h = await linked(w.node)
  await sql`update servers set status = 'installing' where id = ${w.server.id}`
  const fail = await api('POST', `/daemon/servers/${w.server.uuid}/install`, { headers: h, body: { ok: false, error: 'curl: 404' } })
  expect(fail.status).toBe(200)
  let [s] = await sql`select status, installed_at from servers where id = ${w.server.id}`
  expect(s).toEqual({ status: 'install_failed', installed_at: null })
  const ok = await api('POST', `/daemon/servers/${w.server.uuid}/install`, { headers: h, body: { ok: true } })
  expect(ok.status).toBe(200)
  ;[s] = await sql`select status, installed_at from servers where id = ${w.server.id}`
  expect(s.status).toBeNull()
  expect(s.installed_at).not.toBeNull()
  const notes = await sql`select title, body from notifications where user_id = ${w.owner.id} order by id`
  expect(notes.map((n: { title: string }) => n.title)).toEqual(['Survival SMP could not install', 'Survival SMP is ready'])
  expect(notes[0].body).toContain('curl: 404')
  await api('POST', `/daemon/servers/${w.server.uuid}/install`, { headers: h, body: { ok: false } })
  ;[s] = await sql`select status from servers where id = ${w.server.id}`
  expect(s.status).toBe('reinstall_failed')
  await sql`update servers set status = 'suspended' where id = ${w.server.id}`
  await api('POST', `/daemon/servers/${w.server.uuid}/install`, { headers: h, body: { ok: true } })
  ;[s] = await sql`select status from servers where id = ${w.server.id}`
  expect(s.status).toBe('suspended')
  expect((await api('POST', `/daemon/servers/${w.server.uuid}/install`, { headers: h, body: {} })).status).toBe(422)
  const [act] = await sql`select actor_kind from activity where event = 'server.installed' limit 1`
  expect(act.actor_kind).toBe('daemon')
})

test('backup results complete the row once and notify on failure', async () => {
  const w = await world()
  const h = await linked(w.node)
  const [ok] = await sql`insert into backups (server_id, name) values (${w.server.id}, 'Nightly') returning uuid::text`
  const [bad] = await sql`insert into backups (server_id, name) values (${w.server.id}, 'Manual') returning id::text`
  const r = await api('POST', `/daemon/servers/${w.server.uuid}/backups/${ok.uuid}`, { headers: h, body: { ok: true, bytes: 1048576, checksum: 'sha256:abc' } })
  expect(r.status).toBe(200)
  const [row] = await sql`select ok, bytes, checksum, completed_at from backups where uuid = ${ok.uuid}`
  expect(row).toMatchObject({ ok: true, checksum: 'sha256:abc' })
  expect(Number(row.bytes)).toBe(1048576)
  expect((await api('POST', `/daemon/servers/${w.server.uuid}/backups/${ok.uuid}`, { headers: h, body: { ok: false } })).status).toBe(404)
  await api('POST', `/daemon/servers/${w.server.uuid}/backups/${bad.id}`, { headers: h, body: { ok: false, error: 'bucket gone' } })
  const [n] = await sql`select kind, title, body from notifications`
  expect(n).toEqual({ kind: 'backup', title: 'Backup of Survival SMP failed', body: 'Manual: bucket gone' })
})

test('activity batches become daemon activity rows for servers on the node', async () => {
  const w = await world()
  const h = await linked(w.node)
  const [u] = await sql`select uuid::text from users where id = ${w.owner.id}`
  const r = await api('POST', '/daemon/activity', {
    headers: h,
    body: { events: [{ server: w.server.uuid, event: 'sftp.write', subject: '/server.properties', user: u.uuid, ip: '1.2.3.4', at: '2026-12-01T10:00:00Z', properties: { bytes: 10 } }, { server: '00000000-0000-0000-0000-000000000000', event: 'x' }, { server: w.server.uuid, event: 'bad event!' }] },
  })
  expect(r.data.stored).toBe(1)
  expect(r.data.rejected).toHaveLength(2)
  const [a] = await sql`select actor_kind, actor_id::text, event, subject, properties, host(ip) as ip, created_at from activity`
  expect(a).toMatchObject({ actor_kind: 'daemon', actor_id: w.owner.id, event: 'sftp.write', subject: '/server.properties', properties: { bytes: 10 }, ip: '1.2.3.4' })
  expect(new Date(a.created_at).toISOString()).toBe('2026-12-01T10:00:00.000Z')
  expect((await api('POST', '/daemon/activity', { headers: h, body: { events: 'nope' } })).status).toBe(422)
})

test('usage samples upsert per minute and other nodes servers are refused', async () => {
  const w = await world()
  const h = await linked(w.node)
  const body = { samples: [{ server: w.server.uuid, at: '2026-12-01T10:00:15Z', cpuPct: 12.5, cpuPeak: 40, memMiB: 2048, diskMiB: 900, rxBytes: 100, txBytes: 200, players: 3 }] }
  expect((await api('POST', '/daemon/usage', { headers: h, body })).data).toEqual({ stored: 1, rejected: [] })
  await api('POST', '/daemon/usage', { headers: h, body: { samples: [{ server: w.server.uuid, at: '2026-12-01T10:00:45Z', cpu_pct: 20, cpu_peak: 30, mem_mib: 2100, players: 4 }] } })
  const rows = await sql`select at, cpu_pct, cpu_peak, mem_mib, players from usage_samples`
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({ cpu_pct: 20, cpu_peak: 40, mem_mib: 2100, players: 4 })
  expect(new Date(rows[0].at).toISOString()).toBe('2026-12-01T10:00:00.000Z')
  const twice = { samples: [{ server: w.server.uuid, at: '2026-12-01T10:01:05Z', cpuPct: 5, cpuPeak: 70 }, { server: w.server.uuid, at: '2026-12-01T10:01:50Z', cpuPct: 6, cpuPeak: 10 }] }
  expect((await api('POST', '/daemon/usage', { headers: h, body: twice })).data).toEqual({ stored: 2, rejected: [] })
  expect(await sql`select cpu_pct, cpu_peak from usage_samples where at = '2026-12-01T10:01:00Z'`).toEqual([{ cpu_pct: 6, cpu_peak: 70 }])
  const other = await sql`insert into nodes (name, fqdn, memory_mib, disk_mib) values ('Other', 'o.example.com', 1, 1) returning id::text`
  const oh = await linked(other[0].id)
  const r = await api('POST', '/daemon/usage', { headers: oh, body })
  expect(r.status).toBe(403)
})

test('crash reports are stored and the owner is told', async () => {
  const w = await world()
  const h = await linked(w.node)
  const r = await api('POST', '/daemon/crashes', { headers: h, body: { server: w.server.uuid, file: 'crash-reports/crash-2026.txt', exception: 'java.lang.OutOfMemoryError: Java heap space\n\tat x', diagnoses: [{ title: 'Out of memory', fix: 'Give it more memory' }] } })
  expect(r.status).toBe(201)
  expect(r.data.stored).toBe(1)
  const [c] = await sql`select file, exception, diagnoses from crash_reports`
  expect(c.diagnoses[0].title).toBe('Out of memory')
  const [n] = await sql`select kind, title, body from notifications`
  expect(n).toEqual({ kind: 'crash', title: 'Survival SMP crashed', body: 'Out of memory' })
  expect((await api('POST', '/daemon/crashes', { headers: h, body: { server: '00000000-0000-0000-0000-000000000000' } })).status).toBe(404)
  const again = await api('POST', '/daemon/crashes', { headers: h, body: { crashes: [{ server: w.server.uuid, file: 'crash-reports/crash-2026.txt' }, { server: w.server.uuid, file: 'exit', reason: 'Exited with code 137', exitCode: 137, oomKilled: true }] } })
  expect(again.data.stored).toBe(2)
  const [count] = await sql`select count(*)::int as n from notifications`
  expect(count.n).toBe(2)
  const [oom] = await sql`select exit_code, oom_killed, reason from crash_reports where file = 'exit'`
  expect(oom).toMatchObject({ oom_killed: true, reason: 'Exited with code 137' })
  expect(Number(oom.exit_code)).toBe(137)
})

test('sftp auth checks passwords, keys and the files.sftp permission', async () => {
  const w = await world()
  const h = await linked(w.node)
  await sql`update users set password_hash = ${await Bun.password.hash('owner-pass')} where id = ${w.owner.id}`
  const [o] = await sql`select uuid::text from users where id = ${w.owner.id}`
  const ok = await api('POST', '/daemon/sftp/auth', { headers: h, body: { username: 'owner.smp00001', password: 'owner-pass' } })
  expect(ok.status).toBe(200)
  expect(ok.data).toMatchObject({ server: w.server.uuid, user: o.uuid, username: 'owner', permissions: allPermissions, read: true, write: true, delete: true })
  expect((await api('POST', '/daemon/sftp/auth', { headers: h, body: { username: 'owner.smp00001', password: 'wrong' } })).status).toBe(403)
  expect((await api('POST', '/daemon/sftp/auth', { headers: h, body: { username: 'owner.nope0000', password: 'owner-pass' } })).status).toBe(403)
  expect((await api('POST', '/daemon/sftp/auth', { headers: h, body: { username: 'owner', password: 'owner-pass' } })).status).toBe(403)
  const helper = await user({ username: 'mod.helper', password: 'helper-pass' })
  await sql`insert into server_members (server_id, user_id, permissions) values (${w.server.id}, ${helper.id}, '{files.read}')`
  expect((await api('POST', '/daemon/sftp/auth', { headers: h, body: { username: 'mod.helper.smp00001', password: 'helper-pass' } })).status).toBe(403)
  await sql`update server_members set permissions = '{files.read,files.sftp}' where user_id = ${helper.id}`
  const member = await api('POST', '/daemon/sftp/auth', { headers: h, body: { username: 'mod.helper.smp00001', password: 'helper-pass' } })
  expect(member.status).toBe(200)
  expect(member.data.permissions).toEqual(['files.read', 'files.sftp'])
  const key = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl'
  await sql`insert into ssh_keys (user_id, name, fingerprint, public_key) values (${helper.id}, 'laptop', 'SHA256:x', ${`${key} me@laptop`})`
  expect((await api('POST', '/daemon/sftp/auth', { headers: h, body: { username: 'mod.helper.smp00001', publicKey: key } })).status).toBe(200)
  expect((await api('POST', '/daemon/sftp/auth', { headers: h, body: { username: 'mod.helper.smp00001', publicKey: 'ssh-ed25519 AAAAother' } })).status).toBe(403)
  await user({ username: 'stranger', password: 'stranger-pass' })
  expect((await api('POST', '/daemon/sftp/auth', { headers: h, body: { username: 'stranger.smp00001', password: 'stranger-pass' } })).status).toBe(403)
  await user({ username: 'boss', admin: true, password: 'boss-pass' })
  expect((await api('POST', '/daemon/sftp/auth', { headers: h, body: { username: 'boss.smp00001', password: 'boss-pass' } })).status).toBe(200)
  await sql`update users set suspended_at = now() where id = ${helper.id}`
  expect((await api('POST', '/daemon/sftp/auth', { headers: h, body: { username: 'mod.helper.smp00001', password: 'helper-pass' } })).status).toBe(403)
  await sql`update servers set status = 'suspended' where id = ${w.server.id}`
  expect((await api('POST', '/daemon/sftp/auth', { headers: h, body: { username: 'owner.smp00001', password: 'owner-pass' } })).status).toBe(403)
  const other = await sql`insert into nodes (name, fqdn, memory_mib, disk_mib) values ('Other', 'o.example.com', 1, 1) returning id::text`
  await sql`update servers set status = null where id = ${w.server.id}`
  expect((await api('POST', '/daemon/sftp/auth', { headers: await linked(other[0].id), body: { username: 'owner.smp00001', password: 'owner-pass' } })).status).toBe(403)
})

test('sftp auth is rate limited per node and username', async () => {
  resetLimits()
  const w = await world()
  const h = await linked(w.node)
  await sql`update users set password_hash = ${await Bun.password.hash('owner-pass')} where id = ${w.owner.id}`
  for (let i = 0; i < 20; i++) expect((await api('POST', '/daemon/sftp/auth', { headers: h, body: { username: 'owner.smp00001', password: 'wrong' } })).status).toBe(403)
  const blocked = await api('POST', '/daemon/sftp/auth', { headers: h, body: { username: 'Owner.smp00001', password: 'owner-pass' } })
  expect(blocked.status).toBe(429)
  const other = await sql`insert into nodes (name, fqdn, memory_mib, disk_mib) values ('Other', 'o.example.com', 1, 1) returning id::text`
  expect((await api('POST', '/daemon/sftp/auth', { headers: await linked(other[0].id), body: { username: 'owner.smp00001', password: 'owner-pass' } })).status).toBe(403)
  expect((await api('POST', '/daemon/sftp/auth', { headers: h, body: { username: 'someone.smp00001', password: 'x' } })).status).toBe(403)
  resetLimits()
  expect((await api('POST', '/daemon/sftp/auth', { headers: h, body: { username: 'owner.smp00001', password: 'owner-pass' } })).status).toBe(200)
})

test('guessing the password of one account ends whatever address it comes from', async () => {
  const w = await world()
  const h = await linked(w.node)
  await sql`update users set password_hash = ${await Bun.password.hash('owner-pass', { algorithm: 'bcrypt', cost: 4 })} where id = ${w.owner.id}`
  const ask = (ip: string, password: string) => api('POST', '/daemon/sftp/auth', { headers: h, body: { username: 'owner.smp00001', ip, password } })
  for (let n = 0; n < 300; n++) strike(`sftp-account:${w.node}:owner`, 3_600_000)
  expect((await ask('203.0.113.200', 'owner-pass')).status).toBe(429)
  resetLimits()
  expect((await ask('203.0.113.200', 'owner-pass')).status).toBe(200)
})

test('an install result that is sent twice tells the owner once', async () => {
  const w = await world()
  const h = await linked(w.node)
  const say = (body: Record<string, unknown>) => api('POST', `/daemon/servers/${w.server.uuid}/install`, { headers: h, body })
  const titles = async () => (await sql`select title from notifications where user_id = ${w.owner.id} order by id`).map((n: { title: string }) => n.title)
  await sql`update servers set status = 'installing' where id = ${w.server.id}`
  for (let i = 0; i < 3; i++) expect((await say({ ok: false, error: 'curl: 404' })).status).toBe(200)
  expect(await titles()).toEqual(['Survival SMP could not install'])
  await sql`update servers set status = 'installing' where id = ${w.server.id}`
  await Promise.all([say({ ok: true }), say({ ok: true }), say({ ok: true })])
  await say({ ok: true })
  expect(await titles()).toEqual(['Survival SMP could not install', 'Survival SMP is ready'])
  expect(await sql`select 1 from activity where event = 'server.installed'`).toHaveLength(1)
  await sql`update servers set status = 'suspended', suspended_from = 'installing' where id = ${w.server.id}`
  await say({ ok: true })
  await say({ ok: true })
  expect(await titles()).toHaveLength(3)
  expect((await sql`select status, suspended_from from servers where id = ${w.server.id}`)[0]).toEqual({ status: 'suspended', suspended_from: null })
})

test('a server marked to start after install is started once', async () => {
  const w = await world()
  const h = await linked(w.node)
  calls.length = 0
  await sql`update servers set status = 'installing', start_on_install = true where id = ${w.server.id}`
  expect((await api('POST', `/daemon/servers/${w.server.uuid}/install`, { headers: h, body: { ok: true } })).status).toBe(200)
  await new Promise((r) => setTimeout(r, 20))
  const starts = () => calls.filter((c) => c.method === 'POST' && c.path === `/api/servers/${w.server.uuid}/power`)
  expect(starts().map((c) => c.body)).toEqual([{ action: 'start' }])
  const [s] = await sql`select start_on_install from servers where id = ${w.server.id}`
  expect(s.start_on_install).toBe(false)
  const [note] = await sql`select body from notifications where user_id = ${w.owner.id} order by id desc limit 1`
  expect(note.body).toBe('The install finished. It is starting now.')
  await api('POST', `/daemon/servers/${w.server.uuid}/install`, { headers: h, body: { ok: true } })
  await new Promise((r) => setTimeout(r, 20))
  expect(starts()).toHaveLength(1)
})

test('a failed install does not start the server', async () => {
  const w = await world()
  const h = await linked(w.node)
  calls.length = 0
  await sql`update servers set status = 'installing', start_on_install = true where id = ${w.server.id}`
  await api('POST', `/daemon/servers/${w.server.uuid}/install`, { headers: h, body: { ok: false } })
  await new Promise((r) => setTimeout(r, 20))
  expect(calls.filter((c) => c.path.endsWith('/power'))).toHaveLength(0)
  expect((await sql`select start_on_install from servers where id = ${w.server.id}`)[0].start_on_install).toBe(false)
})
