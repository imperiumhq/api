import { expect, test } from 'bun:test'
import { ApiError } from '../src/lib/http'
import { open } from '../src/lib/crypto'
import { sql } from '../src/lib/db'
import { api, calls, reply, signIn, user, world } from './helpers'

async function boss() {
  const u = await user({ username: 'boss', admin: true })
  return { ...u, cookie: await signIn(u.id) }
}

async function secondNode(memory = 65536) {
  const [n] = await sql`insert into nodes (name, fqdn, memory_mib, disk_mib, api_url, token_enc) values ('Helsinki 1', 'hel1.example.com', ${memory}, 1048576, 'http://hel1:8080', ${new Uint8Array(28)}) returning id::text`
  return n.id as string
}

test('server list searches by name, owner and node', async () => {
  const w = await world()
  const a = await boss()
  const r = await api('GET', '/admin/servers', { cookie: a.cookie })
  expect(r.data.items[0]).toMatchObject({ id: 'smp00001', name: 'Survival SMP', owner: { username: 'owner' }, node: { name: 'Falkenstein 1' }, address: '10.0.0.1:25565', limits: { memoryMiB: 8192 } })
  expect((await api('GET', '/admin/servers?q=owner', { cookie: a.cookie })).data.items).toHaveLength(1)
  expect((await api('GET', '/admin/servers?q=falken', { cookie: a.cookie })).data.items).toHaveLength(1)
  expect((await api('GET', '/admin/servers?q=nothing', { cookie: a.cookie })).data.items).toHaveLength(0)
  expect((await api('GET', `/admin/servers?node=${w.node}&status=active`, { cookie: a.cookie })).data.items).toHaveLength(1)
  expect((await api('GET', '/admin/servers?status=weird', { cookie: a.cookie })).status).toBe(422)
})

test('changing limits pushes the full spec to the daemon', async () => {
  const w = await world()
  const a = await boss()
  const r = await api('PATCH', '/admin/servers/smp00001', { cookie: a.cookie, body: { name: 'Big SMP', limits: { memoryMiB: 12288, cpuPct: 400 } } })
  expect(r.status).toBe(200)
  expect(r.data).toMatchObject({ name: 'Big SMP', limits: { memoryMiB: 12288, cpuPct: 400 }, synced: true })
  const put = calls.find((c) => c.method === 'PUT')!
  expect(put.path).toBe(`/api/servers/${w.server.uuid}`)
  expect(put.body).toMatchObject({ uuid: w.server.uuid, name: 'Big SMP', image: 'ghcr.io/imperiumhq/java:21', limits: { memory_mb: 12288, cpu_percent: 400, disk_mb: 51200 }, ports: [{ ip: '10.0.0.1', port: 25565 }] })
  expect((put.body as Record<string, unknown>).suspended).toBe(false)
  const [log] = await sql`select before, after from audit_log where action = 'servers.update'`
  expect(log.before.memory_mib).toBe(8192)
  expect(log.after.memory_mib).toBe(12288)
  expect((await api('PATCH', '/admin/servers/smp00001', { cookie: a.cookie, body: { limits: { memoryMiB: 10_000_000 } } })).status).toBe(409)
  expect((await api('PATCH', '/admin/servers/smp00001', { cookie: a.cookie, body: { limits: { ram: 1 } } })).status).toBe(422)
  expect((await api('PATCH', '/admin/servers/nope', { cookie: a.cookie, body: {} })).status).toBe(404)
})

test('owner changes do not touch the daemon', async () => {
  await world()
  const a = await boss()
  const other = await user({ username: 'other' })
  const r = await api('PATCH', '/admin/servers/smp00001', { cookie: a.cookie, body: { ownerId: other.id } })
  expect(r.data.owner.username).toBe('other')
  expect(calls).toHaveLength(0)
})

