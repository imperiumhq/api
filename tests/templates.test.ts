import { afterEach, expect, test } from 'bun:test'
import { join } from 'node:path'
import { eggNet } from '../src/lib/egg-net'
import { blobSha, storeIdle, syncStore } from '../src/lib/egg-store'
import { sql } from '../src/lib/db'
import { api, signIn, user, world } from './helpers'

const real = { ...eggNet }
afterEach(async () => {
  await storeIdle()
  Object.assign(eggNet, real)
})

const boss = async () => signIn((await user({ username: 'boss', admin: true })).id)
const text = (name: string) => Bun.file(join(import.meta.dir, 'fixtures/eggs', name)).text()

const base = { game: 'minecraft', software: 'paper', name: 'Paper', startup: 'java -jar server.jar', stop: 'stop', images: [{ label: 'java21', image: 'ghcr.io/imperiumhq/java:21' }] }
const variable = (env: string, over: object = {}) => ({ env, name: env, description: '', defaultValue: '1', rules: 'required', userViewable: true, userEditable: true, ...over })

test('a template saves and comes back exactly the same', async () => {
  const cookie = await boss()
  const made = await api('POST', '/admin/templates', {
    cookie,
    body: {
      ...base,
      configFiles: { 'c.yml': { parser: 'yaml', find: { 'servers.*.address': { 'regex:^a$': 'b' }, port: 1 } } },
      configStartup: { done: ['a, b', ' c '], strip_ansi: true },
      fileDenylist: ['*.sh'],
      features: ['eula', 'hytale'],
      installScript: '#!/bin/sh\necho hi\n',
      installImage: 'debian:12',
      installEntrypoint: 'bash',
      runAs: '1000:1000',
      defaults: { memoryMiB: 2048 },
      variables: [variable('srv_name'), variable('B')],
    },
  })
  expect(made.status).toBe(201)
  const { use, ...got } = (await api('GET', `/admin/templates/${made.data.id}`, { cookie })).data
  expect(use).toEqual({ servers: 0, startup: 0, images: {} })
  const again = await api('PUT', `/admin/templates/${made.data.id}`, { cookie, body: got })
  expect(again.status).toBe(200)
  const { updatedAt: _a, applied: _b, queued: _c, ...after } = again.data
  const { updatedAt: _d, ...before } = got
  expect(after).toEqual(before)
  expect((await api('GET', `/admin/templates/${made.data.id}/versions`, { cookie })).data.versions).toEqual([])
})

test('leaving out the container user, defaults and switch keeps them', async () => {
  const cookie = await boss()
  const made = await api('POST', '/admin/templates', { cookie, body: { ...base, runAs: '1000', defaults: { cpuPct: 100 } } })
  await api('PATCH', `/admin/templates/${made.data.id}`, { cookie, body: { enabled: false } })
  const r = await api('PUT', `/admin/templates/${made.data.id}`, { cookie, body: { ...base, stop: 'end' } })
  expect(r.data).toMatchObject({ stop: 'end', runAs: '1000', defaults: { cpuPct: 100 }, enabled: false })
  expect((await api('PUT', `/admin/templates/${made.data.id}`, { cookie, body: { ...base, runAs: 'root' } })).data.error.field).toBe('runAs')
})

test('renaming a variable keeps what servers have set', async () => {
  const w = await world()
  const cookie = await boss()
  await api('PUT', `/admin/templates/${w.template}`, { cookie, body: { ...base, variables: [variable('A'), variable('B')] } })
  for (const env of ['A', 'B']) await sql`insert into server_variables (server_id, variable_id, value) select ${w.server.id}::bigint, id, ${`was ${env}`} from template_variables where template_id = ${w.template} and env = ${env}`
  const r = await api('PUT', `/admin/templates/${w.template}`, { cookie, body: { ...base, variables: [{ ...variable('B'), was: 'A' }, { ...variable('A'), was: 'B' }] } })
  expect(r.status).toBe(200)
  const rows = await sql`select v.env, sv.value from server_variables sv join template_variables v on v.id = sv.variable_id where sv.server_id = ${w.server.id} order by v.env`
  expect(rows.map((x: { env: string; value: string }) => [x.env, x.value])).toEqual([['A', 'was B'], ['B', 'was A']])
})

