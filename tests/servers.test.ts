import { describe, expect, test } from 'bun:test'
import { sql } from '../src/lib/db'
import { forgetLive } from '../src/lib/live'
import { diagnose, share, wsPermissions } from '../src/lib/server-view'
import { api, calls, reply, signIn, user, world } from './helpers'

async function member(serverId: string, permissions: string[]) {
  const u = await user()
  await sql`insert into server_members (server_id, user_id, permissions) values (${serverId}, ${u.id}, ${sql.array(permissions, 'TEXT')})`
  return { ...u, cookie: await signIn(u.id) }
}

async function stranger() {
  const u = await user()
  return { ...u, cookie: await signIn(u.id) }
}

async function admin() {
  const u = await user({ admin: true })
  return { ...u, cookie: await signIn(u.id) }
}

describe('server list', () => {
  test('lists owned and member servers as cards', async () => {
    const w = await world()
    const r = await api('GET', '/servers', { cookie: w.cookie })
    expect(r.status).toBe(200)
    expect(r.data).toHaveLength(1)
    expect(r.data[0]).toMatchObject({ id: 'smp00001', name: 'Survival SMP', game: 'minecraft', address: '10.0.0.1:25565', node: 'Falkenstein 1', power: 'unknown', players: null, slots: null, owner: true, pinned: false, tags: [], folder: null })
    const m = await member(w.server.id, ['console.read'])
    const mr = await api('GET', '/servers', { cookie: m.cookie })
    expect(mr.data).toHaveLength(1)
    expect(mr.data[0].owner).toBe(false)
    const s = await stranger()
    expect((await api('GET', '/servers', { cookie: s.cookie })).data).toEqual([])
  })

  test('needs a sign in', async () => {
    expect((await api('GET', '/servers')).status).toBe(401)
  })

  test('uses the allocation alias for the address', async () => {
    const w = await world()
    await sql`update allocations set alias = 'play.example.com' where id = ${w.allocation}`
    const r = await api('GET', '/servers', { cookie: w.cookie })
    expect(r.data[0].address).toBe('play.example.com:25565')
  })

  test('admins see every server only with all=1', async () => {
    await world()
    const ad = await admin()
    expect((await api('GET', '/servers', { cookie: ad.cookie })).data).toHaveLength(0)
    expect((await api('GET', '/servers?all=1', { cookie: ad.cookie })).data).toHaveLength(1)
    const s = await stranger()
    expect((await api('GET', '/servers?all=1', { cookie: s.cookie })).data).toHaveLength(0)
  })

  test('live power asks the daemon, and a node that is away is not called offline', async () => {
    const w = await world()
    reply('GET /api/servers', [{ uuid: w.server.uuid, state: 'running' }])
    const r = await api('GET', '/servers?live=1', { cookie: w.cookie })
    expect(r.data[0].power).toBe('running')
    expect(r.data[0]).toMatchObject({ players: null, slots: null })
    forgetLive()
    reply('GET /api/servers', () => {
      throw new Error('down')
    })
    const r2 = await api('GET', '/servers?live=1', { cookie: w.cookie })
    expect(r2.status).toBe(200)
    expect(r2.data[0]).toMatchObject({ power: 'unknown', players: null })
  })

  test('no daemon calls without live', async () => {
    const w = await world()
    await api('GET', '/servers', { cookie: w.cookie })
    expect(calls).toHaveLength(0)
  })

  test('place sets folder, tags and pinned for the current user only', async () => {
    const w = await world()
    const r = await api('PUT', '/servers/smp00001/place', { cookie: w.cookie, body: { folder: 'Main', tags: ['smp', 'smp', 'public'], pinned: true } })
    expect(r.status).toBe(200)
    expect(r.data).toEqual({ folder: 'Main', tags: ['smp', 'public'], pinned: true })
    const list = await api('GET', '/servers', { cookie: w.cookie })
    expect(list.data[0]).toMatchObject({ folder: 'Main', tags: ['smp', 'public'], pinned: true })
    const m = await member(w.server.id, ['console.read'])
    expect((await api('GET', '/servers', { cookie: m.cookie })).data[0]).toMatchObject({ folder: null, tags: [], pinned: false })
    await api('PUT', '/servers/smp00001/place', { cookie: w.cookie, body: { folder: null, tags: [], pinned: false } })
    expect((await api('GET', '/servers', { cookie: w.cookie })).data[0]).toMatchObject({ folder: null, pinned: false })
    expect((await api('PUT', '/servers/smp00001/place', { cookie: w.cookie, body: { tags: 'x' } })).status).toBe(422)
  })
})