test('a node that is down leaves the change saved but unsynced', async () => {
  await world()
  const a = await boss()
  reply('PUT /api/servers/.*', () => {
    throw new ApiError(503, 'node_offline', 'The node is not answering right now.')
  })
  const r = await api('PATCH', '/admin/servers/smp00001', { cookie: a.cookie, body: { limits: { diskMiB: 60000 } } })
  expect(r.status).toBe(200)
  expect(r.data.synced).toBe(false)
  expect(r.data.limits.diskMiB).toBe(60000)
})

test('suspending kills the server and unsuspending brings it back', async () => {
  const w = await world()
  const a = await boss()
  const s = await api('POST', '/admin/servers/smp00001/suspend', { cookie: a.cookie, body: { reason: 'Unpaid' } })
  expect(s.status).toBe(200)
  expect(s.data.status).toBe('suspended')
  expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([`POST /api/servers/${w.server.uuid}/power`, `PUT /api/servers/${w.server.uuid}`])
  expect(calls[0].body).toEqual({ action: 'kill' })
  expect(calls[1].body).toMatchObject({ suspended: true, crash: { restart: false } })
  expect(s.data.suspended).toMatchObject({ reason: 'Unpaid', from: null })
  expect((await api('POST', '/admin/servers/smp00001/suspend', { cookie: a.cookie, body: {} })).status).toBe(409)
  const u = await api('POST', '/admin/servers/smp00001/suspend', { cookie: a.cookie, body: { suspended: false } })
  expect(u.data.status).toBeNull()
  const [act] = await sql`select properties from activity where event = 'server.suspended'`
  expect(act.properties).toEqual({ reason: 'Unpaid' })
})

test('transfers mint a token on the target and start on the source', async () => {
  const w = await world()
  const a = await boss()
  const target = await secondNode()
  expect((await api('POST', '/admin/servers/smp00001/transfer', { cookie: a.cookie, body: { node: target } })).data.error.message).toContain('no free allocations')
  await sql`insert into allocations (node_id, ip, port) values (${target}, '10.0.1.1', 25570), (${target}, '10.0.1.1', 25565)`
  reply('POST /api/transfers/token', { token: 'transfer-token', expires_at: 1 })
  const r = await api('POST', '/admin/servers/smp00001/transfer', { cookie: a.cookie, body: { node: target } })
  expect(r.status).toBe(202)
  expect(r.data.allocation.port).toBe(25565)
  expect(calls[0]).toMatchObject({ node: target, method: 'POST', path: '/api/transfers/token', body: { server: w.server.uuid } })
  expect(calls[1]).toMatchObject({ node: w.node, method: 'POST', path: `/api/servers/${w.server.uuid}/transfer`, body: { url: 'http://hel1:8080', token: 'transfer-token', delete_after: true } })
  const [s] = await sql`select status from servers where id = ${w.server.id}`
  expect(s.status).toBe('transferring')
  expect((await api('POST', '/admin/servers/smp00001/transfer', { cookie: a.cookie, body: { node: target } })).status).toBe(409)
})

test('transfers refuse full nodes and roll back when the source fails', async () => {
  const w = await world()
  const a = await boss()
  const small = await secondNode(4096)
  await sql`insert into allocations (node_id, ip, port) values (${small}, '10.0.1.1', 25565)`
  const full = await api('POST', '/admin/servers/smp00001/transfer', { cookie: a.cookie, body: { node: small } })
  expect(full.status).toBe(409)
  expect(full.data.error.message).toContain('memory')
  expect((await api('POST', '/admin/servers/smp00001/transfer', { cookie: a.cookie, body: { node: w.node } })).status).toBe(422)
  await sql`update nodes set memory_mib = 65536 where id = ${small}`
  reply('POST /api/transfers/token', { token: 't' })
  reply('POST /api/servers/.*/transfer', () => {
    throw new ApiError(502, 'daemon_error', 'disk full')
  })
  const r = await api('POST', '/admin/servers/smp00001/transfer', { cookie: a.cookie, body: { node: small } })
  expect(r.status).toBe(502)
  const [s] = await sql`select status from servers where id = ${w.server.id}`
  expect(s.status).toBeNull()
  const [t] = await sql`select ok, error from server_transfers`
  expect(t).toEqual({ ok: false, error: 'disk full' })
})