test('saving over a change someone else made is refused', async () => {
  const w = await world()
  const cookie = await boss()
  const old = (await api('GET', `/admin/templates/${w.template}`, { cookie })).data.updatedAt
  await api('PUT', `/admin/templates/${w.template}`, { cookie, body: { ...base, stop: 'end' } })
  const r = await api('PUT', `/admin/templates/${w.template}`, { cookie, body: { ...base, updatedAt: old } })
  expect(r.status).toBe(409)
})

test('a change reaches servers, and the start command only when asked', async () => {
  const w = await world()
  const cookie = await boss()
  const quiet = await api('PUT', `/admin/templates/${w.template}`, { cookie, body: { ...base, description: 'New words' } })
  expect(quiet.data).toMatchObject({ applied: 0, queued: 0 })
  const kept = await api('PUT', `/admin/templates/${w.template}`, { cookie, body: { ...base, startup: 'java -Xmx1G -jar server.jar', stop: 'end' } })
  expect(kept.data).toMatchObject({ applied: 0, queued: 1 })
  expect((await sql`select startup, spec_dirty_at is not null as dirty from servers where id = ${w.server.id}`)[0]).toEqual({ startup: 'java -jar server.jar', dirty: true })
  await sql`update servers set startup = 'java -Xmx1G -jar server.jar' where id = ${w.server.id}`
  const given = await api('PUT', `/admin/templates/${w.template}`, { cookie, body: { ...base, startup: 'run', images: [{ label: 'java21', image: 'new:21' }], apply: true } })
  expect(given.data).toMatchObject({ applied: 1, queued: 1 })
  expect((await sql`select startup, image from servers where id = ${w.server.id}`)[0]).toEqual({ startup: 'run', image: 'new:21' })
})

test('an earlier version can be seen and brought back', async () => {
  const w = await world()
  const cookie = await boss()
  await api('PUT', `/admin/templates/${w.template}`, { cookie, body: { ...base, stop: 'end' } })
  const list = (await api('GET', `/admin/templates/${w.template}/versions`, { cookie })).data.versions
  expect(list).toHaveLength(1)
  expect(list[0]).toMatchObject({ reason: 'edit', by: 'boss', origin: null })
  const diff = await api('GET', `/admin/templates/${w.template}/versions/${list[0].id}`, { cookie })
  expect(diff.data.changes.find((x: { part: string }) => x.part === 'stop')).toEqual({ part: 'stop', before: 'end', after: 'stop' })
  expect(diff.data.lost).toEqual([])
  const [v] = await sql`insert into template_variables (template_id, env, name) values (${w.template}, 'MOTD', 'Message'), (${w.template}, 'SEED', 'Seed') returning id`
  await sql`insert into server_variables (server_id, variable_id, value) values (${w.server.id}, ${v.id}, 'Hello')`
  expect((await api('GET', `/admin/templates/${w.template}/versions/${list[0].id}`, { cookie })).data.lost).toEqual([{ env: 'MOTD', name: 'Message', servers: 1 }, { env: 'SEED', name: 'Seed', servers: 0 }])
  const back = await api('POST', `/admin/templates/${w.template}/versions/${list[0].id}/restore`, { cookie, body: {} })
  expect(back.data.stop).toBe('stop')
  expect((await api('GET', `/admin/templates/${w.template}/versions`, { cookie })).data.versions).toHaveLength(2)
})

