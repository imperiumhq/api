import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { seal } from '../src/lib/crypto'
import { sql } from '../src/lib/db'
import { ApiError } from '../src/lib/http'
import { useMysql } from '../src/lib/mysql'
import { clearNodeRemovals } from '../src/lib/removal'
import { sendBroadcasts } from '../src/lib/broadcasts'
import { closeStale } from '../src/lib/stale'
import { dnsJobs } from '../src/lib/subdomains'
import { forgetLive } from '../src/lib/live'
import { cf, fakeCloudflare, names, realCloudflare } from './cloudflare-kit'
import { api, calls, reply, signIn, user, world } from './helpers'

beforeEach(() => {
  fakeCloudflare()
  useMysql({ async find() { return new Map() }, async drop() {} })
})
afterEach(() => {
  realCloudflare()
  useMysql()
  delete process.env.DOMAIN_ZONES
  delete process.env.CLOUDFLARE_TOKEN
})

const boss = async () => signIn((await user({ admin: true })).id)

describe('deleting servers', () => {
  test('a server the node does not know is still deleted', async () => {
    const w = await world()
    reply('DELETE /api/servers/.*', () => {
      throw new ApiError(404, 'daemon_error', 'server not found')
    })
    expect((await api('DELETE', '/servers/smp00001', { cookie: w.cookie })).status).toBe(204)
  })

  test('only admins can force it, and the node is cleaned up when it is back', async () => {
    const w = await world()
    let up = false
    reply('DELETE /api/servers/.*', () => {
      if (!up) throw new ApiError(503, 'node_offline', 'The node is not answering right now.')
      return null
    })
    expect((await api('DELETE', '/servers/smp00001?force=1', { cookie: w.cookie })).status).toBe(403)
    const r = await api('DELETE', '/servers/smp00001?force=1', { cookie: await boss() })
    expect(r.data).toEqual({ waiting: 1 })
    expect((await sql`select 1 from servers`).length).toBe(0)
    expect((await sql`select server_id from allocations`)[0].server_id).toBeNull()
    expect(await clearNodeRemovals(w.node)).toBe(0)
    up = true
    calls.length = 0
    expect(await clearNodeRemovals(w.node)).toBe(1)
    expect(calls).toMatchObject([{ method: 'DELETE', path: `/api/servers/${w.server.uuid}` }])
    expect((await sql`select 1 from node_removals`).length).toBe(0)
  })

  test('says what goes with it, and locked backups have to be agreed to', async () => {
    const w = await world()
    const [old] = await sql`insert into nodes (name, fqdn, memory_mib, disk_mib, api_url) values ('Old node', 'old.example.com', 1, 1, 'http://old') returning id::text`
    const [d] = await sql`insert into backup_destinations (name, kind) values ('Offsite', 's3') returning id::text`
    await sql`insert into backups (server_id, node_id, name, bytes, ok, locked, completed_at) values (${w.server.id}, ${w.node}, 'a', 100, true, false, now()), (${w.server.id}, ${old.id}, 'b', 100, true, true, now()), (${w.server.id}, ${w.node}, 'c', null, false, false, now())`
    await sql`insert into backups (server_id, node_id, name, bytes, ok, completed_at, on_node, destination_id, via, upload_state, object) values (${w.server.id}, ${w.node}, 'd', 100, true, now(), false, ${d.id}, 'panel', 'stored', ${{ key: 'k', bucket: 'b', endpoint: 'e' }})`
    const losses = await api('GET', '/servers/smp00001/losses', { cookie: w.cookie })
    const [n] = await sql`select name from nodes where id = ${w.node}`
    expect(losses.data).toEqual({
      server: { id: 'smp00001', name: 'Survival SMP' },
      splits: [],
      databases: 0,
      addresses: [],
      backups: { count: 3, locked: 1, nodes: [{ name: n.name, count: 1, bytes: 100 }, { name: 'Old node', count: 1, bytes: 100 }], storages: [{ name: 'Offsite', count: 1, bytes: 100 }] },
    })
    const cookie = await boss()
    expect((await api('GET', '/admin/servers/losses?ids=smp00001,none', { cookie })).data.items).toEqual([losses.data])
    expect((await api('GET', '/admin/servers/losses', { cookie })).status).toBe(422)

    const no = await api('DELETE', '/servers/smp00001', { cookie: w.cookie })
    expect([no.status, no.data.error.code]).toEqual([409, 'locked_backups'])
    expect((await api('DELETE', '/admin/servers/smp00001?force=1', { cookie })).data.error.code).toBe('locked_backups')
    expect(calls).toHaveLength(0)

    reply('DELETE /api/servers/.*', (c: { node: string }) => {
      if (c.node === old.id) throw new ApiError(503, 'node_offline', 'away')
      return null
    })
    expect((await api('DELETE', '/servers/smp00001?locked=1', { cookie: w.cookie })).data).toEqual({ waiting: 1 })
    expect(calls.slice(0, 2).map((c) => [c.node, c.method])).toEqual([[w.node, 'DELETE'], [old.id, 'DELETE']])
    expect(await sql`select node_id::text, uuid::text from node_removals`).toEqual([{ node_id: old.id, uuid: w.server.uuid }])
    expect(await sql`select destination_id::text as d from backup_removals`).toEqual([{ d: d.id }])
  })

  test('its databases and DNS records are queued with it', async () => {
    const w = await world()
    process.env.DOMAIN_ZONES = 'imperium.gg'
    process.env.CLOUDFLARE_TOKEN = 'token'
    await api('PUT', '/servers/smp00001/network/subdomain', { cookie: w.cookie, body: { name: 'castle' } })
    expect(cf.records.size).toBe(2)
    const [h] = await sql`insert into database_hosts (name, host, username, password_enc) values ('a', 'db.example.com', 'root', ${await seal('x')}) returning id`
    await sql`insert into server_databases (server_id, host_id, name, username, password_enc, state) values (${w.server.id}, ${h.id}, 's1_a', 'u1_a', ${await seal('x')}, 'ready')`
    useMysql({
      async find() {
        throw new ApiError(503, 'database_host_offline', 'away')
      },
    })
    await api('DELETE', '/servers/smp00001', { cookie: w.cookie })
    expect((await sql`select name from database_removals`)[0].name).toBe('s1_a')
    expect((await sql`select 1 from dns_removals`).length).toBe(2)
    expect(await dnsJobs()).toMatchObject({ removed: 2 })
    expect(cf.records.size).toBe(0)
  })
})