test('nodes can be created, edited and read with daemon info', async () => {
  const a = await boss()
  const [loc] = await sql`insert into locations (short, name) values ('hel', 'Helsinki') returning id::text`
  const c = await api('POST', '/admin/nodes', { cookie: a.cookie, body: { name: 'Helsinki 2', fqdn: 'hel2.example.com', locationId: loc.id, memoryMiB: 32768, diskMiB: 500000, memoryOver: 10, public: false } })
  expect(c.status).toBe(201)
  expect(c.data).toMatchObject({ name: 'Helsinki 2', status: 'unlinked', public: false, memoryOver: 10, location: { short: 'hel' } })
  expect((await api('POST', '/admin/nodes', { cookie: a.cookie, body: { name: 'Helsinki 2', fqdn: 'x.example.com', memoryMiB: 1, diskMiB: 1 } })).status).toBe(409)
  expect((await api('POST', '/admin/nodes', { cookie: a.cookie, body: { name: 'Bad', fqdn: 'not a host', memoryMiB: 1, diskMiB: 1 } })).data.error.field).toBe('fqdn')
  const offline = await api('GET', `/admin/nodes/${c.data.id}`, { cookie: a.cookie })
  expect(offline.data.system).toBeNull()
  expect(calls).toHaveLength(0)
  await sql`update nodes set api_url = 'http://hel2:8080', token_enc = ${new Uint8Array(28)} where id = ${c.data.id}`
  reply('GET /api/system', { version: '0.4.2', servers: 0, container_runtime: true })
  const online = await api('GET', `/admin/nodes/${c.data.id}`, { cookie: a.cookie })
  expect(online.data).toMatchObject({ status: 'online', system: { version: '0.4.2' } })
  reply('GET /api/system', () => {
    throw new ApiError(503, 'node_offline', 'The node is not answering right now.')
  })
  expect((await api('GET', `/admin/nodes/${c.data.id}`, { cookie: a.cookie })).data.status).toBe('offline')
  const p = await api('PATCH', `/admin/nodes/${c.data.id}`, { cookie: a.cookie, body: { maintenance: true, memoryMiB: 65536, locationId: null } })
  expect(p.data).toMatchObject({ maintenance: true, status: 'maintenance', memoryMiB: 65536, location: null })
  const [log] = await sql`select action from audit_log order by id desc limit 1`
  expect(log.action).toBe('nodes.maintenance_on')
  const list = await api('GET', '/admin/nodes', { cookie: a.cookie })
  expect(list.data).toHaveLength(1)
  expect((await api('GET', '/admin/nodes/99', { cookie: a.cookie })).status).toBe(404)
})

test('enrol tokens are stored hashed and come with an install command', async () => {
  const a = await boss()
  process.env.PANEL_URL = 'https://panel.example.com'
  try {
    const r = await api('POST', '/admin/nodes/enrol-token', { cookie: a.cookie, body: {} })
    expect(r.status).toBe(201)
    expect(r.data.command).toBe(`curl -fsSL https://rcon.sh | sudo sh -s -- --token=${r.data.token} --panel=https://panel.example.com`)
    const [t] = await sql`select token_hash, expires_at from node_enrol_tokens`
    expect(t.token_hash).not.toBe(r.data.token)
    const mins = (new Date(t.expires_at).getTime() - Date.now()) / 60000
    expect(mins).toBeGreaterThan(58)
    expect(mins).toBeLessThan(61)
    const [log] = await sql`select after from audit_log where action = 'nodes.enrol_token'`
    expect(JSON.stringify(log.after)).not.toContain(r.data.token)
  } finally {
    delete process.env.PANEL_URL
  }
})

