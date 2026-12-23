import { createCipheriv, createHash, createHmac, randomBytes } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { fingerprintOf } from '../src/daemon/place'
import { hash, open } from '../src/lib/crypto'
import { clearRemovals } from '../src/lib/databases'
import { sql } from '../src/lib/db'
import { useMysql } from '../src/lib/mysql'
import { newNonce, nodeKey } from '../src/lib/node-sign'
import { onWings } from '../src/lib/on-wings'
import { settledImports } from '../src/lib/ptero/flow'
import { followMoves } from '../src/lib/ptero/machines'
import { resetLimits } from '../src/lib/ratelimit'
import { api, app, calls, reply, signIn, user } from './helpers'
import { certificate } from './node-kit'

const raw = randomBytes(32)
const KEY = `base64:${raw.toString('base64')}`

function sealed(text: string) {
  const iv = randomBytes(16)
  const c = createCipheriv('aes-256-cbc', raw, iv)
  const value = Buffer.concat([c.update(`s:${Buffer.byteLength(text)}:"${text}";`), c.final()]).toString('base64')
  const mac = createHmac('sha256', raw).update(iv.toString('base64') + value).digest('hex')
  return Buffer.from(JSON.stringify({ iv: iv.toString('base64'), value, mac, tag: '' })).toString('base64')
}

type Cell = string | number | null
const q = (v: Cell) => (v === null ? 'NULL' : typeof v === 'number' ? String(v) : `'${v.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n')}'`)

function table(name: string, columns: string[], rows: Cell[][]) {
  const create = `CREATE TABLE \`${name}\` (${columns.map((c) => `\`${c}\` text`).join(', ')});\n`
  return create + (rows.length ? `INSERT INTO \`${name}\` VALUES ${rows.map((r) => `(${r.map(q).join(',')})`).join(',')};\n` : '')
}

const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const SERVER = 'aaaaaaaa-0000-4000-8000-000000000001'
const OTHER = 'bbbbbbbb-0000-4000-8000-000000000002'
const NODE = U(500)

type Changes = { person?: string; key?: string; name?: string; memory?: number; second?: boolean; memberRights?: string }

async function dump(change: Changes = {}) {
  const php = (await Bun.password.hash('old-password', { algorithm: 'bcrypt', cost: 4 })).replace(/^\$2b\$/, '$2y$')
  const servers: Cell[][] = [
    [1, SERVER, 'aaaaaaaa', 1, change.name ?? 'Survival', 'The main one', null, change.memory ?? 4096, 512, 10240, 500, 200, '0-3', 1, 1, 1, 1, 1, 'java -jar {{SERVER_JARFILE}}', 'ghcr.io/pterodactyl/yolks:java_21', 2, 3, 3, '2024-01-01 10:00:00'],
  ]
  if (change.second !== false) servers.push([2, OTHER, 'bbbbbbbb', 1, 'Creative', '', 'suspended', 1024, 0, 0, 500, 0, null, 0, 2, 3, 1, 1, 'java -jar x', 'img', null, null, null, '2024-01-01 10:00:00'])
  return [
    table('locations', ['id', 'short', 'long'], [[1, 'fsn', 'Falkenstein']]),
    table('nodes', ['id', 'uuid', 'public', 'name', 'location_id', 'fqdn', 'scheme', 'behind_proxy', 'memory', 'memory_overallocate', 'disk', 'disk_overallocate', 'daemon_token_id', 'daemon_token', 'daemonListen', 'daemonSFTP', 'daemonBase'], [[1, NODE, 1, 'Node 1', 1, 'node1.example.com', 'https', 0, 65536, 0, 500000, 0, 'x', sealed('wings-secret'), 8080, 2022, '/var/lib/pterodactyl/volumes']]),
    table('allocations', ['id', 'node_id', 'ip', 'ip_alias', 'port', 'server_id', 'notes'], [[1, 1, '192.0.2.10', 'play.example.com', 25565, 1, null], [2, 1, '192.0.2.10', null, 25566, 1, 'voice'], [3, 1, '192.0.2.10', null, 25567, 2, null], [4, 1, '192.0.2.10', null, 25568, null, null]]),
    table('nests', ['id', 'uuid', 'author', 'name'], [[1, U(700), 'a@b.c', 'Minecraft']]),
    table('eggs', ['id', 'uuid', 'nest_id', 'author', 'name', 'description', 'features', 'docker_images', 'file_denylist', 'config_files', 'config_startup', 'config_logs', 'config_stop', 'config_from', 'startup', 'script_container', 'copy_script_from', 'script_entry', 'script_install'], [
      [1, U(600), 1, 'a@b.c', 'Paper', 'x', '["eula"]', '{"Java 21":"ghcr.io/pterodactyl/yolks:java_21"}', '[]', '{}', '{"done":")! For help"}', '{}', 'stop', null, 'java -jar {{SERVER_JARFILE}}', 'alpine', null, 'ash', 'echo hi'],
    ]),
    table('egg_variables', ['id', 'egg_id', 'name', 'description', 'env_variable', 'default_value', 'user_viewable', 'user_editable', 'rules'], [[1, 1, 'Jar', '', 'SERVER_JARFILE', 'server.jar', 1, 1, 'required|string']]),
    table('users', ['id', 'external_id', 'uuid', 'username', 'email', 'name_first', 'name_last', 'password', 'language', 'root_admin', 'use_totp', 'totp_secret', 'created_at'], [
      [1, null, U(1), 'steve', 'steve@example.com', 'Steve', 'M', php, 'en', 1, 0, null, '2024-01-01 10:00:00'],
      [2, null, U(2), 'alex', 'alex@example.com', change.person ?? 'Alex', '', php, 'de', 0, 1, sealed('JBSWY3DPEHPK3PXP'), '2024-01-01 10:00:00'],
    ]),
    table('user_ssh_keys', ['id', 'user_id', 'name', 'fingerprint', 'public_key', 'deleted_at'], change.key ? [[1, 2, 'laptop', 'x', change.key, null]] : []),
    table('servers', ['id', 'uuid', 'uuidShort', 'node_id', 'name', 'description', 'status', 'memory', 'swap', 'disk', 'io', 'cpu', 'threads', 'oom_disabled', 'owner_id', 'allocation_id', 'nest_id', 'egg_id', 'startup', 'image', 'database_limit', 'allocation_limit', 'backup_limit', 'created_at'], servers),
    table('server_variables', ['id', 'server_id', 'variable_id', 'variable_value'], [[1, 1, 1, 'paper.jar']]),
    table('subusers', ['id', 'user_id', 'server_id', 'permissions'], [[1, 2, 1, change.memberRights ?? '["control.console","file.read","file.sftp"]']]),
    table('schedules', ['id', 'server_id', 'name', 'cron_day_of_week', 'cron_month', 'cron_day_of_month', 'cron_hour', 'cron_minute', 'is_active', 'only_when_online'], [[1, 1, 'Nightly', '*', '*', '*', '4', '0', 1, 0]]),
    table('tasks', ['id', 'schedule_id', 'sequence_id', 'action', 'payload', 'time_offset', 'continue_on_failure'], [[1, 1, 1, 'command', 'say bye', 0, 0], [2, 1, 2, 'power', 'restart', 60, 0]]),
    table('database_hosts', ['id', 'name', 'host', 'port', 'username', 'password', 'max_databases', 'node_id'], [[1, 'Main', 'db.example.com', 3306, 'root', sealed('host-secret'), null, 1]]),
    table('databases', ['id', 'server_id', 'database_host_id', 'database', 'username', 'remote', 'password'], [[1, 1, 1, 's1_world', 'u1_abc', '%', sealed('db-secret')]]),
    table('mounts', ['id', 'uuid', 'name', 'description', 'source', 'target', 'read_only', 'user_mountable'], [[1, U(800), 'maps', '', '/srv/maps', '/mnt/maps', 1, 0]]),
    table('egg_mount', ['egg_id', 'mount_id'], [[1, 1]]),
    table('mount_node', ['node_id', 'mount_id'], [[1, 1]]),
    table('mount_server', ['server_id', 'mount_id'], [[1, 1]]),
    table('backups', ['id', 'server_id', 'uuid', 'is_successful', 'is_locked', 'name', 'ignored_files', 'disk', 'checksum', 'bytes', 'completed_at', 'created_at', 'deleted_at'], [[1, 1, U(900), 1, 0, 'Before update', '[]', 'wings', 'sha1:x', 1234, '2024-02-01 10:00:00', '2024-02-01 09:00:00', null]]),
    table('api_keys', ['id', 'user_id', 'key_type', 'identifier', 'token', 'memo'], [[1, 1, 2, 'ptla_abc', sealed('t'), 'WHMCS']]),
  ].join('')
}