describe('server create', () => {
  async function setup() {
    const w = await world()
    await sql`insert into allocations (node_id, ip, port) values (${w.node}, '10.0.0.1', 25566), (${w.node}, '10.0.0.1', 25567)`
    await sql`insert into template_variables (template_id, env, name, default_value, rules, user_editable) values
      (${w.template}, 'SERVER_JARFILE', 'Jar file', 'server.jar', 'required|string|max:64|regex:/^[\\w.-]+\\.jar$/', true),
      (${w.template}, 'MAX_PLAYERS', 'Max players', '20', 'required|integer|min:1|max:500', true),
      (${w.template}, 'DIFFICULTY', 'Difficulty', 'normal', 'nullable|in:peaceful,easy,normal,hard', true),
      (${w.template}, 'SECRET', 'Secret', 'locked', 'required|string', false)`
    const ad = await admin()
    return { ...w, admin: ad }
  }

  const base = (w: { node: string; template: string }) => ({ name: 'New One', template: w.template, node: w.node, memory: 4096, disk: 10240, cpu: 200 })

  test('admins create a server and the daemon gets the spec', async () => {
    const w = await setup()
    const r = await api('POST', '/servers', { cookie: w.admin.cookie, body: { ...base(w), variables: { MAX_PLAYERS: 50, SECRET: 'mine' } } })
    expect(r.status).toBe(201)
    expect(r.data).toMatchObject({ name: 'New One', status: 'installing', address: '10.0.0.1:25566', game: 'minecraft' })
    const call = calls.find((c) => c.method === 'POST' && c.path === '/api/servers')!
    expect(call).toBeDefined()
    const spec = call.body as any
    expect(spec.image).toBe('ghcr.io/imperiumhq/java:21')
    expect(spec.env).toEqual({ SERVER_JARFILE: 'server.jar', MAX_PLAYERS: '50', DIFFICULTY: 'normal', SECRET: 'mine' })
    expect(spec.limits).toEqual({ memory_mb: 4096, cpu_percent: 200, disk_mb: 10240, swap_mb: 0, io_weight: 500, threads: null, oom_killer: false, pids: null })
    expect(spec.ports).toEqual([{ ip: '10.0.0.1', port: 25566, protocol: 'both' }])
    expect(spec.stop.method).toEqual({ type: 'command', value: 'stop' })
    const [s] = await sql`select uuid::text, status, allocation_id::text from servers where name = 'New One'`
    expect(spec.uuid).toBe(s.uuid)
    const [alloc] = await sql`select server_id::text from allocations where id = ${s.allocation_id}`
    expect(alloc.server_id).toBeTruthy()
    const vars = await sql`select count(*)::int as n from server_variables`
    expect(vars[0].n).toBe(4)
  })

  test('non-admins are refused unless creation is open', async () => {
    const w = await setup()
    const r = await api('POST', '/servers', { cookie: w.cookie, body: base(w) })
    expect(r.status).toBe(403)
    await sql`insert into panel_settings (key, value) values ('creation', '"anyone"'::jsonb)`
    const r2 = await api('POST', '/servers', { cookie: w.cookie, body: { ...base(w), variables: { SECRET: 'nope' } } })
    expect(r2.status).toBe(201)
    expect(r2.data.owner).toBe(true)
    const spec = calls.find((c) => c.path === '/api/servers')!.body as any
    expect(spec.env.SECRET).toBe('locked')
  })

  test('variables are checked against their rules', async () => {
    const w = await setup()
    const bad = async (variables: Record<string, unknown>, field: string) => {
      const r = await api('POST', '/servers', { cookie: w.admin.cookie, body: { ...base(w), variables } })
      expect(r.status).toBe(422)
      expect(r.data.error.field).toBe(field)
    }
    await bad({ MAX_PLAYERS: 'lots' }, 'variables.MAX_PLAYERS')
    await bad({ MAX_PLAYERS: 0 }, 'variables.MAX_PLAYERS')
    await bad({ MAX_PLAYERS: 501 }, 'variables.MAX_PLAYERS')
    await bad({ DIFFICULTY: 'insane' }, 'variables.DIFFICULTY')
    await bad({ SERVER_JARFILE: 'server.zip' }, 'variables.SERVER_JARFILE')
    await bad({ SERVER_JARFILE: '' }, 'variables.SERVER_JARFILE')
    const ok = await api('POST', '/servers', { cookie: w.admin.cookie, body: { ...base(w), variables: { DIFFICULTY: '' } } })
    expect(ok.status).toBe(201)
    expect(calls.filter((c) => c.path === '/api/servers')).toHaveLength(1)
  })

  test('image must be one the template offers', async () => {
    const w = await setup()
    const r = await api('POST', '/servers', { cookie: w.admin.cookie, body: { ...base(w), image: 'evil/image' } })
    expect(r.status).toBe(422)
    expect(r.data.error.field).toBe('image')
    const r2 = await api('POST', '/servers', { cookie: w.admin.cookie, body: { ...base(w), image: 'java21' } })
    expect(r2.status).toBe(201)
  })

  test('a failed daemon call rolls everything back', async () => {
    const w = await setup()
    const { ApiError } = await import('../src/lib/http')
    reply('POST /api/servers', () => {
      throw new ApiError(502, 'daemon_error', 'image pull failed')
    })
    const r = await api('POST', '/servers', { cookie: w.admin.cookie, body: base(w) })
    expect(r.status).toBe(502)
    expect(r.data.error.message).toBe('image pull failed')
    expect((await sql`select count(*)::int as n from servers`)[0].n).toBe(1)
    expect((await sql`select count(*)::int as n from allocations where server_id is null`)[0].n).toBe(2)
  })

  test('location picks the node with the most free memory', async () => {
    const w = await setup()
    const [loc] = await sql`select location_id::text from nodes where id = ${w.node}`
    const [big] = await sql`insert into nodes (location_id, name, fqdn, memory_mib, disk_mib, api_url) values (${loc.location_id}, 'Falkenstein 2', 'fsn2.example.com', 131072, 1048576, 'http://fake2') returning id::text`
    await sql`insert into nodes (location_id, name, fqdn, memory_mib, disk_mib, api_url) values (${loc.location_id}, 'Falkenstein 3', 'fsn3.example.com', 262144, 1048576, 'http://fake3')`
    await sql`insert into allocations (node_id, ip, port) values (${big.id}, '10.0.0.2', 25565)`
    const r = await api('POST', '/servers', { cookie: w.admin.cookie, body: { name: 'Placed', template: w.template, location: 'fsn', memory: 2048, disk: 1024 } })
    expect(r.status).toBe(201)
    expect(r.data.node).toBe('Falkenstein 2')
    expect(calls.find((c) => c.path === '/api/servers')!.node).toBe(big.id)
  })

  test('respects memory overallocation', async () => {
    const w = await setup()
    const r = await api('POST', '/servers', { cookie: w.admin.cookie, body: { ...base(w), memory: 60000 } })
    expect(r.status).toBe(422)
    expect(r.data.error.field).toBe('node')
    await sql`update nodes set memory_over = 50 where id = ${w.node}`
    expect((await api('POST', '/servers', { cookie: w.admin.cookie, body: { ...base(w), memory: 60000 } })).status).toBe(201)
  })

  test('no free allocation is a clear error', async () => {
    const w = await world()
    const ad = await admin()
    const r = await api('POST', '/servers', { cookie: ad.cookie, body: base(w) })
    expect(r.status).toBe(422)
    expect(r.data.error.message).toContain('no free ports')
  })

  test('required fields', async () => {
    const w = await setup()
    const r = await api('POST', '/servers', { cookie: w.admin.cookie, body: { template: w.template, node: w.node, memory: 1, disk: 1 } })
    expect(r.status).toBe(422)
    expect(r.data.error.field).toBe('name')
    const r2 = await api('POST', '/servers', { cookie: w.admin.cookie, body: { name: 'x', template: w.template, memory: 1, disk: 1 } })
    expect(r2.data.error.field).toBe('node')
  })
})