test('allocations are added from ranges, skip duplicates and only free ones delete', async () => {
  const w = await world()
  const a = await boss()
  const r = await api('POST', `/admin/nodes/${w.node}/allocations`, { cookie: a.cookie, body: { ip: '10.0.0.1', ports: '25565-25570, 27015', alias: 'play.example.com' } })
  expect(r.status).toBe(201)
  expect(r.data).toEqual({ added: 6, skipped: 1 })
  expect((await api('POST', `/admin/nodes/${w.node}/allocations`, { cookie: a.cookie, body: { ip: 'nope', ports: '1' } })).data.error.field).toBe('ip')
  expect((await api('POST', `/admin/nodes/${w.node}/allocations`, { cookie: a.cookie, body: { ip: '10.0.0.1', ports: '80' } })).status).toBe(422)
  expect((await api('POST', `/admin/nodes/${w.node}/allocations`, { cookie: a.cookie, body: { ip: '10.0.0.1', ports: '30000-40000' } })).status).toBe(422)
  expect((await api('DELETE', `/admin/nodes/${w.node}/allocations/${w.allocation}`, { cookie: a.cookie })).status).toBe(409)
  const [free] = await sql`select id::text from allocations where port = 27015`
  expect((await api('DELETE', `/admin/nodes/${w.node}/allocations/${free.id}`, { cookie: a.cookie })).status).toBe(204)
  const node = await api('GET', `/admin/nodes/${w.node}`, { cookie: a.cookie })
  expect(node.data.allocations).toEqual({ total: 6, used: 1 })
  expect(node.data.allocationList.find((x: { port: number }) => x.port === 25565).server.id).toBe('smp00001')
})

test('locations are replaced as a list but not removed while nodes use them', async () => {
  await world()
  const a = await boss()
  const start = await api('GET', '/admin/locations', { cookie: a.cookie })
  expect(start.data).toEqual([{ id: '1', short: 'fsn', name: 'Falkenstein', country: '', note: '', nodes: 1 }])
  expect((await api('PUT', '/admin/locations', { cookie: a.cookie, body: { locations: [] } })).status).toBe(409)
  const r = await api('PUT', '/admin/locations', { cookie: a.cookie, body: { locations: [{ id: '1', short: 'fsn', name: 'Falkenstein', country: 'Germany' }, { short: 'hel', name: 'Helsinki', country: 'Finland' }] } })
  expect(r.status).toBe(200)
  expect(r.data.map((l: { short: string }) => l.short)).toEqual(['fsn', 'hel'])
  const swap = await api('PUT', '/admin/locations', { cookie: a.cookie, body: { locations: [{ id: '1', short: 'hel', name: 'Falkenstein' }] } })
  expect(swap.status).toBe(200)
  expect(swap.data).toHaveLength(1)
  expect((await api('PUT', '/admin/locations', { cookie: a.cookie, body: { locations: [{ short: 'a', name: 'A' }, { short: 'a', name: 'B' }, { id: '1', short: 'x', name: 'x' }] } })).status).toBe(422)
})