async function boss() {
  resetLimits()
  const u = await user({ username: 'boss', admin: true, password: 'correct horse' })
  const cookie = await signIn(u.id)
  return { ...u, cookie }
}

const unlock = (cookie: string) => api('POST', '/admin/import/unlock', { cookie, body: { password: 'correct horse' } })

async function upload(cookie: string, text: string) {
  const res = await app.request('/api/admin/import/dump?name=panel.sql', { method: 'POST', headers: { cookie, 'content-type': 'application/octet-stream' }, body: text })
  return { status: res.status, data: (await res.json()) as any }
}

async function ready(change: Changes = {}) {
  const b = await boss()
  expect((await unlock(b.cookie)).status).toBe(200)
  const up = await upload(b.cookie, await dump(change))
  expect(up.data.open).toMatchObject({ state: 'ready', kind: 'dump' })
  const keyed = await api('POST', '/admin/import/key', { cookie: b.cookie, body: { appKey: KEY } })
  expect(keyed.data.open.preview.key).toBe('ok')
  return { ...b, view: keyed.data.open }
}

async function run(cookie: string) {
  expect((await api('POST', '/admin/import/run', { cookie, body: {} })).status).toBe(202)
  await settledImports()
  const r = (await api('GET', '/admin/import', { cookie })).data
  expect(r.open.error).toBeNull()
  expect(r.open.state).toBe('imported')
  return r
}

const count = async (t: string) => Number((await sql.unsafe(`select count(*)::int as n from ${t}`))[0].n)