test('a preview reads several eggs at once, says what is wrong and finds the one it updates', async () => {
  const cookie = await boss()
  const folia = await text('folia.ptdl.json')
  const first = await api('POST', '/admin/templates/import', { cookie, body: { text: folia } })
  expect(first.status).toBe(201)
  const r = await api('POST', '/admin/templates/read', { cookie, body: { items: [{ name: 'folia.yaml', text: await text('folia.plcn.json') }, { name: 'broken.json', text: '{' }, { name: 'muse.yaml', text: await text('muse.plcn.yaml') }] } })
  expect(r.status).toBe(200)
  const [a, b, m] = r.data.items
  expect(a.match).toMatchObject({ id: first.data.id, mine: [] })
  expect(a.match.changes.map((x: { part: string }) => x.part)).toContain('variables')
  expect(b).toMatchObject({ egg: null, error: 'That file is not complete JSON.' })
  expect(m.match).toBeNull()
  expect((await sql`select count(*)::int as n from templates`)[0].n).toBe(1)
  const up = await api('POST', '/admin/templates/import', { cookie, body: { egg: a.egg, replace: first.data.id, keep: ['description'] } })
  expect(up.status).toBe(200)
  expect(up.data.variables.map((v: { env: string }) => v.env)).toContain('USER_AGENT')
})

test('an export downloads as an egg', async () => {
  const cookie = await boss()
  const made = await api('POST', '/admin/templates/import', { cookie, body: { text: await text('openttd.ptdl.json') } })
  const r = await api('GET', `/admin/templates/${made.data.id}/egg`, { cookie })
  expect(r.data.meta.version).toBe('PTDL_v2')
  expect(r.data.variables.map((v: { env_variable: string }) => v.env_variable)).toContain('srv_name')
})

test('a copy has its own name and everything else', async () => {
  const w = await world()
  const cookie = await boss()
  const a = await api('POST', `/admin/templates/${w.template}/copy`, { cookie, body: {} })
  const b = await api('POST', `/admin/templates/${w.template}/copy`, { cookie, body: {} })
  expect([a.data.name, b.data.name]).toEqual(['Paper copy', 'Paper copy 2'])
  expect(a.data.startup).toBe('java -jar server.jar')
})

test('servers move to another template with their settings, and then the old one can go', async () => {
  const w = await world()
  const cookie = await boss()
  await api('PUT', `/admin/templates/${w.template}`, { cookie, body: { ...base, variables: [variable('VERSION'), variable('OLD')] } })
  await sql`insert into server_variables (server_id, variable_id, value) select ${w.server.id}::bigint, id, 'mine' from template_variables where template_id = ${w.template}`
  const to = await api('POST', '/admin/templates', { cookie, body: { ...base, software: 'purpur', name: 'Purpur', startup: 'purpur', images: [{ label: 'x', image: 'x:1' }], variables: [variable('VERSION')] } })
  expect((await api('DELETE', `/admin/templates/${w.template}`, { cookie })).status).toBe(409)
  const seen = await api('GET', `/admin/templates/${w.template}/servers`, { cookie })
  expect(seen.data.servers).toEqual([{ id: 'smp00001', name: 'Survival SMP', node: 'Falkenstein 1', owner: 'owner', ownStartup: false, busy: false }])
  const r = await api('POST', `/admin/templates/${w.template}/move`, { cookie, body: { to: to.data.id, servers: 'all' } })
  expect(r.data).toEqual({ moved: 1, skipped: [] })
  const [s] = await sql`select template_id::text, software, startup, image, spec_dirty_at is not null as dirty from servers where id = ${w.server.id}`
  expect(s).toEqual({ template_id: to.data.id, software: 'purpur', startup: 'purpur', image: 'x:1', dirty: true })
  const vars = await sql`select v.env, sv.value from server_variables sv join template_variables v on v.id = sv.variable_id where sv.server_id = ${w.server.id}`
  expect(vars.map((v: { env: string; value: string }) => [v.env, v.value])).toEqual([['VERSION', 'mine']])
  expect((await api('DELETE', `/admin/templates/${w.template}`, { cookie })).status).toBe(204)
})