const paperEgg = {
  _comment: 'DO NOT EDIT: FILE GENERATED AUTOMATICALLY BY PTERODACTYL PANEL - PTERODACTYL.IO',
  meta: { version: 'PTDL_v2', update_url: null },
  exported_at: '2024-06-01T00:00:00+00:00',
  name: 'Paper',
  author: 'parker@pterodactyl.io',
  description: 'High performance Spigot fork that aims to fix gameplay and mechanics inconsistencies.',
  features: ['eula', 'java_version', 'pid_limit'],
  docker_images: { 'Java 21': 'ghcr.io/pterodactyl/yolks:java_21', 'Java 17': 'ghcr.io/pterodactyl/yolks:java_17' },
  file_denylist: [],
  startup: 'java -Xms128M -XX:MaxRAMPercentage=95.0 -Dterminal.jline=false -Dterminal.ansi=true -jar {{SERVER_JARFILE}}',
  config: {
    files: '{\r\n    "server.properties": {\r\n        "parser": "properties",\r\n        "find": {\r\n            "server-ip": "0.0.0.0",\r\n            "server-port": "{{server.build.default.port}}",\r\n            "query.port": "{{server.build.default.port}}"\r\n        }\r\n    }\r\n}',
    startup: '{\r\n    "done": ")! For help, type "\r\n}',
    logs: '{}',
    stop: 'stop',
  },
  scripts: { installation: { script: '#!/bin/ash\r\n# Paper Installation Script\r\ncd /mnt/server\r\necho done', container: 'ghcr.io/pterodactyl/installers:alpine', entrypoint: 'ash' } },
  variables: [
    { name: 'Minecraft Version', description: 'The version of minecraft to download.', env_variable: 'MINECRAFT_VERSION', default_value: 'latest', user_viewable: true, user_editable: true, rules: 'nullable|string|max:20', field_type: 'text' },
    { name: 'Server Jar File', description: 'The name of the server jarfile to run the server with.', env_variable: 'SERVER_JARFILE', default_value: 'server.jar', user_viewable: true, user_editable: true, rules: 'required|regex:/^([\\w\\d._-]+)(\\.jar)$/', field_type: 'text' },
    { name: 'Build Number', description: 'The build number for the paper release.', env_variable: 'BUILD_NUMBER', default_value: 'latest', user_viewable: true, user_editable: false, rules: ['required', 'string', 'max:20'], field_type: 'text' },
  ],
}

test('a real-shaped PTDL_v2 egg imports into a template with variables', async () => {
  const a = await boss()
  const r = await api('POST', '/admin/templates/import', { cookie: a.cookie, body: paperEgg })
  expect(r.status).toBe(201)
  expect(r.data).toMatchObject({
    game: 'minecraft',
    software: 'paper',
    name: 'Paper',
    author: 'parker@pterodactyl.io',
    imported: true,
    stop: 'stop',
    startup: paperEgg.startup,
    features: ['eula', 'java_version', 'pid_limit'],
    installImage: 'ghcr.io/pterodactyl/installers:alpine',
    installEntrypoint: 'ash',
    configStartup: { done: ')! For help, type ' },
    configLogs: {},
  })
  expect(r.data.images).toHaveLength(2)
  expect(r.data.images).toContainEqual({ label: 'Java 21', image: 'ghcr.io/pterodactyl/yolks:java_21' })
  expect(r.data.configFiles['server.properties'].find['server-port']).toBe('{{server.build.default.port}}')
  expect(r.data.installScript).not.toContain('\r')
  expect(r.data.variables).toHaveLength(3)
  expect(r.data.variables[2]).toEqual({ env: 'BUILD_NUMBER', name: 'Build Number', description: 'The build number for the paper release.', defaultValue: 'latest', rules: 'required|string|max:20', userViewable: true, userEditable: false })
  const [src] = await sql`select source from templates where id = ${r.data.id}`
  expect(src.source.meta.version).toBe('PTDL_v2')
  expect((await api('POST', '/admin/templates/import', { cookie: a.cookie, body: paperEgg })).status).toBe(409)
  const again = await api('POST', '/admin/templates/import', { cookie: a.cookie, body: { egg: { ...paperEgg, variables: paperEgg.variables.slice(0, 1) }, replace: r.data.id } })
  expect(again.status).toBe(200)
  expect(again.data.variables).toHaveLength(1)
})