describe('who may import', () => {
  test('only a full admin who confirmed it, never the demo', async () => {
    const b = await boss()
    const plain = await user({ username: 'plain', password: 'correct horse' })
    expect((await api('GET', '/admin/import', { cookie: await signIn(plain.id) })).status).toBe(403)
    const before = await api('POST', '/admin/import/run', { cookie: b.cookie, body: {} })
    expect(before.data.error.code).toBe('confirm_needed')
    expect((await api('POST', '/admin/import/unlock', { cookie: b.cookie, body: { password: 'wrong' } })).status).toBe(422)
    expect((await upload(b.cookie, 'x')).status).toBe(403)
    process.env.DEMO_MODE = '1'
    try {
      expect((await api('POST', '/admin/import/unlock', { cookie: b.cookie, body: { password: 'correct horse' } })).data.error.code).toBe('demo_read_only')
    } finally {
      delete process.env.DEMO_MODE
    }
    expect(await count('ptero_imports')).toBe(0)
  })

  test('private addresses and open connections need a yes', async () => {
    const b = await boss()
    await unlock(b.cookie)
    const at = (body: object) => api('POST', '/admin/import/source', { cookie: b.cookie, body: { kind: 'mysql', database: 'panel', username: 'u', password: 'p', ...body } })
    expect((await at({ host: '10.0.0.5' })).data.error.code).toBe('private_address')
    expect((await at({ host: '10.0.0.5', tls: false, accept: ['private'] })).data.error.code).toBe('not_encrypted')
    expect((await at({ host: '169.254.169.254', accept: ['private', 'plain'] })).status).toBe(422)
    expect((await api('POST', '/admin/import/source', { cookie: b.cookie, body: { kind: 'api', url: 'http://127.0.0.1', key: 'x' } })).data.error.code).toBe('private_address')
    expect(await count('ptero_imports')).toBe(0)
  })
})