describe('one server', () => {
  test('owner gets the full server with limits and permissions', async () => {
    const w = await world()
    const r = await api('GET', '/servers/smp00001', { cookie: w.cookie })
    expect(r.status).toBe(200)
    expect(r.data).toMatchObject({ id: 'smp00001', uuid: w.server.uuid, limits: { memoryMiB: 8192, diskMiB: 51200, cpuPct: 0, backups: 0 }, autoUpdate: false, crashRestart: true, parent: null })
    expect(r.data.permissions).toContain('files.write')
  })

  test('member sees only their permissions, stranger gets 404', async () => {
    const w = await world()
    const m = await member(w.server.id, ['console.read'])
    const r = await api('GET', `/servers/${w.server.uuid}`, { cookie: m.cookie })
    expect(r.status).toBe(200)
    expect(r.data.permissions).toEqual(['console.read'])
    expect(r.data.owner).toBe(false)
    const s = await stranger()
    expect((await api('GET', '/servers/smp00001', { cookie: s.cookie })).status).toBe(404)
  })
})

describe('power and console', () => {
  test('power forwards the signal', async () => {
    const w = await world()
    reply('POST /api/servers/.*/power', { state: 'starting' })
    const r = await api('POST', '/servers/smp00001/power', { cookie: w.cookie, body: { signal: 'start' } })
    expect(r.status).toBe(200)
    expect(r.data.power).toBe('starting')
    expect(calls.at(-1)).toMatchObject({ method: 'POST', path: `/api/servers/${w.server.uuid}/power`, body: { action: 'start' } })
    const [act] = await sql`select event from activity`
    expect(act.event).toBe('server.power.start')
  })

  test('power checks the permission for each signal', async () => {
    const w = await world()
    const m = await member(w.server.id, ['console.read', 'power.start'])
    expect((await api('POST', '/servers/smp00001/power', { cookie: m.cookie, body: { signal: 'start' } })).status).toBe(200)
    expect((await api('POST', '/servers/smp00001/power', { cookie: m.cookie, body: { signal: 'kill' } })).status).toBe(403)
    expect((await api('POST', '/servers/smp00001/power', { cookie: m.cookie, body: { signal: 'explode' } })).status).toBe(422)
    const s = await stranger()
    expect((await api('POST', '/servers/smp00001/power', { cookie: s.cookie, body: { signal: 'start' } })).status).toBe(404)
  })

  test('power respects API key scopes', async () => {
    const w = await world()
    const { hash } = await import('../src/lib/crypto')
    await sql`insert into api_keys (user_id, name, prefix, secret_hash, scopes) values (${w.owner.id}, 'bot', 'imp_test', ${hash('s3cret')}, ${sql.array(['console.read', 'power.restart'], 'TEXT')})`
    const headers = { authorization: 'Bearer imp_test.s3cret' }
    expect((await api('POST', '/servers/smp00001/power', { headers, body: { signal: 'restart' } })).status).toBe(200)
    expect((await api('POST', '/servers/smp00001/power', { headers, body: { signal: 'stop' } })).status).toBe(403)
  })

  test('power waits while installing', async () => {
    const w = await world()
    await sql`update servers set status = 'installing' where id = ${w.server.id}`
    expect((await api('POST', '/servers/smp00001/power', { cookie: w.cookie, body: { signal: 'start' } })).status).toBe(409)
  })

  test('command sends one line', async () => {
    const w = await world()
    const r = await api('POST', '/servers/smp00001/command', { cookie: w.cookie, body: { command: 'say hi' } })
    expect(r.status).toBe(200)
    expect(calls.at(-1)).toMatchObject({ path: `/api/servers/${w.server.uuid}/commands`, body: { commands: ['say hi'] } })
    expect((await api('POST', '/servers/smp00001/command', { cookie: w.cookie, body: { command: 'a\nb' } })).status).toBe(422)
    const m = await member(w.server.id, ['console.read'])
    expect((await api('POST', '/servers/smp00001/command', { cookie: m.cookie, body: { command: 'op me' } })).status).toBe(403)
  })

  test('logs pass the line count', async () => {
    const w = await world()
    reply('GET /api/servers/.*/logs', { data: ['a', 'b'] })
    const r = await api('GET', '/servers/smp00001/logs?lines=50', { cookie: w.cookie })
    expect(r.data).toEqual({ lines: ['a', 'b'] })
    expect(calls.at(-1)!.query).toEqual({ size: '50' })
    expect((await api('GET', '/servers/smp00001/logs?lines=9999', { cookie: w.cookie })).status).toBe(422)
  })

  test('stats come from the daemon summary', async () => {
    const w = await world()
    reply(`GET /api/servers/${w.server.uuid}`, { state: 'running', stats: { cpu_absolute: 12.5, memory_bytes: 1048576 * 512, disk_bytes: 1048576 * 100, network: { rx_bytes: 10, tx_bytes: 20 }, uptime_ms: 65000 } })
    const r = await api('GET', '/servers/smp00001/stats', { cookie: w.cookie })
    expect(r.data).toEqual({ power: 'running', cpuPct: 12.5, memMiB: 512, diskMiB: 100, rxBytes: 10, txBytes: 20, uptimeSecs: 65, players: null })
  })

  test('query picks the protocol and port', async () => {
    const w = await world()
    reply('POST /api/servers/.*/query', { online: true, players: 3, max: 20, list: [{ name: 'Steve' }], ping: 4 })
    const r = await api('GET', '/servers/smp00001/query', { cookie: w.cookie })
    expect(r.data).toMatchObject({ protocol: 'minecraft', online: true, players: 3 })
    expect(calls.at(-1)!.body).toEqual({ protocol: 'minecraft', port: 25565 })
  })

  test('ws token returns a websocket url on the panel, not the node', async () => {
    const w = await world()
    await sql`update nodes set api_url = 'https://fsn1.example.com:8443' where id = ${w.node}`
    reply('POST /api/servers/.*/tokens', { token: 'imp1.abc.def', path: '/api/servers/x/ws?token=imp1.abc.def', expires_at: 2000000000 })
    const m = await member(w.server.id, ['console.read', 'console.send'])
    const r = await api('GET', '/servers/smp00001/ws-token', { cookie: m.cookie })
    expect(r.status).toBe(200)
    expect(r.data.url).toMatch(/^wss?:\/\/[^/]+\/api\/relay\/console\?token=[\w-]{40,}$/)
    expect(r.data.url).toEndWith(r.data.token)
    expect(JSON.stringify(r.data)).not.toContain('imp1.abc.def')
    expect(JSON.stringify(r.data)).not.toContain('fsn1')
    const body = calls.at(-1)!.body as any
    expect(body.kind).toBe('websocket')
    expect(body.permissions).toEqual(['websocket.connect', 'admin.websocket.install', 'control.console'])
  })
})