test('PTDL_v1 eggs with one image and signal stops import too', async () => {
  const a = await boss()
  const r = await api('POST', '/admin/templates/import?game=terraria&software=tshock', {
    cookie: a.cookie,
    body: { meta: { version: 'PTDL_v1' }, name: 'TShock', image: 'quay.io/parkervcp/pterodactyl-images:base_debian', startup: './TShock.Server -port {{SERVER_PORT}}', config: { stop: '^C', startup: { done: ['Server started', 'Listening'] }, files: '', logs: '{"custom": false}' }, scripts: { installation: { script: '' } }, variables: [{ name: 'Max', env_variable: 'MAX_SLOTS', default_value: 8, user_viewable: 1, user_editable: 0, rules: 'required|numeric' }] },
  })
  expect(r.status).toBe(201)
  expect(r.data).toMatchObject({ game: 'terraria', software: 'tshock', stop: '^C', installScript: null, configStartup: { done: ['Server started', 'Listening'] }, configLogs: { custom: false } })
  expect(r.data.variables[0]).toMatchObject({ env: 'MAX_SLOTS', defaultValue: '8', userViewable: true, userEditable: false })
  expect((await api('POST', '/admin/templates/import', { cookie: a.cookie, body: { name: 'x' } })).status).toBe(422)
  expect((await api('POST', '/admin/templates/import', { cookie: a.cookie, body: { meta: { version: 'PTDL_v2' }, name: 'x', startup: 'x' } })).data.error.message).toContain('no Docker images')
  expect((await api('POST', '/admin/templates/import', { cookie: a.cookie, body: { ...paperEgg, variables: [{ name: 'bad', env_variable: 'not-ok' }] } })).status).toBe(422)
})

test('eggs can be parsed by a node instead', async () => {
  const w = await world()
  const a = await boss()
  await sql`update nodes set token_enc = ${new Uint8Array(28)}, last_seen_at = now() where id = ${w.node}`
  reply('POST /api/eggs/parse', {
    name: 'Paper on a node',
    author: 'parker@pterodactyl.io',
    description: 'd',
    images: { 'Java 21': 'ghcr.io/pterodactyl/yolks:java_21' },
    startup: 'java -jar {{SERVER_JARFILE}}',
    stop: { type: 'command', value: 'stop' },
    done: [')! For help, type '],
    config_files: { 'server.properties': { parser: 'properties' } },
    logs: {},
    file_denylist: [],
    features: ['eula'],
    install: { image: 'ghcr.io/pterodactyl/installers:alpine', entrypoint: 'ash', script: 'echo hi' },
    variables: [{ name: 'Jar', description: '', env_variable: 'SERVER_JARFILE', default_value: 'server.jar', user_viewable: true, user_editable: true, rules: 'required' }],
  })
  const r = await api('POST', '/admin/templates/import?via=daemon', { cookie: a.cookie, body: { ...paperEgg, name: 'Paper on a node' } })
  expect(r.status).toBe(201)
  expect(calls[0]).toMatchObject({ node: w.node, method: 'POST', path: '/api/eggs/parse' })
  expect(r.data).toMatchObject({ name: 'Paper on a node', game: 'minecraft', software: 'paper-on-a-node', stop: 'stop', configStartup: { done: [')! For help, type '] }, installScript: 'echo hi' })
  expect(r.data.variables).toHaveLength(1)
})

