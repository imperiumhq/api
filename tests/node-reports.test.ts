import { beforeEach, describe, expect, test } from 'bun:test'
import { seal, token } from '../src/lib/crypto'
import { sql } from '../src/lib/db'
import { ApiError } from '../src/lib/http'
import { syncNodes } from '../src/jobs'
import { OFFLINE_ALERT_MINS } from '../src/lib/node-sync'
import { resetLimits } from '../src/lib/ratelimit'
import { sendRevocations } from '../src/lib/sftp'
import { compactUsage } from '../src/lib/usage'
import { api, calls, reply, signIn, user, world } from './helpers'

beforeEach(() => resetLimits())

async function linked(nodeId: string, features: string[] | null = null) {
  const secret = token()
  await sql`update nodes set token_enc = ${await seal(secret)}, facts = ${features ? { features } : {}} where id = ${nodeId}`
  const [n] = await sql`select uuid::text from nodes where id = ${nodeId}`
  return { authorization: `Bearer ${n.uuid}.${secret}` }
}

const post = (path: string, headers: Record<string, string>, body: unknown) => api('POST', `/daemon/${path}`, { headers, body })
const minutesAgo = (n: number) => Math.floor(Date.now() / 1000) - n * 60

describe('usage', () => {
  test('fills Home, the usage page and the slots', async () => {
    const w = await world()
    const h = await linked(w.node)
    reply('GET /api/servers', [{ uuid: w.server.uuid, state: 'running' }])
    const r = await post('usage', h, { samples: [{ server: w.server.uuid, at: minutesAgo(1), state: 'running', cpuPct: 41.2, cpuPeak: 88, memMiB: 3120, diskMiB: 20480, rxBytes: 1000, txBytes: 500, players: 12, slots: 60 }] })
    expect(r.data).toEqual({ stored: 1, rejected: [] })
    const home = (await api('GET', '/servers?live=1', { cookie: w.cookie })).data[0]
    expect(home).toMatchObject({ power: 'running', players: 12, slots: 60, cpuPct: 41.2, memMiB: 3120 })
    const usage = (await api('GET', '/servers/smp00001/usage?range=24h', { cookie: w.cookie })).data.points
    expect(usage.filter((p: { cpu: number | null }) => p.cpu !== null)).toEqual([expect.objectContaining({ cpu: 41.2, cpuPeak: 88, players: 12, rx: 1000 })])
  })

  test('players the game did not tell stay unknown', async () => {
    const w = await world()
    const h = await linked(w.node)
    reply('GET /api/servers', [{ uuid: w.server.uuid, state: 'running' }])
    await post('usage', h, { samples: [{ server: w.server.uuid, at: minutesAgo(1), cpuPct: 1, players: null }, { server: w.server.uuid, at: minutesAgo(2), cpuPct: 1, players: -4, memMiB: 1e12 }] })
    expect((await api('GET', '/servers?live=1', { cookie: w.cookie })).data[0]).toMatchObject({ players: null, slots: null })
    expect((await sql`select players, mem_mib from usage_samples`).every((r: { players: number | null; mem_mib: number | null }) => r.players === null && r.mem_mib === null)).toBe(true)
  })

  test('minutes older than two days become hours without losing traffic or peaks', async () => {
    const w = await world()
    const old = new Date(Date.now() - 60 * 3_600_000)
    old.setUTCMinutes(0, 0, 0)
    for (let i = 0; i < 60; i++) await sql`insert into usage_samples (server_id, at, cpu_pct, cpu_peak, mem_mib, disk_mib, rx_bytes, tx_bytes, players) values (${w.server.id}, ${new Date(old.getTime() + i * 60_000)}, ${i}, ${i * 2}, 100, ${i}, 10, 5, ${i % 7})`
    await sql`insert into usage_samples (server_id, at, cpu_pct) values (${w.server.id}, now(), 5)`
    expect(await compactUsage()).toBe(1)
    expect(await compactUsage()).toBe(0)
    const rows = await sql`select at, cpu_pct, cpu_peak, mem_mib, disk_mib, rx_bytes::int as rx, tx_bytes::int as tx, players from usage_samples order by at`
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({ cpu_pct: 29.5, cpu_peak: 118, mem_mib: 100, disk_mib: 59, rx: 600, tx: 300, players: 6 })
    expect(new Date(rows[0].at).getTime()).toBe(old.getTime())
  })
})

