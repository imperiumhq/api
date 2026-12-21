import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ApiError } from '../src/lib/http'
import { resetLimits } from '../src/lib/ratelimit'
import { useReleases } from '../src/lib/releases'
import { checkOnSchedule, INSTALLED, lookForReleases, pace, reconcile, rollNodes } from '../src/lib/updates'
import { sql } from '../src/lib/db'
import { api, calls, reply, signIn, user } from './helpers'

const keys = (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair
const hex = Buffer.from(await crypto.subtle.exportKey('raw', keys.publicKey)).toString('hex')
const NEXT = '9.0.0-beta.1'
let dir = ''
let fetched = 0

const release = (version: string, more: Record<string, unknown> = {}) => ({ version, channel: version.includes('-') ? 'beta' : 'stable', released_at: 1, layout: 1, notes: 'Fixes', images: {}, daemon: {}, ...more })

async function publish(releases: unknown[], issued_at = 100) {
  const payload = Buffer.from(JSON.stringify({ schema: 1, issued_at, releases }))
  const signature = Buffer.from(await crypto.subtle.sign('Ed25519', keys.privateKey, new Uint8Array(Buffer.concat([Buffer.from('imperium-release-index-v1\n'), payload]))))
  const text = JSON.stringify({ payload: payload.toString('base64'), signature: signature.toString('base64') })
  useReleases({
    key: hex,
    fetch: async () => {
      fetched++
      return new Response(text)
    },
  })
}

async function boss(password = 'correct horse') {
  const u = await user({ username: 'boss', admin: true, password })
  return { ...u, cookie: await signIn(u.id) }
}

const withHelper = (more: Record<string, unknown> = {}) => writeFile(join(dir, 'status', 'helper.json'), JSON.stringify({ protocol: 1, version: INSTALLED, installed: INSTALLED, services: ['api', 'panel'], layout: 1, ...more }))
const says = (v: Record<string, unknown>) => writeFile(join(dir, 'status', 'status.json'), JSON.stringify({ from: INSTALLED, to: NEXT, step: 'health', steps: [], startedAt: Math.floor(Date.now() / 1000), ...v }))
const request = async () => JSON.parse(await readFile(join(dir, 'inbox', 'request.json'), 'utf8'))
const node = async (name: string, facts: Record<string, unknown> = { selfUpdate: true }) => {
  const [n] = await sql`insert into nodes (name, fqdn, memory_mib, disk_mib, api_url, token_enc, daemon_version, last_seen_at, facts) values (${name}, 'n.example.com', 1, 1, 'http://fake', ${new Uint8Array([1])}, 'v0.0.1', now(), ${facts}) returning id::text`
  return n.id as string
}

beforeEach(async () => {
  delete process.env.IMPERIUM_CLOUD
  delete process.env.IMPERIUM_UPDATE_CHECKS
  resetLimits()
  fetched = 0
  Object.assign(pace, { poll: 1, silent: 50, node: 5_000 })
  dir = await mkdtemp(join(tmpdir(), 'imperium-updates-'))
  await mkdir(join(dir, 'status'))
  process.env.UPDATER_DIR = dir
  await publish([release(NEXT), release(INSTALLED)])
})

afterAll(() => {
  delete process.env.UPDATER_DIR
  delete process.env.IMPERIUM_CLOUD
  useReleases()
})

describe('who can see and use it', () => {
  test('only full admins', async () => {
    const plain = await user({ username: 'plain' })
    const cookie = await signIn(plain.id)
    expect((await api('GET', '/admin/updates', { cookie })).status).toBe(403)
    const [role] = await sql`insert into admin_roles (name, permissions) values ('Ops', ${['admin.settings', 'admin.nodes']}) returning id`
    await sql`update users set admin_role_id = ${role.id} where id = ${plain.id}`
    expect((await api('GET', '/admin/updates', { cookie })).status).toBe(403)
    expect((await api('POST', '/admin/updates/panel', { cookie, body: { version: NEXT } })).status).toBe(403)
  })

  test('Imperium Cloud has no such page', async () => {
    const a = await boss()
    process.env.IMPERIUM_CLOUD = '1'
    expect((await api('GET', '/admin/updates', { cookie: a.cookie })).status).toBe(404)
    expect((await api('POST', '/admin/updates/panel', { cookie: a.cookie, body: { version: NEXT, password: 'correct horse' } })).status).toBe(404)
  })

  test('it needs the password again', async () => {
    const a = await boss()
    await withHelper()
    await lookForReleases()
    expect((await api('POST', '/admin/updates/panel', { cookie: a.cookie, body: { version: NEXT } })).status).toBe(422)
    const wrong = await api('POST', '/admin/updates/panel', { cookie: a.cookie, body: { version: NEXT, password: 'nope nope' } })
    expect(wrong.data.error.code).toBe('wrong_password')
    expect(await sql`select 1 from update_runs`).toHaveLength(0)
  })
})

describe('checking', () => {
  test('finds the next release and keeps it', async () => {
    const a = await boss()
    const r = await api('POST', '/admin/updates/check', { cookie: a.cookie })
    expect(r.data).toMatchObject({ installed: INSTALLED, helper: false, latest: { version: NEXT, notes: 'Fixes' }, nodeTarget: INSTALLED, checks: { enabled: true, error: null }, current: null })
  })

  test('the schedule waits between checks and stops when turned off', async () => {
    const a = await boss()
    expect(await checkOnSchedule()).toBe(true)
    expect(await checkOnSchedule()).toBe(false)
    expect(await checkOnSchedule(sql, Date.now() + 7 * 3_600_000)).toBe(true)
    expect(fetched).toBe(2)
    await api('PUT', '/admin/updates', { cookie: a.cookie, body: { enabled: false } })
    expect(await checkOnSchedule(sql, Date.now() + 99 * 3_600_000)).toBe(false)
    expect((await api('POST', '/admin/updates/check', { cookie: a.cookie })).status).toBe(422)
    expect(fetched).toBe(2)
  })

  test('an older list never replaces a newer one', async () => {
    await publish([release(NEXT)], 200)
    await lookForReleases()
    await publish([release('8.0.0-beta.1')], 150)
    const c = await lookForReleases()
    expect(c.releases[0]!.version).toBe(NEXT)
    expect(c.error).toContain('older')
  })
})

describe('updating the panel', () => {
  async function start() {
    const a = await boss()
    await withHelper()
    await lookForReleases()
    const r = await api('POST', '/admin/updates/panel', { cookie: a.cookie, body: { version: NEXT, password: 'correct horse' } })
    return { a, r }
  }

  test('hands the helper an id and a version', async () => {
    const { r } = await start()
    expect(r.status).toBe(202)
    expect(r.data.current).toMatchObject({ kind: 'panel', to: NEXT, state: 'waiting', actor: 'boss' })
    expect(await request()).toEqual({ id: r.data.current.id, version: NEXT })
    const [log] = await sql`select action, target from audit_log where action = 'updates.panel'`
    expect(log.target).toBe(NEXT)
  })

  test('only the version on offer, one at a time, and only with the helper', async () => {
    const { a, r } = await start()
    expect(r.status).toBe(202)
    const again = await api('POST', '/admin/updates/panel', { cookie: a.cookie, body: { version: NEXT, password: 'correct horse' } })
    expect(again.status).toBe(409)
    await sql`update update_runs set finished_at = now()`
    expect((await api('POST', '/admin/updates/panel', { cookie: a.cookie, body: { version: '0.0.1', password: 'correct horse' } })).status).toBe(409)
    process.env.UPDATER_DIR = ''
    const none = await api('POST', '/admin/updates/panel', { cookie: a.cookie, body: { version: NEXT, password: 'correct horse' } })
    expect(none.data.error.code).toBe('no_updater')
  })

  test('shows what the helper says, also after a restart', async () => {
    const { a, r } = await start()
    const id = r.data.current.id
    await says({ id, state: 'running' })
    expect((await api('GET', '/admin/updates', { cookie: a.cookie })).data.current).toMatchObject({ id, state: 'running', step: 'health' })
    await says({ id, state: 'rolled_back', step: 'rollback', message: 'Not healthy.', migrations: ['0099_x.sql'], finishedAt: Math.floor(Date.now() / 1000), backup: { id, at: 1, bytes: 5, from: 'a', to: 'b' } })
    const after = (await api('GET', '/admin/updates', { cookie: a.cookie })).data
    expect(after.current).toBeNull()
    expect(after.history[0]).toMatchObject({ state: 'rolled_back', message: 'Not healthy.', migrations: ['0099_x.sql'], backup: { bytes: 5 }, actor: 'boss' })
    await api('GET', '/admin/updates', { cookie: a.cookie })
    expect(await sql`select 1 from audit_log where action = 'updates.finish'`).toHaveLength(1)
  })

  test('a run the restored database never knew comes back from the helper', async () => {
    const id = crypto.randomUUID()
    await says({ id, state: 'restored', step: 'rollback', finishedAt: Math.floor(Date.now() / 1000) })
    await reconcile()
    const [r] = await sql`select state from update_runs where id = ${id}::uuid`
    expect(r.state).toBe('restored')
  })

  test('restoring the backup from before an update closes the run that is in it', async () => {
    const { r } = await start()
    const id = r.data.current.id
    await says({ id, state: 'restored', step: 'rollback', finishedAt: Math.floor(Date.now() / 1000) })
    await reconcile(sql, Date.now() + pace.pickup * 3)
    const rows = await sql`select id::text, state, finished_at is not null as over from update_runs`
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ id, state: 'restored', over: true })
  })

  test('says when the installed version was withdrawn', async () => {
    const a = await boss()
    await publish([release(INSTALLED, { withdrawn: 'It loses backups.' })])
    await lookForReleases()
    const { data } = await api('GET', '/admin/updates', { cookie: a.cookie })
    expect(data).toMatchObject({ withdrawn: 'It loses backups.', nodeTarget: null, latest: null })
  })

  test('a helper that never answers ends the run and takes the request back', async () => {
    await start()
    await reconcile(sql, Date.now() + pace.pickup * 3)
    const [r] = await sql`select state, message from update_runs`
    expect(r.state).toBe('failed')
    expect(r.message).toContain('imperium-updater.path')
    await expect(request()).rejects.toThrow()
  })
})