test('templates are created, replaced and only deleted when unused', async () => {
  const w = await world()
  const a = await boss()
  const body = { game: 'rust', software: 'vanilla', name: 'Rust', images: [{ label: 'Rust', image: 'ghcr.io/pterodactyl/games:rust' }], startup: './RustDedicated +server.port {{SERVER_PORT}}', stop: 'quit', variables: [{ env: 'HOSTNAME', name: 'Server name', defaultValue: 'A Rust server', rules: 'required|string' }] }
  const c = await api('POST', '/admin/templates', { cookie: a.cookie, body })
  expect(c.status).toBe(201)
  expect(c.data.variables[0]).toMatchObject({ env: 'HOSTNAME', userViewable: true, userEditable: true })
  const p = await api('PUT', `/admin/templates/${c.data.id}`, { cookie: a.cookie, body: { ...body, name: 'Rust (Oxide)', variables: [] } })
  expect(p.data).toMatchObject({ name: 'Rust (Oxide)', variables: [] })
  expect((await api('POST', '/admin/templates', { cookie: a.cookie, body: { ...body, images: [] } })).data.error.field).toBe('images')
  expect((await api('POST', '/admin/templates', { cookie: a.cookie, body: { ...body, variables: [{ env: '1bad', name: 'x' }] } })).data.error.field).toBe('variables.0.env')
  const lower = await api('POST', '/admin/templates', { cookie: a.cookie, body: { ...body, name: 'Lower case', variables: [{ env: 'srv_name', name: 'Name' }] } })
  expect(lower.status).toBe(201)
  expect(lower.data.variables[0].env).toBe('srv_name')
  expect((await api('DELETE', `/admin/templates/${lower.data.id}`, { cookie: a.cookie })).status).toBe(204)
  const list = await api('GET', '/admin/templates', { cookie: a.cookie })
  expect(list.data.map((t: { name: string }) => t.name)).toEqual(['Paper', 'Rust (Oxide)'])
  expect(list.data[0].servers).toBe(1)
  const refuse = await api('DELETE', `/admin/templates/${w.template}`, { cookie: a.cookie })
  expect(refuse.status).toBe(409)
  expect(refuse.data.error.message).toContain('1 server uses Paper')
  expect((await api('DELETE', `/admin/templates/${c.data.id}`, { cookie: a.cookie })).status).toBe(204)
})

test('database hosts keep sealed passwords and refuse removing used ones', async () => {
  const w = await world()
  const a = await boss()
  expect((await api('PUT', '/admin/database-hosts', { cookie: a.cookie, body: { hosts: [{ name: 'DB', host: 'db.internal', username: 'imperium' }] } })).data.error.field).toBe('hosts.0.password')
  const r = await api('PUT', '/admin/database-hosts', { cookie: a.cookie, body: { hosts: [{ name: 'DB', host: 'db.internal', username: 'imperium', password: 'hunter22', nodeId: w.node, maxDatabases: 50 }] } })
  expect(r.status).toBe(200)
  expect(r.data[0]).toMatchObject({ name: 'DB', port: 3306, password: { set: true }, nodeId: w.node, maxDatabases: 50, databases: 0 })
  const [h] = await sql`select id::text, password_enc from database_hosts`
  expect(await open(new Uint8Array(h.password_enc))).toBe('hunter22')
  await api('PUT', '/admin/database-hosts', { cookie: a.cookie, body: { hosts: [{ id: h.id, name: 'DB 1', host: 'db.internal', username: 'imperium' }] } })
  const [h2] = await sql`select name, password_enc from database_hosts`
  expect(h2.name).toBe('DB 1')
  expect(await open(new Uint8Array(h2.password_enc))).toBe('hunter22')
  await sql`insert into server_databases (server_id, host_id, name, username, password_enc) values (${w.server.id}, ${h.id}, 's1_db', 'u1', ${new Uint8Array(1)})`
  expect((await api('PUT', '/admin/database-hosts', { cookie: a.cookie, body: { hosts: [] } })).status).toBe(409)
  const [log] = await sql`select after from audit_log where action = 'database_hosts.replace' order by id limit 1`
  expect(JSON.stringify(log.after)).not.toContain('hunter22')
})