test('a server that is busy stays where it is', async () => {
  const w = await world()
  const cookie = await boss()
  await sql`update servers set status = 'installing' where id = ${w.server.id}`
  const to = await api('POST', '/admin/templates', { cookie, body: { ...base, name: 'Other' } })
  expect((await api('POST', `/admin/templates/${w.template}/move`, { cookie, body: { to: to.data.id } })).data).toEqual({ moved: 0, skipped: ['Survival SMP'] })
})

test('games have names, an order and a switch', async () => {
  const w = await world()
  const cookie = await boss()
  await api('POST', '/admin/templates', { cookie, body: { ...base, game: 'scp-sl', software: 'scp-sl', name: 'SCP:SL' } })
  expect((await api('GET', '/games', { cookie: w.cookie })).data.map((g: { id: string }) => g.id)).toEqual(['minecraft', 'scp-sl'])
  await api('PUT', '/admin/games/scp-sl', { cookie, body: { name: 'SCP: Secret Laboratory' } })
  await api('PUT', '/admin/games', { cookie, body: { games: ['scp-sl', 'minecraft'] } })
  expect((await api('GET', '/templates', { cookie: w.cookie })).data.map((t: { game: string }) => t.game)).toEqual(['scp-sl', 'minecraft'])
  await api('PUT', '/admin/games/scp-sl', { cookie, body: { enabled: false } })
  expect((await api('GET', '/games', { cookie: w.cookie })).data.map((g: { id: string }) => g.id)).toEqual(['minecraft'])
  const all = (await api('GET', '/admin/games', { cookie })).data
  expect(all.find((g: { id: string }) => g.id === 'scp-sl')).toMatchObject({ name: 'SCP: Secret Laboratory', enabled: false, templates: 1 })
  expect(all.some((g: { id: string }) => g.id === 'factorio')).toBe(true)
  expect((await api('PUT', '/admin/games/Bad%20Id', { cookie, body: {} })).status).toBe(422)
})

test('people can not use a template that is turned off, admins can', async () => {
  const w = await world()
  const cookie = await boss()
  await sql`insert into panel_settings (key, value) values ('creation', '"anyone"'::jsonb)`
  await sql`insert into allocations (node_id, ip, port) values (${w.node}, '10.0.0.1', 25570)`
  await api('PATCH', `/admin/templates/${w.template}`, { cookie, body: { enabled: false } })
  const body = { name: 'Mine', template: w.template, node: w.node, memory: 1024, disk: 1024, cpu: 100 }
  expect((await api('GET', '/templates', { cookie: w.cookie })).data).toEqual([])
  expect((await api('POST', '/servers', { cookie: w.cookie, body })).data.error.field).toBe('template')
  expect((await api('POST', '/servers', { cookie, body })).status).toBe(201)
})

const C1 = '1'.repeat(40)
const C2 = '2'.repeat(40)
const json = (v: unknown, init?: ResponseInit) => new Response(JSON.stringify(v), init)

function fakeGithub(files: () => Record<string, string>, commit: () => string) {
  const asked: string[] = []
  eggNet.addresses = async () => ['203.0.113.1']
  eggNet.fetch = async (u, init) => {
    const url = new URL(String(u))
    asked.push(`${url.hostname}${url.pathname}${new Headers(init?.headers).has('authorization') ? ' with token' : ''}`)
    if (url.hostname === 'raw.githubusercontent.com') {
      const [, , , at, ...path] = url.pathname.split('/')
      const body = files()[path.join('/')]
      return at === commit() && body !== undefined ? new Response(body) : new Response('no', { status: 404 })
    }
    if (url.pathname === '/repos/some/eggs') return json({ license: { spdx_id: 'MIT' } })
    if (url.pathname === '/repos/some/eggs/commits/HEAD') return json({ sha: commit() })
    if (url.pathname.startsWith('/repos/some/eggs/git/trees/')) return json({ truncated: false, tree: Object.entries(files()).map(([path, body]) => ({ path, type: 'blob', size: body.length, sha: blobSha(new TextEncoder().encode(body)) })) })
    return json({}, { status: 404 })
  }
  return asked
}