describe('an import', () => {
  test('says what it found and changes nothing before it is started', async () => {
    const r = await ready()
    const g = Object.fromEntries(r.view.preview.groups.map((x: any) => [x.id, x]))
    expect(g.servers).toMatchObject({ found: 2, fresh: 2, left: 0 })
    expect(g.databases).toMatchObject({ found: 1, fresh: 1 })
    expect(r.view.preview.admins).toEqual(['steve (steve@example.com)'])
    expect(r.view.preview.problems.some((p: any) => p.title === 'API keys do not come over' && p.items[0].includes('WHMCS'))).toBe(true)
    expect(await count('servers')).toBe(0)
    expect(await count('users')).toBe(1)
  })

  test('never shows or stores its secrets in the open', async () => {
    const r = await ready()
    const text = JSON.stringify((await api('GET', '/admin/import', { cookie: r.cookie })).data)
    for (const s of [KEY, 'host-secret', 'db-secret', 'wings-secret', 'JBSWY3DPEHPK3PXP', '$2y$']) expect(text.includes(s), s).toBe(false)
    const [row] = await sql`select key_enc, source_enc from ptero_imports`
    expect(Buffer.from(row.key_enc).toString('latin1').includes(raw.toString('base64'))).toBe(false)
    expect(JSON.stringify(await sql`select * from audit_log`).includes(raw.toString('base64'))).toBe(false)
  })

  test('brings people, servers and everything on them', async () => {
    const r = await ready()
    await run(r.cookie)
    const [s] = await sql`select s.*, s.id::text as id, u.username::text as owner, host(a.ip) as ip, a.port from servers s join users u on u.id = s.owner_id join allocations a on a.id = s.allocation_id where s.uuid = ${SERVER}::uuid`
    expect(s).toMatchObject({ short_id: 'aaaaaaaa', name: 'Survival', owner: 'steve', port: 25565, memory_mib: 4096, swap_mib: 512, cpu_pct: 200, threads: '0-3', oom_killer: false, database_limit: 2, port_limit: 2, backup_limit: 3, status: null, game: 'minecraft' })
    expect(await sql`select port from allocations where server_id = ${s.id} order by port`).toHaveLength(2)
    expect((await sql`select value from server_variables where server_id = ${s.id}`)[0].value).toBe('paper.jar')
    expect((await sql`select permissions from server_members where server_id = ${s.id}`)[0].permissions).toEqual(['console.send', 'console.prompts', 'files.read', 'files.sftp'])
    const [plan] = await sql`select c.cron, c.daemon_id, c.waiting_since, count(*)::int as steps from schedules c join schedule_steps x on x.schedule_id = c.id where c.server_id = ${s.id} group by c.id`
    expect(plan).toMatchObject({ cron: '0 4 * * *', daemon_id: null, waiting_since: null, steps: 2 })
    expect((await sql`select name, username from server_databases where server_id = ${s.id}`)[0]).toMatchObject({ name: 's1_world', username: 'u1_abc' })
    expect((await sql`select daemon_id, on_node, ok from backups where server_id = ${s.id}`)[0]).toMatchObject({ daemon_id: U(900), on_node: true, ok: true })
    expect(await sql`select 1 from server_mounts where server_id = ${s.id}`).toHaveLength(1)
    expect((await sql`select status from servers where uuid = ${OTHER}::uuid`)[0].status).toBe('suspended')
    expect(await sql`select 1 from server_mounts sm join servers s on s.id = sm.server_id where s.uuid = ${OTHER}::uuid`).toHaveLength(0)
    expect(calls.filter((c) => c.method !== 'GET')).toEqual([])
  })

  test('lets people sign in with the password and codes they have', async () => {
    const r = await ready()
    await run(r.cookie)
    const steve = await api('POST', '/auth/login', { body: { login: 'steve', password: 'old-password' } })
    expect(steve.data).toMatchObject({ twoFactor: false })
    const alex = await api('POST', '/auth/login', { body: { login: 'alex@example.com', password: 'old-password' } })
    expect(alex.data).toEqual({ twoFactor: true })
  })

  test('does not weaken two-step sign-in when the key is missing', async () => {
    const b = await boss()
    await unlock(b.cookie)
    const up = await upload(b.cookie, await dump())
    expect(up.data.open.preview.key).toBe('missing')
    await run(b.cookie)
    const [alex] = await sql`select password_hash, totp_enabled_at from users where username = 'alex'`
    expect(alex).toMatchObject({ password_hash: null, totp_enabled_at: null })
    expect(await count('database_hosts')).toBe(0)
  })

  test('can run twice without doubles, and picks up changes', async () => {
    const r = await ready()
    await run(r.cookie)
    const before = await Promise.all(['users', 'servers', 'nodes', 'allocations', 'templates', 'schedules', 'server_databases', 'backups', 'mounts', 'ptero_links'].map(count))
    const same = await run(r.cookie)
    expect(same.open.report.groups.servers).toMatchObject({ created: 0, updated: 0, same: 2 })
    expect(await Promise.all(['users', 'servers', 'nodes', 'allocations', 'templates', 'schedules', 'server_databases', 'backups', 'mounts', 'ptero_links'].map(count))).toEqual(before)

    await sql`update servers set name = 'Renamed here' where uuid = ${OTHER}::uuid`
    await upload(r.cookie, await dump({ name: 'Survival 2', memory: 8192, memberRights: '[]' }))
    const next = await run(r.cookie)
    expect(next.open.report.groups.servers.updated).toBe(1)
    expect((await sql`select name, memory_mib from servers where uuid = ${SERVER}::uuid`)[0]).toMatchObject({ name: 'Survival 2', memory_mib: 8192 })
    expect((await sql`select name from servers where uuid = ${OTHER}::uuid`)[0].name).toBe('Renamed here')
    expect((await sql`select permissions from server_members`)[0].permissions).toEqual([])
    expect(await count('schedules')).toBe(1)

    await upload(r.cookie, await dump({ second: false }))
    expect((await run(r.cookie)).open.report.gone).toEqual(['Renamed here'])
    expect(await count('servers')).toBe(2)
  })

  test('adds to accounts that were here and never changes them', async () => {
    const mine = await user({ username: 'mine', password: 'my-password' })
    await sql`update users set email = 'steve@example.com' where id = ${mine.id}`
    const other = await user({ username: 'alex' })
    await sql`update users set email = 'someone@example.com' where id = ${other.id}`
    const r = await ready()
    await run(r.cookie)
    const [u] = await sql`select username::text, admin, (select count(*)::int from servers where owner_id = users.id) as servers from users where id = ${mine.id}`
    expect(u).toEqual({ username: 'mine', admin: false, servers: 1 })
    expect((await api('POST', '/auth/login', { body: { login: 'mine', password: 'my-password' } })).status).toBe(200)
    expect((await sql`select username::text from users where email = 'alex@example.com' and uuid = ${U(2)}::uuid`)[0].username).toBe('alex-2')
  })

  test('leaves people from an earlier sync as they are here', async () => {
    const key = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIE21jont6stL2KuNatVZ3cA47mdUK+nOto7Ke/azCqjb me@laptop'
    const r = await ready({ key })
    await run(r.cookie)
    const [alex] = await sql`select id::text, password_hash, totp_secret from users where uuid = ${U(2)}::uuid`
    expect(alex.totp_secret).not.toBeNull()
    expect(await count('ssh_keys')).toBe(1)
    await sql`update users set password_hash = 'changed here', admin = true, suspended_at = now(), email = 'moved@example.com' where id = ${alex.id}`
    await sql`delete from ssh_keys`
    const look = async () => (await sql`select password_hash, totp_secret, totp_enabled_at, admin, suspended_at, email::text, name from users where id = ${alex.id}`)[0]
    const before = await look()

    await upload(r.cookie, await dump({ person: 'Alexander', key }))
    const next = await run(r.cookie)
    expect(next.open.report.groups.users).toMatchObject({ created: 0, updated: 0, same: 2 })
    expect(await look()).toEqual(before)
    expect(await count('ssh_keys')).toBe(0)

    await sql`update ptero_imports set key_enc = null`
    await upload(r.cookie, await dump({ person: 'Someone', key }))
    await run(r.cookie)
    expect(await look()).toEqual(before)
  })

  test('never adds an SSH key to an account that was here', async () => {
    const mine = await user({ username: 'mine', password: 'my-password' })
    await sql`update users set email = 'alex@example.com' where id = ${mine.id}`
    const r = await ready({ key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIE21jont6stL2KuNatVZ3cA47mdUK+nOto7Ke/azCqjb me@laptop' })
    await run(r.cookie)
    expect(await count('ssh_keys')).toBe(0)
  })

  test('goes on after the panel restarted in the middle', async () => {
    const r = await ready()
    await sql`update ptero_imports set state = 'importing', lease_until = now() - interval '1 minute'`
    const { resumeImports } = await import('../src/lib/ptero/flow')
    expect(await resumeImports()).toBe(1)
    await settledImports()
    expect((await api('GET', '/admin/import', { cookie: r.cookie })).data.open.state).toBe('imported')
    expect(await count('servers')).toBe(2)
  })

  test('undo removes only what the import made', async () => {
    const own = await user({ username: 'own' })
    await sql`insert into locations (short, name) values ('fsn', 'Mine')`
    const r = await ready()
    await run(r.cookie)
    const steve = (await sql`select id::text from users where username = 'steve'`)[0].id
    const [n] = await sql`insert into nodes (name, fqdn, memory_mib, disk_mib) values ('Mine', 'mine.example.com', 1, 1) returning id`
    const [t] = await sql`insert into templates (game, software, name, startup) values ('x', 'x', 'x', 'x') returning id`
    await sql`insert into servers (owner_id, node_id, template_id, name, game, software, memory_mib, disk_mib, startup, image) values (${steve}, ${n.id}, ${t.id}, 'later', 'x', 'x', 1, 1, 'x', 'x')`
    expect((await api('POST', '/admin/import/undo', { cookie: r.cookie, body: {} })).status).toBe(202)
    await settledImports()
    const after = (await api('GET', '/admin/import', { cookie: r.cookie })).data
    expect(after.open).toBeNull()
    expect(after.past[0].report.undone.kept).toEqual(['steve, they own other servers'])
    expect((await sql`select username::text from users order by username`).map((x: any) => x.username)).toEqual(['boss', 'own', 'steve'])
    expect(await sql`select name from servers`).toHaveLength(1)
    expect((await sql`select name from locations`)[0].name).toBe('Mine')
    expect(await count('backup_removals')).toBe(0)
    expect(await count('ptero_snapshots')).toBe(0)
    expect((await sql`select key_enc, source_enc from ptero_imports`)[0]).toEqual({ key_enc: null, source_enc: null })
    expect(own.id).toBeTruthy()
  })

  test('finish deletes the key and what was read, and asks first while servers are on Wings', async () => {
    const r = await ready()
    await run(r.cookie)
    expect((await api('POST', '/admin/import/finish', { cookie: r.cookie, body: {} })).data.error.code).toBe('still_on_wings')
    expect((await api('POST', '/admin/import/finish?force=1', { cookie: r.cookie, body: {} })).status).toBe(200)
    expect((await sql`select key_enc, source_enc, state from ptero_imports`)[0]).toEqual({ key_enc: null, source_enc: null, state: 'finished' })
    expect(await count('ptero_snapshots')).toBe(0)
    expect(await count('servers')).toBe(2)
  })
})

describe('servers that still run on Wings', () => {
  const ran: string[] = []
  beforeEach(() => {
    ran.length = 0
    useMysql({
      async find(_h, list) {
        ran.push('find')
        return new Map(list.map((a) => [a.name, { database: true, user: true }]))
      },
      async drop() {
        ran.push('drop')
      },
      async password() {
        ran.push('password')
      },
      async change() {
        ran.push('change')
      },
    })
  })
  afterEach(() => useMysql())

  async function imported() {
    const r = await ready()
    await run(r.cookie)
    const [s] = await sql`select id::text, short_id, owner_id::text, node_id::text from servers where uuid = ${SERVER}::uuid`
    const [d] = await sql`insert into backup_destinations (name, kind) values ('Old S3', 's3') returning id::text`
    await sql`update backups set destination_id = ${d.id}, object = '{"key":"a"}'::jsonb, upload_state = 'stored' where server_id = ${s.id}`
    await sql`update server_databases set state = 'ready'`
    const [db] = await sql`select id::text from server_databases where server_id = ${s.id}`
    calls.length = 0
    return { ...r, server: s as { id: string; short_id: string; owner_id: string; node_id: string }, db: db.id as string }
  }
  const untouched = async () => {
    await clearRemovals()
    expect(ran).toEqual([])
    expect(calls).toEqual([])
    for (const t of ['database_removals', 'backup_removals', 'node_removals']) expect(await count(t)).toBe(0)
  }

  test('are only removed from the panel, and only when an admin says so', async () => {
    const i = await imported()
    const plain = await api('DELETE', `/admin/servers/${i.server.short_id}`, { cookie: i.cookie })
    expect(plain.status).toBe(409)
    expect(plain.data.error.code).toBe('still_on_wings')
    expect((await api('DELETE', `/admin/servers/${i.server.short_id}?force=1`, { cookie: i.cookie })).data).toEqual({ deleted: 1, waiting: 0 })
    expect(await count('servers')).toBe(1)
    await untouched()
  })

  test('stay on Wings when their owner is deleted', async () => {
    const i = await imported()
    const seen = await api('GET', `/admin/users/${i.server.owner_id}`, { cookie: i.cookie })
    expect(seen.data.onWings.length).toBeGreaterThan(0)
    const gone = await api('DELETE', `/admin/users/${i.server.owner_id}`, { cookie: i.cookie, body: { deleteServers: true } })
    expect(gone.status).toBe(200)
    expect(gone.data.onWings).toEqual(seen.data.onWings)
    await untouched()
  })

  test('keep the password, address and life of their databases and backups', async () => {
    const i = await imported()
    const at = `/admin/servers/${i.server.short_id}/databases/${i.db}`
    expect((await api('POST', `${at}/rotate`, { cookie: i.cookie })).status).toBe(409)
    expect((await api('PATCH', at, { cookie: i.cookie, body: { remote: '10.0.0.1' } })).status).toBe(409)
    expect((await api('DELETE', `${at}?force=1`, { cookie: i.cookie })).status).toBe(409)
    const [b] = await sql`select id::text from backups where server_id = ${i.server.id}`
    expect((await api('DELETE', `/servers/${i.server.short_id}/backups/${b.id}`, { cookie: i.cookie })).status).toBe(409)
    expect(await count('server_databases')).toBe(1)
    await untouched()
  })

  test('are told apart from the ones that moved already', async () => {
    const i = await imported()
    const say = (state: string, servers: object) => sql`insert into ptero_takeovers (node_id, import_id, token_hash, expires_at, state, servers) values (${i.server.node_id}, ${i.view.id}::uuid, 'x', now(), ${state}, ${JSON.stringify(servers)}::text::jsonb) on conflict (node_id) do update set state = excluded.state, servers = excluded.servers`
    const ids = async () => (await onWings([i.server.id])).map((s) => s.moving)
    expect(await ids()).toEqual([false])
    await sql`update nodes set token_enc = '\\x00' where id = ${i.server.node_id}`
    await say('paired', {})
    expect(await ids()).toEqual([false])
    await say('moving', { [SERVER]: { state: 'moving' } })
    expect(await ids()).toEqual([true])
    expect((await api('DELETE', `/admin/servers/${i.server.short_id}?force=1`, { cookie: i.cookie })).status).toBe(409)
    await say('partly', { [SERVER]: { state: 'failed' } })
    expect(await ids()).toEqual([false])
    await say('partly', { [SERVER]: { state: 'imperium' } })
    expect(await ids()).toEqual([])
    await say('done', {})
    expect(await ids()).toEqual([])
    expect((await api('POST', `/admin/servers/${i.server.short_id}/databases/${i.db}/rotate`, { cookie: i.cookie })).status).toBe(200)
    expect((await api('DELETE', `/admin/servers/${i.server.short_id}?force=1`, { cookie: i.cookie })).status).toBe(200)
    expect(calls.some((c) => c.method === 'DELETE' && c.path === `/api/servers/${SERVER}`)).toBe(true)
    await clearRemovals()
    expect(ran).toContain('drop')
    expect(await count('backup_removals')).toBe(1)
  })
})

describe('moving a machine', () => {
  const box = (token: string, path: string, body: object = {}) => api('POST', `/import/takeover/${path}`, { headers: { authorization: `Bearer ${token}` }, body })

  async function command() {
    const r = await ready()
    await run(r.cookie)
    const [n] = await sql`select id::text from nodes where uuid = ${NODE}::uuid`
    const made = await api('POST', `/admin/import/machines/${n.id}/takeover`, { cookie: r.cookie, body: {} })
    const token = /--token=(\S+)/.exec(made.data.takeover)![1]!
    return { ...r, node: n.id as string, token }
  }

  test('only answers to the right token and the right machine', async () => {
    const m = await command()
    expect((await box('nope', 'plan', { wingsUuid: NODE })).status).toBe(401)
    expect((await box(m.token, 'plan', { wingsUuid: U(1) })).status).toBe(409)
    expect((await sql`select token_hash from ptero_takeovers`)[0].token_hash).toBe(hash(m.token))
    const plan = await box(m.token, 'plan', { wingsUuid: NODE })
    expect(plan.data.servers.map((s: any) => s.uuid).sort()).toEqual([SERVER, OTHER])
    expect(plan.data.servers.find((s: any) => s.uuid === OTHER).suspended).toBe(true)
    expect(plan.data.backups).toEqual([{ server: SERVER, id: U(900), bytes: 1234, createdAt: Math.floor(Date.parse('2024-02-01T09:00:00Z') / 1000) }])
    expect((await sql`select token_enc from nodes where id = ${m.node}`)[0].token_enc).toBeNull()
    await sql`update ptero_takeovers set expires_at = now() - interval '1 minute'`
    expect((await box(m.token, 'plan', { wingsUuid: NODE })).status).toBe(401)
  })

  const mac = (key: string, ...parts: string[]) => createHmac('sha256', key).update(parts.join('\n')).digest('hex')
  const sha = (v: string) => createHash('sha256').update(v).digest('hex')

  function call(token: string, path: string, body: object = {}, o: { at?: number; key?: string; signedFor?: string; base?: string } = {}) {
    const [at, nonce, sent] = [String(o.at ?? Date.now()), newNonce(), JSON.stringify(body)]
    const authorization = `Imperium-Takeover ${sha(token)}.${at}.${nonce}.${mac(o.key ?? token, 'imperium takeover v1', at, nonce, 'POST', `/import/takeover/${o.signedFor ?? path}`, sha(sent))}`
    const send = async () => {
      const res = await app.request(`${o.base ?? 'http://203.0.113.9'}/api/import/takeover/${path}`, { method: 'POST', headers: { authorization, 'content-type': 'application/json' }, body: sent })
      const text = await res.text()
      const signed = res.headers.get('x-imperium-mac') === mac(token, 'imperium takeover answer v1', nonce, String(res.status), sha(text))
      return { status: res.status, data: JSON.parse(text), text, signed }
    }
    return { send, authorization }
  }

  test('pairs over http without sending the command or the key', async () => {
    const m = await command()
    expect(m.token).toStartWith('imp2_')
    const plan = await call(m.token, 'plan', { wingsUuid: NODE }).send()
    expect([plan.status, plan.signed, plan.data.servers.length]).toEqual([200, true, 2])
    const { cert } = certificate()
    const nonce = newNonce()
    const wish = { wingsUuid: NODE, apiUrl: 'https://node1.example.com:8090', version: '1.0.0', cpuThreads: 8, certificate: cert, nonce }
    for (const wrong of [{ certificate: 'x' }, { nonce: 'x' }, { apiUrl: 'http://node1.example.com:8090' }]) {
      const r = await call(m.token, 'pair', { ...wish, ...wrong }).send()
      expect([r.status, r.signed]).toEqual([422, true])
    }
    const asked = call(m.token, 'pair', wish)
    const paired = await asked.send()
    expect([paired.status, paired.signed]).toEqual([201, true])
    const key = nodeKey(m.token, nonce, paired.data.nonce)
    expect(paired.data.token).toBeUndefined()
    expect(paired.text + asked.authorization).not.toContain(key)
    expect(asked.authorization).not.toContain(m.token)
    const [n] = await sql`select token_enc, tls_cert, api_url from nodes where id = ${m.node}`
    expect(await open(new Uint8Array(n.token_enc))).toBe(key)
    expect(fingerprintOf(n.tls_cert)).toBe(fingerprintOf(cert))
    expect(n.api_url).toBe('https://node1.example.com:8090')
    const moving = await call(m.token, 'report', { state: 'moving', servers: {} }).send()
    expect([moving.status, moving.signed]).toEqual([401, true])
  })

  test('takes a signed call once, unchanged and in time', async () => {
    const m = await command()
    const plan = { wingsUuid: NODE }
    const first = call(m.token, 'plan', plan)
    expect((await first.send()).status).toBe(200)
    const again = await first.send()
    expect([again.status, again.signed]).toEqual([401, false])
    for (const bad of [call(m.token, 'plan', plan, { key: 'imp2_guessed' }), call(m.token, 'pair', plan, { signedFor: 'plan' }), call('imp2_guessed', 'plan', plan)]) {
      const r = await bad.send()
      expect([r.status, r.signed]).toEqual([401, false])
    }
    const late = await call(m.token, 'plan', plan, { at: Date.now() - 86_400_000 }).send()
    expect([late.status, late.signed, late.data.error.code]).toEqual([401, true, 'clock'])
    expect((await sql`select state from ptero_takeovers`)[0].state).toBe('checked')
  })

  test('ends a command that an older daemon showed over http', async () => {
    const m = await command()
    const show = (base: string) => app.request(`${base}/api/import/takeover/plan`, { method: 'POST', headers: { authorization: `Bearer ${m.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ wingsUuid: NODE }) })
    expect((await show('https://panel.example.com')).status).toBe(200)
    expect((await show('http://127.0.0.1:3080')).status).toBe(200)
    const r = await show('http://203.0.113.9')
    expect(r.status).toBe(422)
    expect(await r.text()).toContain('Update imperiumd')
    expect((await show('https://panel.example.com')).status).toBe(401)
    expect((await call(m.token, 'plan', { wingsUuid: NODE }).send()).status).toBe(401)
  })

  test('sends schedules only for servers that moved, blocks undo, and rolls back', async () => {
    const m = await command()
    const paired = await box(m.token, 'pair', { wingsUuid: NODE, apiUrl: 'http://node1.example.com:8090', version: '1.0.0', cpuThreads: 8 })
    expect(paired.data.nodeUuid).toBe(NODE)
    const key = `${NODE}.${paired.data.token}`
    reply('GET /api/system', { version: '1.0.0' })
    expect((await box(m.token, 'reach')).data).toEqual({ reached: true, why: null })
    await box(key, 'report', { state: 'moving', servers: { [SERVER]: { state: 'moving' } } })
    expect((await sql`select waiting_since from schedules`)[0].waiting_since).toBeNull()
    await box(key, 'report', { state: 'partly', servers: { [SERVER]: { state: 'imperium' }, [OTHER]: { state: 'failed', note: 'busy' } } })
    expect((await sql`select waiting_since from schedules`)[0].waiting_since).not.toBeNull()
    const view = (await api('GET', '/admin/import', { cookie: m.cookie })).data
    expect(view.open.machines[0].servers.map((s: any) => [s.name, s.state]).sort()).toEqual([['Creative', 'failed'], ['Survival', 'imperium']])
    expect(view.undoBlocked).toContain('Wings')
    expect((await api('POST', '/admin/import/undo', { cookie: m.cookie, body: {} })).status).toBe(409)

    await upload(m.cookie, await dump({ name: 'Changed later' }))
    await run(m.cookie)
    expect((await sql`select name from servers where uuid = ${SERVER}::uuid`)[0].name).toBe('Survival')

    const again = await api('POST', `/admin/import/machines/${m.node}/takeover`, { cookie: m.cookie, body: {} })
    expect(again.status).toBe(201)
    expect((await box(m.token, 'report', { state: 'rolled_back' })).status).toBe(401)
    expect((await box(`${NODE}.wrong`, 'report', { state: 'rolled_back' })).status).toBe(401)
    const own = (authorization: string) => api('POST', '/daemon/takeover', { headers: { authorization }, body: { state: 'partly', message: 'by its own key' } })
    expect((await own(`Bearer ${NODE}.wrong`)).status).toBe(401)
    expect((await own(`Bearer ${NODE}.${paired.data.token}`)).status).toBe(200)
    expect((await sql`select message from ptero_takeovers`)[0].message).toBe('by its own key')
    expect((await box(`${NODE}.${paired.data.token}`, 'report', { state: 'rolled_back' })).status).toBe(200)
    expect((await sql`select token_enc, api_url from nodes where id = ${m.node}`)[0]).toEqual({ token_enc: null, api_url: null })
    expect((await api('GET', '/admin/import', { cookie: m.cookie })).data.undoBlocked).toBeNull()
  })
})

describe('the command of a machine', () => {
  const box = (token: string, path: string, body: object = {}) => api('POST', `/import/takeover/${path}`, { headers: { authorization: `Bearer ${token}` }, body })

  async function paired() {
    const r = await ready()
    await run(r.cookie)
    const [n] = await sql`select id::text from nodes where uuid = ${NODE}::uuid`
    const fresh = async () => /--token=(\S+)/.exec((await api('POST', `/admin/import/machines/${n.id}/takeover`, { cookie: r.cookie, body: {} })).data.takeover)![1]!
    const token = await fresh()
    const first = await pair(token)
    expect(first.status).toBe(201)
    return { ...r, node: n.id as string, token, fresh, key: `${NODE}.${first.data.token}` }
  }
  const pair = (token: string, host = 'node1.example.com') => box(token, 'pair', { wingsUuid: NODE, apiUrl: `http://${host}:8090`, version: '1.0.0' })
  const address = async (id: string) => (await sql`select api_url from nodes where id = ${id}`)[0].api_url

  test('connects it once, with a short time to try again', async () => {
    const m = await paired()
    const told = () => sql`select user_id::text as id, count(*)::int as n from notifications where title like '%connected again' group by user_id order by user_id`
    expect(await told()).toHaveLength(0)
    expect((await pair(m.token)).status).toBe(201)
    const admins = await sql`select id::text, 1 as n from users where admin and suspended_at is null order by users.id`
    expect(admins).toHaveLength(2)
    expect(admins.map((a: { id: string }) => a.id)).toContain(m.id)
    expect([...(await told())]).toEqual([...admins])
    await sql`update nodes set paired_at = now() - interval '20 minutes' where id = ${m.node}`
    expect((await pair(m.token, 'other.example.com')).status).toBe(409)
    expect(await address(m.node)).toBe('http://node1.example.com:8090')
    expect((await pair(await m.fresh())).status).toBe(201)
  })

  test('says nothing for a machine that is connected', async () => {
    const m = await paired()
    expect((await box(m.key, 'report', { state: 'partly', servers: { [SERVER]: { state: 'imperium' }, [OTHER]: { state: 'failed', note: 'busy' } } })).status).toBe(200)
    await sql`update nodes set paired_at = now() - interval '5 hours' where id = ${m.node}`
    const before = (await sql`select state, servers, message from ptero_takeovers`)[0]
    for (const state of ['checked', 'moving', 'partly', 'done', 'failed', 'rolling_back', 'rolled_back']) {
      expect((await box(m.token, 'report', { state, servers: { [SERVER]: { state: 'wings' }, [OTHER]: { state: 'wings' } } })).status).toBe(401)
      expect((await pair(m.token, 'other.example.com')).status).toBe(409)
    }
    expect((await sql`select state, servers, message from ptero_takeovers`)[0]).toEqual(before)
    expect(await address(m.node)).toBe('http://node1.example.com:8090')
  })

  test('goes on after a failure with a new command, and goes back and starts again', async () => {
    const m = await paired()
    expect((await box(m.key, 'report', { state: 'failed', message: 'port closed' })).status).toBe(200)
    const next = await m.fresh()
    expect((await box(next, 'plan', { wingsUuid: NODE })).status).toBe(200)
    reply('GET /api/system', { version: '1.0.0' })
    expect((await box(next, 'reach')).data.reached).toBe(true)
    expect((await box(m.key, 'report', { state: 'partly', servers: { [SERVER]: { state: 'imperium' } } })).status).toBe(200)
    for (const state of ['rolling_back', 'rolled_back']) expect((await box(m.key, 'report', { state })).status).toBe(200)
    expect(await address(m.node)).toBeNull()
    expect((await box(m.key, 'report', { state: 'moving' })).status).toBe(401)
    expect((await box(next, 'report', { state: 'rolled_back' })).status).toBe(200)
    expect((await pair(await m.fresh())).status).toBe(201)
  })

  test('ends when the machine is done, and never disconnects it', async () => {
    const m = await paired()
    expect((await box(m.token, 'report', { state: 'rolled_back' })).status).toBe(401)
    expect((await box(m.token, 'report', { state: 'rolling_back' })).status).toBe(401)
    expect((await box(m.key, 'report', { state: 'done', servers: { [SERVER]: { state: 'imperium' } } })).status).toBe(200)
    for (const path of ['plan', 'pair', 'reach', 'report']) expect((await box(m.token, path, { wingsUuid: NODE, apiUrl: 'http://x.example.com', state: 'rolled_back' })).status).toBe(401)
    expect(await address(m.node)).toBe('http://node1.example.com:8090')
  })
})

describe('moving one server to another node', () => {
  test('swaps its ports when the files arrived, and keeps it when they did not', async () => {
    const r = await ready()
    await run(r.cookie)
    const [s] = await sql`select id::text, node_id::text from servers where uuid = ${SERVER}::uuid`
    const [n] = await sql`insert into nodes (name, fqdn, memory_mib, disk_mib, api_url, token_enc) values ('New', 'new.example.com', 65536, 500000, 'http://new.example.com:8090', '\\x00') returning id::text`
    const ports = (await sql`insert into allocations (node_id, ip, port) values (${n.id}, '192.0.2.20', 25566), (${n.id}, '192.0.2.20', 30000) returning id::text`).map((x: any) => x.id as string)
    const start = () => sql`insert into ptero_moves (server_id, import_id, from_node, to_node, allocations, old_allocations, was_running) values (${s.id}, ${r.view.id}::uuid, ${s.node_id}, ${n.id}, ${JSON.stringify(ports)}::text::jsonb, '[]', true) on conflict (server_id) do update set state = 'sending', started_at = now()`
    await start()
    reply(`GET /api/wings/receive/${SERVER}`, { stage: 'failed', bytes: 5, error: 'damaged' })
    expect(await followMoves()).toBe(1)
    expect((await sql`select node_id::text from servers where id = ${s.id}`)[0].node_id).toBe(s.node_id)
    expect((await sql`select state, error from ptero_moves`)[0]).toMatchObject({ state: 'failed', error: 'damaged' })
    await start()
    reply(`GET /api/wings/receive/${SERVER}`, { stage: 'done', bytes: 10 })
    expect(await followMoves()).toBe(1)
    expect((await sql`select s.node_id::text, a.port from servers s join allocations a on a.id = s.allocation_id where s.id = ${s.id}`)[0]).toEqual({ node_id: n.id, port: 25566 })
    expect(calls.some((c) => c.path === `/api/servers/${SERVER}/power` && c.node === n.id)).toBe(true)
  })
})