describe('crashes', () => {
  const oom = { at: 1700000000, exit_code: 137, oom_killed: false, reason: 'exited', console: ['[Server thread/ERROR]: java.lang.OutOfMemoryError: Java heap space'], restarting: true }
  const java = { at: 1700000100, exit_code: 1, oom_killed: false, reason: 'exited', console: ['java.lang.UnsupportedClassVersionError: io/papermc/paperclip/Main has been compiled by a more recent version of the Java Runtime (class file version 65.0)'], restarting: false }

  test('stores daemon crashes with diagnoses, once', async () => {
    const w = await world()
    reply('GET /api/servers/.*/crashes', [oom, java])
    const r = await api('GET', '/servers/smp00001/crashes', { cookie: w.cookie })
    expect(r.status).toBe(200)
    expect(r.data).toHaveLength(2)
    expect(r.data[0].diagnoses[0]).toMatchObject({ code: 'java_version', title: 'This version needs Java 21' })
    expect(r.data[1].diagnoses[0].code).toBe('out_of_memory')
    expect(r.data[1].exitCode).toBe(137)
    await api('GET', '/servers/smp00001/crashes', { cookie: w.cookie })
    expect((await sql`select count(*)::int as n from crash_reports`)[0].n).toBe(2)
  })

  test('offline nodes still show stored crashes', async () => {
    const w = await world()
    reply('GET /api/servers/.*/crashes', [oom])
    await api('GET', '/servers/smp00001/crashes', { cookie: w.cookie })
    const { ApiError } = await import('../src/lib/http')
    reply('GET /api/servers/.*/crashes', () => {
      throw new ApiError(503, 'node_offline', 'down')
    })
    const r = await api('GET', '/servers/smp00001/crashes', { cookie: w.cookie })
    expect(r.status).toBe(200)
    expect(r.data).toHaveLength(1)
  })

  test('diagnoses ticking entities', () => {
    const d = diagnose('minecraft', { oom_killed: false, reason: '', console: ['Description: Ticking entity', 'Entity Type: minecraft:zombie', "Entity's Exact location: 10.5, 64.0, -20.2"] })
    expect(d[0].code).toBe('ticking_entity')
    expect(d[0].title).toContain('minecraft:zombie')
    expect(d[0].title).toContain('11, 64, -20')
    expect(diagnose('rust', { oom_killed: true, reason: '', console: [] })[0].code).toBe('out_of_memory')
    expect(diagnose('minecraft', { oom_killed: false, reason: '', console: ['java.lang.OutOfMemoryError: unable to create native thread'] }).map((x) => x.code)).toEqual(['thread_limit'])
  })

  test('share uploads to mclo.gs once', async () => {
    const w = await world()
    reply('GET /api/servers/.*/crashes', [oom])
    const list = await api('GET', '/servers/smp00001/crashes', { cookie: w.cookie })
    const sent: { url: string; body: string }[] = []
    const real = share.fetch
    share.fetch = async (url, init) => {
      sent.push({ url, body: String(init.body) })
      return new Response(JSON.stringify({ success: true, id: 'abc', url: 'https://mclo.gs/abc' }))
    }
    try {
      const r = await api('POST', `/servers/smp00001/crashes/${list.data[0].id}/share`, { cookie: w.cookie })
      expect(r.status).toBe(200)
      expect(r.data.url).toBe('https://mclo.gs/abc')
      expect(sent[0].url).toBe('https://api.mclo.gs/1/log')
      expect(new URLSearchParams(sent[0].body).get('content')).toContain('OutOfMemoryError')
      await api('POST', `/servers/smp00001/crashes/${list.data[0].id}/share`, { cookie: w.cookie })
      expect(sent).toHaveLength(1)
      share.fetch = async () => new Response('{}', { status: 500 })
      await sql`update crash_reports set shared_url = null`
      expect((await api('POST', `/servers/smp00001/crashes/${list.data[0].id}/share`, { cookie: w.cookie })).status).toBe(502)
      expect((await api('POST', '/servers/smp00001/crashes/999/share', { cookie: w.cookie })).status).toBe(404)
    } finally {
      share.fetch = real
    }
  })
})