describe('updating nodes', () => {
  async function go(ids: string[]) {
    const a = await boss()
    await lookForReleases()
    const r = await api('POST', '/admin/updates/nodes', { cookie: a.cookie, body: { nodes: ids, password: 'correct horse' } })
    return { a, r }
  }
  const finished = async () => {
    for (let i = 0; i < 400; i++) {
      const [r] = await sql`select state, message, nodes from update_runs where finished_at is not null`
      if (r) return r
      await Bun.sleep(10)
    }
    throw new Error('the run never finished')
  }

  test('one after another', async () => {
    const ids = [await node('one'), await node('two')]
    const at = new Map<string, string>()
    reply('POST /api/system/update', (c: { node: string; body?: any }) => void at.set(c.node, c.body.version))
    reply('GET /api/system', (c: { node: string }) => ({ version: `v${at.get(c.node)}`, update: { state: 'done' } }))
    expect((await go(ids)).r.status).toBe(202)
    expect((await finished()).state).toBe('done')
    const order = calls.filter((c) => c.path === '/api/system' || c.path === '/api/system/update').map((c) => `${c.method} ${c.node}`)
    expect(order).toEqual([`POST ${ids[0]}`, `GET ${ids[0]}`, `POST ${ids[1]}`, `GET ${ids[1]}`])
  })

  test('the first failure stops the rest', async () => {
    const ids = [await node('one'), await node('two')]
    reply('GET /api/system', () => ({ version: 'v0.0.1', update: { state: 'rolled_back', error: 'it did not start' } }))
    await go(ids)
    const r = await finished()
    expect(r).toMatchObject({ state: 'failed', message: 'one: it did not start' })
    expect(r.nodes.map((n: { state: string }) => n.state)).toEqual(['failed', 'skipped'])
    expect(calls.some((c) => c.node === ids[1])).toBe(false)
  })

  test('a busy node says why', async () => {
    const id = await node('one')
    reply('POST /api/system/update', () => {
      throw new ApiError(409, 'daemon_error', 'a server is installing; try again when it is done')
    })
    await go([id])
    expect((await finished()).message).toContain('installing')
  })

  test('nodes that are too old, offline or up to date are refused', async () => {
    const old = await node('old', {})
    expect((await go([old])).r.status).toBe(409)
    await sql`update nodes set facts = '{"selfUpdate": true}', last_seen_at = now() - interval '1 hour'`
    const a = await signIn((await sql`select id::text from users where username = 'boss'`)[0].id)
    const ask = () => api('POST', '/admin/updates/nodes', { cookie: a, body: { nodes: [old], password: 'correct horse' } })
    expect((await ask()).data.error.message).toContain('offline')
    await sql`update nodes set last_seen_at = now(), daemon_version = ${INSTALLED}`
    expect((await ask()).data.error.message).toContain('already runs')
  })

  test('a run goes on after the API restarts', async () => {
    const id = await node('one')
    reply('GET /api/system', () => ({ version: INSTALLED, update: { state: 'done' } }))
    const nodes = JSON.stringify([{ id, name: 'one', from: '0.0.1', state: 'running', error: null }])
    await sql`insert into update_runs (kind, from_version, to_version, state, nodes) values ('nodes', ${INSTALLED}, ${INSTALLED}, 'running', ${nodes}::text::jsonb)`
    await rollNodes()
    expect((await finished()).state).toBe('done')
    expect(calls.some((c) => c.method === 'POST')).toBe(false)
  })
})