describe('subdomains', () => {
  test('are only offered with a zone and a token, and follow the game port', async () => {
    const w = await world()
    process.env.DOMAIN_ZONES = 'imperium.gg'
    expect((await api('GET', '/servers/smp00001/network', { cookie: w.cookie })).data.zones).toEqual([])
    expect((await api('PUT', '/servers/smp00001/network/subdomain', { cookie: w.cookie, body: { name: 'castle' } })).status).toBe(422)
    process.env.CLOUDFLARE_TOKEN = 'token'
    const r = await api('PUT', '/servers/smp00001/network/subdomain', { cookie: w.cookie, body: { name: 'castle' } })
    expect(r.data.subdomain).toMatchObject({ address: 'castle.imperium.gg', state: 'live', error: null })
    expect(names()).toEqual(['CNAME castle.imperium.gg fsn1.example.com', 'SRV _minecraft._tcp.castle.imperium.gg 0 5 25565 fsn1.example.com'])
    await sql`update allocations set ip = '45.137.98.20', port = 25999`
    expect(await dnsJobs()).toMatchObject({ changed: 1, live: 1 })
    expect(names()).toEqual(['A castle.imperium.gg 45.137.98.20', 'SRV _minecraft._tcp.castle.imperium.gg 0 5 25999 castle.imperium.gg'])
    expect(await dnsJobs()).toEqual({ changed: 0, live: 0, removed: 0 })
  })

  test('a refused token is shown and tried again later', async () => {
    const w = await world()
    process.env.DOMAIN_ZONES = 'imperium.gg'
    process.env.CLOUDFLARE_TOKEN = 'token'
    cf.fail = { status: 403 }
    const r = await api('PUT', '/servers/smp00001/network/subdomain', { cookie: w.cookie, body: { name: 'castle' } })
    expect(r.data.subdomain).toMatchObject({ state: 'failed' })
    expect(r.data.subdomain.error).toContain('refused the token')
    cf.fail = null
    expect((await dnsJobs()).live).toBe(0)
    await sql`update subdomains set next_at = now()`
    expect((await dnsJobs()).live).toBe(1)
  })
})

describe('timed messages', () => {
  test('are sent while the server runs, in the words of the game', async () => {
    const w = await world()
    const put = (broadcasts: unknown[]) => api('PUT', '/servers/smp00001/broadcasts', { cookie: w.cookie, body: { broadcasts } })
    await put([{ message: 'Vote for us', everyMins: 30 }, { message: 'Off', everyMins: 30, enabled: false }])
    reply('GET /api/servers', [{ uuid: w.server.uuid, state: 'running' }])
    expect(await sendBroadcasts()).toEqual({ sent: 0, waiting: 0 })
    await sql`update broadcasts set last_sent_at = now() - interval '31 minutes'`
    await put([{ message: 'Vote for us', everyMins: 30 }, { message: 'Off', everyMins: 30, enabled: false }])
    expect(await sendBroadcasts()).toEqual({ sent: 1, waiting: 0 })
    expect(calls.find((c) => c.path.endsWith('/commands'))!.body).toEqual({ commands: ['say Vote for us'] })
    expect(await sendBroadcasts()).toEqual({ sent: 0, waiting: 0 })
  })

  test('a server that is off gets nothing, one on a silent node waits', async () => {
    const w = await world()
    await sql`insert into broadcasts (server_id, message, every_mins, last_sent_at) values (${w.server.id}, 'Hi', 5, now() - interval '6 minutes')`
    reply('GET /api/servers', () => {
      throw new ApiError(503, 'node_offline', 'away')
    })
    expect(await sendBroadcasts()).toEqual({ sent: 0, waiting: 1 })
    forgetLive()
    reply('GET /api/servers', [{ uuid: w.server.uuid, state: 'offline' }])
    expect(await sendBroadcasts()).toEqual({ sent: 0, waiting: 0 })
    expect(calls.some((c) => c.path.endsWith('/commands'))).toBe(false)
  })
})

test('imports and deploys a restart cut off are closed, live ones stay', async () => {
  const w = await world()
  await sql`insert into imports (server_id, source_url, status, started_at) values (${w.server.id}, 'https://a', 'running', now() - interval '1 hour')`
  await sql`insert into imports (server_id, source_url, status, started_at, beat_at) values (${w.server.id}, 'https://b', 'running', now() - interval '1 hour', now())`
  const [g] = await sql`insert into git_repos (server_id, name, repository, webhook_secret_enc) values (${w.server.id}, 'a', 'a/b', ${await seal('x')}) returning id`
  await sql`insert into git_deploys (repo_id, commit_sha, trigger, status, started_at) values (${g.id}, '', 'manual', 'queued', now() - interval '1 hour')`
  expect(await closeStale()).toEqual({ imports: 1, deploys: 1 })
  expect((await sql`select status from imports order by id`).map((r: { status: string }) => r.status)).toEqual(['failed', 'running'])
})