describe('state, crashes, activity and schedules', () => {
  test('a new state shows at once', async () => {
    const w = await world()
    const h = await linked(w.node)
    reply('GET /api/servers', [{ uuid: w.server.uuid, state: 'running' }])
    const power = async () => (await api('GET', '/servers?live=1', { cookie: w.cookie })).data[0].power
    expect(await power()).toBe('running')
    expect((await post('state', h, { servers: [{ server: w.server.uuid, state: 'crashed' }, { server: w.server.uuid, state: 'dancing' }] })).data).toEqual({ stored: 1, rejected: [w.server.uuid] })
    expect(await power()).toBe('crashed')
  })

  test('the panel works out why it crashed, and a repeat does not tell twice', async () => {
    const w = await world()
    const h = await linked(w.node)
    const crash = { server: w.server.uuid, at: minutesAgo(1), exitCode: 137, oomKilled: true, reason: 'Killed', console: ['java.lang.OutOfMemoryError: Java heap space'], restarting: true }
    await post('crashes', h, { crashes: [crash] })
    await post('crashes', h, { crashes: [crash] })
    expect(await sql`select title, body from notifications`).toEqual([{ title: 'Survival SMP crashed', body: 'The server ran out of memory. It is starting again.' }])
    reply('GET /api/servers/.*/crashes', [{ at: crash.at, exit_code: 137, oom_killed: true, reason: 'Killed', console: crash.console, restarting: true }])
    expect((await api('GET', '/servers/smp00001/crashes', { cookie: w.cookie })).data).toHaveLength(1)
  })

  test('a batch of activity is stored once', async () => {
    const w = await world()
    const h = await linked(w.node)
    const body = { batch: crypto.randomUUID(), events: [{ server: w.server.uuid, event: 'sftp.write', subject: '/a', at: minutesAgo(1) }] }
    expect((await post('activity', h, body)).data).toEqual({ stored: 1, rejected: [] })
    expect((await post('activity', h, body)).data).toEqual({ stored: 0, rejected: [], repeated: true })
    expect((await sql`select 1 from activity`).length).toBe(1)
    expect((await post('activity', h, { ...body, batch: 'x' })).status).toBe(422)
  })

  test('schedule results land on the schedule', async () => {
    const w = await world()
    const h = await linked(w.node)
    await sql`insert into schedules (server_id, name, cron, daemon_id) values (${w.server.id}, 'Nightly', '0 4 * * *', 'sched-1')`
    const run = { server: w.server.uuid, schedule: 'sched-1', startedAt: minutesAgo(5), finishedAt: minutesAgo(4), ok: false, error: 'backup failed' }
    expect((await post('schedules', h, { runs: [run, run, { ...run, schedule: 'other' }, { server: 'x' }] })).data).toEqual({ stored: 1, rejected: ['x'] })
    expect((await api('GET', '/servers/smp00001/schedules', { cookie: w.cookie })).data[0]).toMatchObject({ lastOk: false, lastError: 'backup failed' })
  })
})