test('the store reads a repository, installs, tells about an update and goes back', async () => {
  const cookie = await boss()
  let commit = C1
  const egg = JSON.parse(await text('folia.ptdl.json'))
  let files: Record<string, string> = { 'java/folia/egg-folia.json': JSON.stringify(egg), 'java/bad/egg-bad.json': '{}', 'README.md': 'hi' }
  const asked = fakeGithub(() => files, () => commit)
  const added = await api('POST', '/admin/store/repos', { cookie, body: { repo: 'https://github.com/some/eggs' } })
  expect(added.status).toBe(201)
  await storeIdle()
  const view = (await api('GET', '/admin/store', { cookie })).data
  expect(view.repos[0]).toMatchObject({ repo: 'some/eggs', license: 'MIT', commit: C1, eggs: 1, skipped: 1, error: null, syncing: false })
  expect((await sql`select count(*)::int as n from templates`)[0].n).toBe(0)

  const found = (await api('GET', '/admin/store/eggs?q=fol', { cookie })).data
  expect(found).toMatchObject({ total: 1, items: [{ name: 'Folia', installed: [] }] })
  const one = (await api('GET', `/admin/store/eggs/${found.items[0].id}`, { cookie })).data
  expect(one).toMatchObject({ commit: C1, license: 'MIT', link: `https://github.com/some/eggs/blob/${C1}/java/folia/egg-folia.json` })
  expect(one.reading.installScript).toContain('#!/bin/ash')
  expect((await api('POST', `/admin/store/eggs/${one.id}/install`, { cookie, body: { sha: 'x' } })).status).toBe(409)
  const made = await api('POST', `/admin/store/eggs/${one.id}/install`, { cookie, body: { sha: one.sha } })
  expect(made.status).toBe(201)
  expect((await api('GET', '/admin/store', { cookie })).data.updates).toEqual([])

  await api('PUT', `/admin/templates/${made.data.id}`, { cookie, body: { ...(await api('GET', `/admin/templates/${made.data.id}`, { cookie })).data, description: 'Ours' } })
  commit = C2
  files = { ...files, 'java/folia/egg-folia.json': JSON.stringify({ ...egg, description: 'Theirs', config: { ...egg.config, stop: 'end' } }) }
  asked.length = 0
  await api('POST', '/admin/store/sync', { cookie, body: {} })
  await storeIdle()
  expect(asked.filter((a) => a.startsWith('raw')).length).toBe(2)
  expect((await api('GET', '/admin/store', { cookie })).data.updates).toMatchObject([{ template: made.data.id, repo: 'some/eggs' }])
  const [still] = await sql`select stop, description from templates where id = ${made.data.id}`
  expect(still).toEqual({ stop: 'stop', description: 'Ours' })

  const up = (await api('GET', `/admin/templates/${made.data.id}/update`, { cookie })).data.update
  expect(up.match.mine).toEqual(['description'])
  expect(up.match.changes.map((x: { part: string }) => x.part)).toEqual(['description', 'stop'])
  const done = await api('POST', `/admin/templates/${made.data.id}/update`, { cookie, body: { sha: up.sha, keep: ['description'] } })
  expect(done.status).toBe(200)
  const now = (await api('GET', `/admin/templates/${made.data.id}`, { cookie })).data
  expect(now).toMatchObject({ stop: 'end', description: 'Ours', origin: { commit: C2 } })
  expect((await api('GET', '/admin/store', { cookie })).data.updates).toEqual([])

  const versions = (await api('GET', `/admin/templates/${made.data.id}/versions`, { cookie })).data.versions
  expect(versions[0]).toMatchObject({ reason: 'store', origin: { commit: C1 } })
  await api('POST', `/admin/templates/${made.data.id}/versions/${versions[0].id}/restore`, { cookie, body: {} })
  expect((await api('GET', `/admin/templates/${made.data.id}`, { cookie })).data).toMatchObject({ stop: 'stop', origin: { commit: C1 } })
  expect((await api('GET', '/admin/store', { cookie })).data.updates).toHaveLength(1)
  expect((await api('GET', `/admin/store/eggs/${one.id}/compare/${made.data.id}`, { cookie })).data).toMatchObject({ id: made.data.id, mine: ['description'] })
  await api('POST', `/admin/templates/${made.data.id}/update/skip`, { cookie, body: { sha: up.sha } })
  expect((await api('GET', '/admin/store', { cookie })).data.updates).toEqual([])
})