test('backup destinations seal config and keep exactly one default', async () => {
  const a = await boss()
  const r = await api('PUT', '/admin/backup-destinations', {
    cookie: a.cookie,
    body: { destinations: [{ name: 'On the node', kind: 'local' }, { name: 'B2', kind: 'b2', config: { bucket: 'backups', region: 'eu-central-003', keyId: '003a', applicationKey: 'K003secret' }, isDefault: true }] },
  })
  expect(r.status).toBe(200)
  expect(r.data.map((d: { isDefault: boolean }) => d.isDefault)).toEqual([false, true])
  expect(r.data[1].config).toEqual({ bucket: 'backups', region: 'eu-central-003', keyId: '003a', applicationKey: { set: true } })
  expect(JSON.stringify(r.data)).not.toContain('K003secret')
  const keep = await api('PUT', '/admin/backup-destinations', { cookie: a.cookie, body: { destinations: [{ id: r.data[1].id, name: 'B2', kind: 'b2', config: { bucket: 'other', region: 'eu-central-003', keyId: '003a', applicationKey: { set: true } } }] } })
  expect(keep.data).toHaveLength(1)
  expect(keep.data[0].isDefault).toBe(true)
  const [d] = await sql`select config_enc from backup_destinations`
  expect(JSON.parse(await open(new Uint8Array(d.config_enc)))).toEqual({ bucket: 'other', region: 'eu-central-003', keyId: '003a', applicationKey: 'K003secret' })
  expect((await api('PUT', '/admin/backup-destinations', { cookie: a.cookie, body: { destinations: [{ name: 'a', kind: 'local', isDefault: true }, { name: 'b', kind: 'local', isDefault: true }] } })).status).toBe(422)
  expect((await api('PUT', '/admin/backup-destinations', { cookie: a.cookie, body: { destinations: [{ name: 'a', kind: 'ftp' }] } })).status).toBe(422)
  const [log] = await sql`select before, after from audit_log where action = 'backup_destinations.replace' order by id desc limit 1`
  expect(JSON.stringify(log)).not.toContain('K003secret')
})

test('mounts link to nodes and templates and block dangerous paths', async () => {
  const w = await world()
  const a = await boss()
  const r = await api('PUT', '/admin/mounts', { cookie: a.cookie, body: { mounts: [{ name: 'Shared maps', description: 'Worlds', source: '/srv/shared/maps', target: '/home/container/maps', nodes: [w.node], templates: [w.template] }] } })
  expect(r.status).toBe(200)
  expect(r.data[0]).toMatchObject({ name: 'Shared maps', readOnly: true, userMountable: false, nodes: [w.node], templates: [w.template] })
  expect((await api('PUT', '/admin/mounts', { cookie: a.cookie, body: { mounts: [{ name: 'x', source: '/etc/imperium/keys', target: '/home/container/x' }] } })).status).toBe(422)
  expect((await api('PUT', '/admin/mounts', { cookie: a.cookie, body: { mounts: [{ name: 'x', source: '/srv/../etc', target: '/home/container/x' }] } })).status).toBe(422)
  expect((await api('PUT', '/admin/mounts', { cookie: a.cookie, body: { mounts: [{ name: 'x', source: '/srv/x', target: '/home/container/x', nodes: ['999'] }] } })).status).toBe(422)
  const swap = await api('PUT', '/admin/mounts', { cookie: a.cookie, body: { mounts: [{ id: r.data[0].id, name: 'Maps', source: '/srv/shared/maps', target: '/home/container/maps', readOnly: false, nodes: [], templates: [w.template] }] } })
  expect(swap.data[0]).toMatchObject({ name: 'Maps', readOnly: false, nodes: [] })
  expect((await api('PUT', '/admin/mounts', { cookie: a.cookie, body: { mounts: [] } })).data).toEqual([])
})

test('a node that holds the only copy of a backup is not removed by accident', async () => {
  const w = await world()
  const a = await boss()
  const old = await secondNode()
  await sql`insert into backups (server_id, node_id, name, ok, daemon_id, completed_at) values (${w.server.id}, ${old}, 'Old', true, 'bk', now())`
  const r = await api('DELETE', `/admin/nodes/${old}`, { cookie: a.cookie })
  expect(r.status).toBe(409)
  expect(r.data.error.code).toBe('only_backups')
  expect((await api('DELETE', `/admin/nodes/${old}?force=1`, { cookie: a.cookie })).status).toBe(204)
})