describe('sftp', () => {
  async function people() {
    const w = await world()
    const h = await linked(w.node, ['sftp-panel'])
    const m = await user({ username: 'mod', password: 'mod-password' })
    await sql`insert into server_members (server_id, user_id, permissions) values (${w.server.id}, ${m.id}, '{files.sftp,files.read,files.read-content}')`
    const [u] = await sql`select uuid::text from users where id = ${m.id}`
    await sql`delete from sftp_revocations`
    calls.length = 0
    return { ...w, h, m, uuid: u.uuid as string }
  }

  test('sign in with the short id or the start of the uuid, and get rights', async () => {
    const w = await people()
    for (const short of ['smp00001', w.server.uuid.slice(0, 8)]) {
      const r = await post('sftp/auth', w.h, { username: `mod.${short}`, password: 'mod-password', ip: '203.0.113.4' })
      expect(r.data).toMatchObject({ server: w.server.uuid, user: w.uuid, username: 'mod', read: true, write: false, delete: false, recheckSecs: 60 })
    }
    expect((await sql`select count(*)::int as n from activity where event = 'sftp.login' and ip = '203.0.113.4'`)[0].n).toBe(2)
    expect((await sql`select host(ip) as ip from activity where event = 'sftp.login'`).map((r: { ip: string }) => r.ip)).toEqual(['203.0.113.4', '203.0.113.4'])
  })

  test('asking for a key is not a login', async () => {
    const w = await people()
    const key = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl'
    await sql`insert into ssh_keys (user_id, name, fingerprint, public_key) values (${w.m.id}, 'laptop', 'SHA256:x', ${key})`
    expect((await post('sftp/auth', w.h, { username: 'mod.smp00001', publicKey: key, probe: true })).status).toBe(200)
    expect((await sql`select 1 from activity`).length).toBe(0)
    for (let i = 0; i < 25; i++) await post('sftp/auth', w.h, { username: 'mod.smp00001', publicKey: 'ssh-ed25519 AAAAnope', probe: true, ip: '203.0.113.4' })
    expect((await post('sftp/auth', w.h, { username: 'mod.smp00001', publicKey: key, ip: '203.0.113.4' })).status).toBe(200)
    expect((await sql`select used_at from ssh_keys`)[0].used_at).not.toBeNull()
  })

  test('one address can not lock someone else out, but is stopped itself', async () => {
    const w = await people()
    const tryIt = (ip: string, password: string) => post('sftp/auth', w.h, { username: 'mod.smp00001', password, ip })
    for (let i = 0; i < 20; i++) expect((await tryIt('203.0.113.9', 'wrong')).status).toBe(403)
    expect((await tryIt('203.0.113.9', 'mod-password')).status).toBe(429)
    expect((await tryIt('203.0.113.4', 'mod-password')).status).toBe(200)
  })

  test('a busy or suspended server says so', async () => {
    const w = await people()
    await sql`update servers set status = 'restoring'`
    expect((await post('sftp/auth', w.h, { username: 'mod.smp00001', password: 'mod-password' })).data.error.code).toBe('server_busy')
    await sql`update servers set status = 'suspended'`
    expect((await post('sftp/auth', w.h, { username: 'mod.smp00001', password: 'mod-password' })).data.error.code).toBe('suspended')
  })

  test('every change of rights reaches the node', async () => {
    const w = await people()
    const [{ uuid: owner }] = await sql`select uuid::text from users where id = ${w.owner.id}`
    const told = async () => {
      calls.length = 0
      await sendRevocations()
      return calls.flatMap((c) => (c.path === '/api/sftp/revoke' ? (c.body as { sessions: unknown[] }).sessions : []))
    }
    expect(await told()).toEqual([])
    await sql`update server_members set permissions = '{files.sftp}'`
    expect(await told()).toEqual([{ user: w.uuid, server: w.server.uuid }])
    await sql`delete from server_members`
    expect(await told()).toEqual([{ user: w.uuid, server: w.server.uuid }])
    await sql`update users set password_hash = 'x' where id = ${w.m.id}`
    expect(await told()).toEqual([{ user: w.uuid, server: null }])
    await sql`update users set suspended_at = now() where id = ${w.m.id}`
    expect(await told()).toEqual([{ user: w.uuid, server: null }])
    await sql`update users set name = 'New name' where id = ${w.owner.id}`
    expect(await told()).toEqual([])
    await sql`insert into ssh_keys (user_id, name, fingerprint, public_key) values (${w.owner.id}, 'k', 'f', 'ssh-ed25519 AAAA')`
    await sql`delete from ssh_keys`
    expect(await told()).toEqual([{ user: owner, server: null }])
    await sql`update servers set status = 'suspended'`
    expect(await told()).toEqual([{ user: null, server: w.server.uuid }])
    await sql`delete from users where id = ${w.m.id}`
    expect(await told()).toEqual([{ user: w.uuid, server: null }])
  })

  test('open sessions are checked against the rights of now', async () => {
    const w = await people()
    const ask = async () => (await post('sftp/check', w.h, { sessions: [{ user: w.uuid, server: w.server.uuid }] })).data.sessions[0]
    expect(await ask()).toMatchObject({ ok: true, read: true, write: false })
    await sql`update server_members set permissions = '{files.sftp,files.write}'`
    expect(await ask()).toMatchObject({ ok: true, read: false, write: true })
    await sql`delete from server_members`
    expect(await ask()).toEqual({ user: w.uuid, server: w.server.uuid, ok: false })
    expect((await post('sftp/check', w.h, { sessions: [{ user: 'x', server: 'y' }] })).data.sessions).toEqual([])
  })

  test('the page says when a node can not do it', async () => {
    const w = await people()
    expect((await api('GET', '/servers/smp00001/sftp', { cookie: w.cookie })).data).toMatchObject({ username: 'owner.smp00001', port: 2022, ready: true, message: null })
    await sql`update nodes set facts = ${{ features: ['backup-upload'], sftp: { enabled: true, port: 2222, fingerprint: 'SHA256:abc' } }}`
    expect((await api('GET', '/servers/smp00001/sftp', { cookie: w.cookie })).data).toMatchObject({ port: 2222, ready: false, fingerprint: 'SHA256:abc' })
    for (const [passwords, works] of [['refused', false], ['allowed', true], ['safe', true]] as const) {
      await sql`update nodes set facts = ${{ features: ['sftp-panel'], sftp: { enabled: true, passwords } }}`
      expect((await api('GET', '/servers/smp00001/sftp', { cookie: w.cookie })).data).toMatchObject({ ready: true, passwords: works })
    }
  })
})