describe('prompts', () => {
  test('lists rules for the game and hides dismissed ones', async () => {
    const w = await world()
    const r = await api('GET', '/servers/smp00001/prompts', { cookie: w.cookie })
    expect(r.status).toBe(200)
    const ids = r.data.map((p: { id: string }) => p.id)
    expect(ids).toEqual(['eula', 'java', 'pidLimit'])
    expect(new RegExp(r.data[0].patterns[0], r.data[0].flags).test('You need to agree to the EULA in order to run the server')).toBe(true)
    const d = await api('POST', '/servers/smp00001/prompts/eula/dismiss', { cookie: w.cookie, body: { hours: 2 } })
    expect(d.status).toBe(200)
    expect(d.data.until).toBeTruthy()
    const r2 = await api('GET', '/servers/smp00001/prompts', { cookie: w.cookie })
    expect(r2.data.map((p: { id: string }) => p.id)).toEqual(['java', 'pidLimit'])
    await sql`update prompt_dismissals set until = now() - interval '1 minute'`
    expect((await api('GET', '/servers/smp00001/prompts', { cookie: w.cookie })).data).toHaveLength(3)
    await api('POST', '/servers/smp00001/prompts/java/dismiss', { cookie: w.cookie })
    expect((await api('GET', '/servers/smp00001/prompts', { cookie: w.cookie })).data.map((p: { id: string }) => p.id)).toEqual(['eula', 'pidLimit'])
    expect((await api('POST', '/servers/smp00001/prompts/nope/dismiss', { cookie: w.cookie })).status).toBe(404)
  })

  test('needs console.prompts', async () => {
    const w = await world()
    const m = await member(w.server.id, ['console.read'])
    expect((await api('GET', '/servers/smp00001/prompts', { cookie: m.cookie })).status).toBe(403)
  })
})

test('install output is only for people who may see the startup values', () => {
  expect(wsPermissions(['console.read'])).toEqual(['websocket.connect'])
  expect(wsPermissions(['console.read', 'startup.read'])).toContain('admin.websocket.install')
})