test('a file that is not what GitHub listed is not used', async () => {
  await sql`insert into store_repos (repo, wanted_at) values ('some/eggs', now())`
  const good = await text('folia.ptdl.json')
  let listing = true
  fakeGithub(() => ({ 'a/egg-a.json': good }), () => C1)
  const through = eggNet.fetch
  eggNet.fetch = async (u, init, ips) => {
    if (String(u).includes('raw.githubusercontent.com') && listing) return new Response(good.replace('Folia', 'Other'))
    return through(u, init, ips)
  }
  await syncStore()
  const [r] = await sql`select error, commit_sha from store_repos`
  expect(r.commit_sha).toBeNull()
  expect(r.error).toContain('is not the file GitHub listed')
  expect((await sql`select count(*)::int as n from store_eggs`)[0].n).toBe(0)
  listing = false
  await sql`update store_repos set wanted_at = now()`
  await syncStore()
  expect((await sql`select error, commit_sha from store_repos`)[0]).toEqual({ error: null, commit_sha: C1 })
})

test('a limit from GitHub pauses the store, and the token stays sealed and only goes to the API', async () => {
  const cookie = await boss()
  await sql`insert into store_repos (repo, wanted_at) values ('some/eggs', now())`
  eggNet.addresses = async () => ['203.0.113.1']
  eggNet.fetch = async () => json({}, { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 600) } })
  await syncStore()
  const view = (await api('GET', '/admin/store', { cookie })).data
  expect(view.pausedUntil).not.toBeNull()
  expect(view.repos[0]).toMatchObject({ syncing: true, error: null })
  const token = `ghp_${'a'.repeat(36)}`
  const set = await api('PUT', '/admin/store/token', { cookie, body: { token } })
  expect(set.data).toMatchObject({ token: true, pausedUntil: null })
  expect(JSON.stringify(set.data)).not.toContain(token)
  const [{ token_enc }] = await sql`select token_enc from store_state`
  expect(Buffer.from(token_enc).toString('latin1')).not.toContain('ghp_')
  const good = await text('folia.ptdl.json')
  const asked = fakeGithub(() => ({ 'a/egg-a.json': good }), () => C1)
  await syncStore()
  expect(asked.filter((a) => a.startsWith('api')).every((a) => a.endsWith('with token'))).toBe(true)
  expect(asked.filter((a) => a.startsWith('raw')).some((a) => a.endsWith('with token'))).toBe(false)
  expect((await sql`select count(*)::int as n from audit_log where before::text like '%ghp_%' or after::text like '%ghp_%'`)[0].n).toBe(0)
})

test('the store and the games are not for everyone', async () => {
  const cookie = await signIn((await user({ username: 'nobody' })).id)
  for (const path of ['/admin/store', '/admin/store/eggs', '/admin/games', '/admin/templates']) expect((await api('GET', path, { cookie })).status, path).toBe(403)
  expect((await api('POST', '/admin/store/sync', { cookie, body: {} })).status).toBe(403)
})