describe('the minute sync', () => {
  test('keeps facts and features, and sends servers again when the node learns something', async () => {
    const w = await world()
    await linked(w.node)
    reply('GET /api/system', { version: '1.0.0', container_runtime: true, features: ['limits', 'suspend', 'reports'], host: { os: 'Ubuntu 24.04', kernel: '6.8', load: [1, 1, 1], memory: { total_mb: 1000, used_mb: 100 } }, sftp: { enabled: true, port: 2222 } })
    reply('GET /api/servers', [{ uuid: w.server.uuid, state: 'running' }])
    expect(await syncNodes()).toEqual({ online: 1, installed: 0 })
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(1)
    const [n] = await sql`select facts from nodes`
    expect(n.facts).toMatchObject({ features: ['limits', 'suspend', 'reports'], containerRuntime: true, host: { os: 'Ubuntu 24.04', memory: { totalMiB: 1000, usedMiB: 100 } }, sftp: { port: 2222 } })
    expect((await sql`select mem_used_mib::int as used, running from node_samples`)[0]).toEqual({ used: 100, running: 1 })
    calls.length = 0
    await syncNodes()
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['GET /api/system', 'GET /api/servers'])
  })

  test('a node that does not report is measured by the panel, with players', async () => {
    const w = await world()
    await linked(w.node)
    reply('GET /api/system', { version: '0.9.0', features: ['backup-upload'] })
    reply('GET /api/servers', [{ uuid: w.server.uuid, state: 'running', stats: { cpu_absolute: 33.3, memory_bytes: 1048576 * 512, disk_bytes: 1048576 * 100, uptime_ms: 1000, network: { rx_bytes: 100, tx_bytes: 10 } } }])
    reply('POST /api/servers/.*/query', { online: true, players: 3, max: 20 })
    await syncNodes()
    expect((await sql`select round(cpu_pct::numeric, 1)::text as cpu, mem_mib, disk_mib, rx_bytes, players from usage_samples`)[0]).toEqual({ cpu: '33.3', mem_mib: 512, disk_mib: 100, rx_bytes: null, players: 3 })
    expect((await sql`select slots from servers`)[0].slots).toBe(20)
    expect(calls.find((c) => c.path.endsWith('/query'))!.body).toEqual({ protocol: 'minecraft', port: 25565 })
  })

  test('admins hear once that a node is gone, and once that it is back', async () => {
    const w = await world()
    const boss = await user({ admin: true })
    await linked(w.node)
    await sql`update nodes set last_seen_at = now()`
    let up = false
    reply('GET /api/system', () => {
      if (!up) throw new ApiError(503, 'node_offline', 'away')
      return { version: '1' }
    })
    await syncNodes()
    expect((await sql`select 1 from notifications`).length).toBe(0)
    await sql`update nodes set offline_since = now() - make_interval(mins => ${OFFLINE_ALERT_MINS + 1})`
    await syncNodes()
    await syncNodes()
    up = true
    await syncNodes()
    await syncNodes()
    expect((await sql`select title from notifications where user_id = ${boss.id} order by id`).map((n: { title: string }) => n.title)).toEqual(['Falkenstein 1 is offline', 'Falkenstein 1 is back'])
  })

  test('an install that was cut off is not called ready', async () => {
    const w = await world()
    await linked(w.node)
    await sql`update servers set status = 'installing'`
    reply('GET /api/system', { features: ['server-status', 'reports'] })
    reply('GET /api/servers', [{ uuid: w.server.uuid, state: 'offline', install: 'interrupted' }])
    expect(await syncNodes()).toEqual({ online: 1, installed: 1 })
    expect((await sql`select status from servers`)[0].status).toBe('install_failed')
  })

  test('nodes in maintenance are still kept in sync', async () => {
    const w = await world()
    await linked(w.node)
    await sql`update nodes set maintenance = true`
    reply('GET /api/servers', [])
    expect(await syncNodes()).toEqual({ online: 1, installed: 0 })
  })
})

describe('maintenance', () => {
  test('stops new starts, not the rest', async () => {
    const w = await world()
    await sql`update nodes set maintenance = true`
    const power = (signal: string, cookie = w.cookie) => api('POST', '/servers/smp00001/power', { cookie, body: { signal } })
    expect((await power('start')).data.error).toMatchObject({ code: 'node_maintenance' })
    expect((await power('restart')).status).toBe(409)
    expect((await power('stop')).status).toBe(200)
    expect((await power('start', await signIn((await user({ admin: true })).id))).status).toBe(200)
    expect((await api('GET', '/servers/smp00001/logs', { cookie: w.cookie })).status).toBe(200)
    expect((await api('GET', '/servers/smp00001', { cookie: w.cookie })).data.maintenance).toBe(true)
  })
})
