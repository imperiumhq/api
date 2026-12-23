import { beforeEach, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { hash } from '../src/lib/crypto'
import { sql } from '../src/lib/db'
import { resetLimits } from '../src/lib/ratelimit'
import { cleanCode, codeMatches, issueCode, newCode } from '../src/lib/setup'
import { api, signIn, user, world } from './helpers'

beforeEach(resetLimits)

const form = { username: 'boss', email: 'Boss@Example.com', password: 'a long password' }
const claim = (code: string, over: Record<string, unknown> = {}, ip = '192.0.2.1') => api('POST', '/auth/setup', { body: { code, ...form, ...over }, headers: { 'x-forwarded-for': ip } })
const admins = async () => (await sql`select count(*)::int as n from users where admin`)[0].n as number

async function boss() {
  const u = await user({ username: 'boss', admin: true })
  return { ...u, cookie: await signIn(u.id) }
}

describe('setup code', () => {
  test('is long, random and only its hash is stored', async () => {
    const code = (await issueCode())!
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/)
    expect(new Set(Array.from({ length: 500 }, newCode)).size).toBe(500)
    const [row] = await sql`select code_hash, code_expires_at from panel_setup`
    expect(row.code_hash).toBe(hash(cleanCode(code)))
    const minutes = (new Date(row.code_expires_at).getTime() - Date.now()) / 60_000
    expect(minutes).toBeGreaterThan(58)
    expect(minutes).toBeLessThan(61)
  })

  test('is compared as fixed-length digests and never matches when there is none', () => {
    const row = { code_hash: hash('ABCD'), code_live: true }
    expect(codeMatches('ab-cd', row)).toBe(true)
    expect(codeMatches('abce', row)).toBe(false)
    expect(codeMatches('x'.repeat(5000), row)).toBe(false)
    expect(codeMatches('ABCD', { ...row, code_live: false })).toBe(false)
    expect(codeMatches('', { code_hash: null, code_live: true })).toBe(false)
    expect(cleanCode(' o0-iL1 ')).toBe('00111')
  })

  test('makes the first admin once, signs them in and is audited', async () => {
    const code = (await issueCode())!
    expect((await api('GET', '/auth/methods')).data.setup).toBe(true)
    const r = await claim(` ${code.toLowerCase().replaceAll('-', ' ')} `)
    expect(r.status).toBe(201)
    expect(r.data.user).toMatchObject({ username: 'boss', email: 'boss@example.com', admin: true, emailVerified: true })
    const cookie = r.headers.get('set-cookie')!.split(';')[0]!
    expect((await api('GET', '/admin/setup', { cookie, headers: { 'x-forwarded-for': '192.0.2.1' } })).data.start).toBe(true)
    const [log] = await sql`select action, target, after from audit_log where action = 'users.first_admin'`
    expect(log.target).toBe('boss')
    expect(JSON.stringify(log.after)).not.toContain(code)
    expect((await api('GET', '/auth/methods')).data.setup).toBe(false)
    const again = await claim(code, { username: 'thief', email: 'thief@example.com' })
    expect([again.status, again.data.error.code]).toEqual([409, 'setup_closed'])
    expect(await admins()).toBe(1)
  })

  test('nobody gets in without the right, live code', async () => {
    expect((await claim('AAAA-AAAA-AAAA-AAAA')).data.error.code).toBe('setup_code_invalid')
    const old = (await issueCode())!
    const code = (await issueCode())!
    expect((await claim(old)).data.error.field).toBe('code')
    expect((await claim('')).data.error.field).toBe('code')
    await sql`update panel_setup set code_expires_at = now() - interval '1 second'`
    expect((await claim(code)).data.error.code).toBe('setup_code_invalid')
    expect((await sql`select 1 from users`).length).toBe(0)
  })

  test('a form mistake does not use the code up', async () => {
    const code = (await issueCode())!
    expect((await claim(code, { password: 'short' })).data.error.field).toBe('password')
    expect((await claim(code, { username: 'no spaces' })).data.error.field).toBe('username')
    expect((await claim(code)).status).toBe(201)
  })

  test('many people at once with the code make one admin', async () => {
    const code = (await issueCode())!
    const rs = await Promise.all(Array.from({ length: 8 }, (_, i) => claim(code, { username: `racer${i}`, email: `r${i}@example.com` }, `192.0.2.${i + 1}`)))
    expect(rs.map((r) => r.status).sort()).toEqual([201, 409, 409, 409, 409, 409, 409, 409])
    expect((await sql`select count(*)::int as n from users`)[0].n).toBe(1)
  })

  test('guesses are rate limited, even with the right code after', async () => {
    const code = (await issueCode())!
    for (let i = 0; i < 10; i++) expect((await claim('AAAA-AAAA-AAAA-AAAA')).status).toBe(422)
    expect((await claim(code)).status).toBe(429)
    expect((await claim(code, {}, '192.0.2.9')).status).toBe(201)
  })

  test('closes for good once an admin has existed, however they were made', async () => {
    const code = (await issueCode())!
    const u = await user({ username: 'someone' })
    await sql`update users set admin = true where id = ${u.id}`
    expect((await sql`select code_hash, claimed_at is not null as claimed from panel_setup`)[0]).toEqual({ code_hash: null, claimed: true })
    await sql`delete from users`
    expect(await issueCode()).toBeNull()
    expect((await claim(code)).status).toBe(409)
    expect((await api('GET', '/auth/methods')).data.setup).toBe(false)
  })

  test('the setup-code command prints a code that works and refuses once there is an admin', async () => {
    const run = async () => {
      const p = Bun.spawn(['bun', 'scripts/imperium.ts', 'setup-code'], { cwd: join(import.meta.dir, '..'), stdout: 'pipe', stderr: 'pipe' })
      const [out, err, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
      return { out, err, exit }
    }
    const first = await run()
    expect(first.exit).toBe(0)
    const code = /\b[0-9A-Z]{4}(?:-[0-9A-Z]{4}){3}\b/.exec(first.out)![0]
    expect((await claim(code)).status).toBe(201)
    const second = await run()
    expect(second.exit).toBe(1)
    expect(second.err).toContain('already has an admin')
  })
})

describe('setup state', () => {
  test('starts open with nothing done and reports what the panel really has', async () => {
    const a = await boss()
    const r = await api('GET', '/admin/setup', { cookie: a.cookie })
    expect(r.data).toEqual({
      state: 'open',
      start: true,
      steps: ['panel', 'access', 'email', 'node', 'backups', 'games'].map((id) => ({ id, state: 'todo' })),
      finishedAt: null,
      checks: { mail: false, storage: false, nodes: 0, nodesOnline: 0, freePorts: 0, templates: 0, servers: 0 },
    })
  })

  test('steps are kept, audited once, and later stops it from starting', async () => {
    const a = await boss()
    const put = (body: unknown) => api('PUT', '/admin/setup', { cookie: a.cookie, body })
    await put({ steps: { panel: 'done' } })
    await put({ steps: { panel: 'done' } })
    const r = await put({ steps: { email: 'skipped' }, state: 'later' })
    expect(r.data).toMatchObject({ state: 'later', start: false })
    expect(r.data.steps.map((s: { state: string }) => s.state)).toEqual(['done', 'todo', 'skipped', 'todo', 'todo', 'todo'])
    const log = await sql`select action, target, before, after from audit_log order by id`
    expect(log.map((l: { action: string; target: string }) => [l.action, l.target])).toEqual([['setup.step', 'panel'], ['setup.step', 'email'], ['setup.later', '']])
    expect(log[0]).toMatchObject({ before: { panel: 'todo' }, after: { panel: 'done' } })
    const f = await put({ state: 'finished' })
    expect(f.data).toMatchObject({ state: 'finished', start: false })
    expect(f.data.finishedAt).toBeString()
    expect((await put({ state: 'later', steps: { email: 'done' } })).data.state).toBe('finished')
    expect((await sql`select finished_by::text from panel_setup`)[0].finished_by).toBe(a.id)
  })

  test('two tabs saving different steps keep both', async () => {
    const a = await boss()
    await Promise.all(['panel', 'access', 'email', 'node', 'backups', 'games'].map((s) => api('PUT', '/admin/setup', { cookie: a.cookie, body: { steps: { [s]: 'done' } } })))
    expect((await api('GET', '/admin/setup', { cookie: a.cookie })).data.steps.every((s: { state: string }) => s.state === 'done')).toBe(true)
  })

  test('does not start by itself on a panel that has servers', async () => {
    const w = await world()
    await sql`update nodes set token_enc = '\\x00', last_seen_at = now()`
    await sql`insert into allocations (node_id, ip, port) values (${w.node}, '10.0.0.1', 25566)`
    const a = await boss()
    const r = await api('GET', '/admin/setup', { cookie: a.cookie })
    expect(r.data).toMatchObject({ state: 'open', start: false, checks: { nodes: 1, nodesOnline: 1, freePorts: 1, templates: 1, servers: 1 } })
  })

  test('checks what it is sent', async () => {
    const a = await boss()
    for (const body of [{}, { steps: [] }, { steps: { cake: 'done' } }, { steps: { panel: 'eaten' } }, { steps: { constructor: 'done' } }, { state: 'open' }, { state: true }, { claimed: false }])
      expect((await api('PUT', '/admin/setup', { cookie: a.cookie, body })).status, JSON.stringify(body)).toBe(422)
    expect((await sql`select 1 from audit_log`).length).toBe(0)
  })

  test('is only for full admins', async () => {
    const a = await boss()
    const role = await api('POST', '/admin/roles', { cookie: a.cookie, body: { name: 'Staff', permissions: ['admin.settings', 'admin.nodes'] } })
    const staff = await user({ username: 'staff' })
    await api('PUT', `/admin/users/${staff.id}/role`, { cookie: a.cookie, body: { role: role.data.id } })
    const cookie = await signIn(staff.id)
    for (const [method, who, status] of [['GET', cookie, 403], ['PUT', cookie, 403], ['GET', undefined, 401], ['PUT', undefined, 401]] as const)
      expect((await api(method, '/admin/setup', { cookie: who, body: method === 'PUT' ? { state: 'finished' } : undefined })).status).toBe(status)
  })
})

describe('upgrading', () => {
  const file = join(import.meta.dir, '../db/migrations/0026_panel_setup.sql')

  async function upgrade(prepare: () => Promise<unknown>) {
    await sql.unsafe('drop trigger panel_setup_claimed on users; drop function panel_setup_claimed(); drop table panel_setup')
    try {
      await prepare()
    } finally {
      await sql.unsafe(await Bun.file(file).text())
    }
    const [r] = await sql`select state, finished_at is not null as finished, claimed_at is not null as claimed from panel_setup`
    return r
  }

  test('a new panel gets the setup', async () => {
    expect(await upgrade(async () => {})).toEqual({ state: 'open', finished: false, claimed: false })
  })

  test('one admin who changed nothing still gets it', async () => {
    expect(await upgrade(() => user({ admin: true }))).toEqual({ state: 'open', finished: false, claimed: true })
  })

  test('servers, a second user or changed settings mark it finished', async () => {
    const done = { state: 'finished', finished: true, claimed: true }
    expect(await upgrade(async () => (await user({ admin: true }), await user()))).toEqual(done)
    await sql`delete from users`
    expect(await upgrade(async () => (await user({ admin: true }), await sql`insert into panel_settings (key, value) values ('registration', '"open"')`))).toEqual(done)
    await sql`delete from panel_settings`
    await sql`delete from users`
    expect(await upgrade(async () => (await world(), await sql`update users set admin = true`))).toEqual(done)
  })
})
