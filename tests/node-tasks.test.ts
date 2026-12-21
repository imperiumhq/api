import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { taskTiming } from '../src/daemon/tasks'
import { sql } from '../src/lib/db'
import { ApiError } from '../src/lib/http'
import { backupHold, resumeBackups } from '../src/routes/backups'
import { holdMs } from '../src/routes/files'
import { api, calls, reply, signIn, user, world } from './helpers'

const TASK = '11111111-2222-3333-4444-555555555555'
const before = { pause: taskTiming.pauseMs, lost: taskTiming.lostMs, hold: holdMs.request, backup: backupHold.ms }

beforeEach(() => {
  taskTiming.pauseMs = 1
  holdMs.request = 30
  backupHold.ms = 30
})
afterEach(() => {
  Object.assign(taskTiming, { pauseMs: before.pause, lostMs: before.lost })
  holdMs.request = before.hold
  backupHold.ms = before.backup
})

const later = (kind: string, after: number, end: Record<string, unknown>) => {
  let asked = 0
  reply(`GET /api/servers/.*/tasks/${TASK}`, () => (asked++ < after ? { task: TASK, kind, state: 'running' } : { task: TASK, kind, ...end }))
}

const until = async (ok: () => Promise<boolean>) => {
  for (let i = 0; i < 200 && !(await ok()); i++) await Bun.sleep(5)
}

describe('long file jobs', () => {
  test('a job that ends in time answers like it always did', async () => {
    const w = await world()
    reply('POST /api/servers/.*/files/pull', { task: TASK, kind: 'pull', state: 'running' })
    later('pull', 2, { state: 'done', result: { path: '/a.jar', bytes: 5, verified: true } })
    const r = await api('POST', '/servers/smp00001/files/pull', { cookie: w.cookie, body: { url: 'https://example.com/a.jar', sha256: 'ab'.repeat(32) } })
    expect(r.status).toBe(200)
    expect(r.data).toEqual({ path: '/a.jar', bytes: 5, verified: true })
    expect(calls.find((c) => c.path.endsWith('/files/pull'))?.query).toEqual({ background: 'true' })
  })

  test('a slow job answers 202 and can be followed', async () => {
    const w = await world()
    reply('POST /api/servers/.*/files/compress', { task: TASK, kind: 'compress', state: 'running' })
    later('compress', 1e9, {})
    const r = await api('POST', '/servers/smp00001/files/compress', { cookie: w.cookie, body: { files: ['world'] } })
    expect(r.status).toBe(202)
    expect(r.data).toEqual({ task: TASK, state: 'running' })
    later('compress', 0, { state: 'done', result: { path: '/a.tar.gz' } })
    expect((await api('GET', `/servers/smp00001/files/tasks/${TASK}`, { cookie: w.cookie })).data).toEqual({ id: TASK, kind: 'compress', state: 'done', result: { path: '/a.tar.gz' }, error: null })
    later('compress', 0, { state: 'failed', status: 400, error: 'disk full' })
    expect((await api('GET', `/servers/smp00001/files/tasks/${TASK}`, { cookie: w.cookie })).data).toMatchObject({ state: 'failed', result: null, error: 'disk full' })
  })

  test('a failed job fails the request with the reason of the node', async () => {
    const w = await world()
    reply('POST /api/servers/.*/files/decompress', { task: TASK, kind: 'decompress', state: 'running' })
    later('decompress', 0, { state: 'failed', status: 409, error: '/a already exists' })
    const r = await api('POST', '/servers/smp00001/files/decompress', { cookie: w.cookie, body: { file: 'a.zip' } })
    expect(r.status).toBe(409)
    expect(r.data.error.message).toBe('/a already exists')
  })

  test('nodes without jobs still work', async () => {
    const w = await world()
    reply('POST /api/servers/.*/files/decompress', { entries: 4 })
    expect((await api('POST', '/servers/smp00001/files/decompress', { cookie: w.cookie, body: { file: 'a.zip' } })).data).toEqual({ entries: 4 })
  })

  test('jobs need the right of the work they do, and backups are not shown', async () => {
    const w = await world()
    const u = await user()
    await sql`insert into server_members (server_id, user_id, permissions) values (${w.server.id}, ${u.id}, ${sql.array(['files.read'], 'TEXT')})`
    const cookie = await signIn(u.id)
    later('pull', 0, { state: 'done', result: { path: '/a' } })
    expect((await api('GET', `/servers/smp00001/files/tasks/${TASK}`, { cookie })).status).toBe(403)
    later('backup', 0, { state: 'done', result: { id: 'x' } })
    expect((await api('GET', `/servers/smp00001/files/tasks/${TASK}`, { cookie: w.cookie })).status).toBe(404)
    expect((await api('GET', '/servers/smp00001/files/tasks/..%2Fx', { cookie: w.cookie })).status).toBe(404)
  })
})

describe('byte ranges', () => {
  test('part of a file comes back with its size', async () => {
    const w = await world()
    reply('GET /api/servers/.*/files/bytes', { size: 10, offset: 4, length: 3, data: Buffer.from([0, 255, 7]).toString('base64') })
    const r = await api('GET', '/servers/smp00001/files/bytes?file=/a.bin&offset=4&length=3', { cookie: w.cookie })
    expect(r.data).toEqual({ file: '/a.bin', data: 'AP8H', offset: 4, length: 3, size: 10, end: false })
    expect(calls.at(-1)?.query).toEqual({ file: '/a.bin', offset: '4', length: '3' })
    expect((await api('GET', `/servers/smp00001/files/bytes?file=/a.bin&length=${4 * 1024 * 1024 + 1}`, { cookie: w.cookie })).status).toBe(422)
    expect((await api('GET', '/servers/smp00001/files/bytes?file=/a.bin&offset=-1', { cookie: w.cookie })).status).toBe(422)
  })

  test('an old node says it needs an update', async () => {
    const w = await world()
    reply('GET /api/servers/.*/files/bytes', () => {
      throw new ApiError(404, 'daemon_error', 'The node answered 404.')
    })
    expect((await api('GET', '/servers/smp00001/files/bytes?file=/a.bin', { cookie: w.cookie })).data.error.code).toBe('node_too_old')
  })
})

describe('long backups', () => {
  const setup = async () => {
    const w = await world()
    await sql`update servers set backup_limit = 3 where id = ${w.server.id}`
    reply('POST /api/servers/.*/backup', { task: TASK, kind: 'backup', state: 'running' })
    return w
  }

  test('answer while they run and finish on their own', async () => {
    const w = await setup()
    later('backup', 1e9, {})
    const r = await api('POST', '/servers/smp00001/backups', { cookie: w.cookie, body: { name: 'Big' } })
    expect(r.status).toBe(201)
    expect(r.data).toMatchObject({ name: 'Big', ok: null, completedAt: null })
    expect((await api('POST', '/servers/smp00001/backups', { cookie: w.cookie, body: {} })).status).toBe(409)
    later('backup', 0, { state: 'done', result: { id: 'bk-9', bytes: 77, sha256: 'ff' } })
    await until(async () => (await sql`select ok from backups where id = ${r.data.id}`)[0].ok !== null)
    expect((await api('GET', `/servers/smp00001/backups/${r.data.id}`, { cookie: w.cookie })).data).toMatchObject({ ok: true, bytes: 77 })
  })

  test('say how far they are while the node packs', async () => {
    const w = await world()
    await sql`update servers set backup_limit = 3`
    let progress: Record<string, unknown> | undefined = { bytes_done: 10, bytes_total: 40, files_done: 1 }
    reply('POST /api/servers/.*/backup', { task: TASK, kind: 'backup', state: 'running' })
    reply(`GET /api/servers/.*/tasks/${TASK}`, () => ({ task: TASK, kind: 'backup', state: 'running', progress }))
    const made = await api('POST', '/servers/smp00001/backups', { cookie: w.cookie, body: {} })
    const making = async () => (await api('GET', '/servers/smp00001/backups', { cookie: w.cookie })).data[0].making
    await until(async () => (await making())?.pct === 25)
    expect(await making()).toEqual({ pct: 25 })
    expect((await api('GET', `/servers/smp00001/backups/${made.data.id}`, { cookie: w.cookie })).data.making).toEqual({ pct: 25 })
    progress = { bytes_done: 40, bytes_total: 40 }
    expect(await making()).toEqual({ pct: 99 })
    progress = undefined
    expect(await making()).toEqual({ pct: null })
    reply(`GET /api/servers/.*/tasks/${TASK}`, { task: TASK, kind: 'backup', state: 'done', result: { id: 'x', bytes: 5 } })
    await until(async () => (await making()) === null)
    expect(await making()).toBeNull()
  })

  test('a late failure tells the owner', async () => {
    const w = await setup()
    later('backup', 1e9, {})
    const r = await api('POST', '/servers/smp00001/backups', { cookie: w.cookie, body: { name: 'Big' } })
    later('backup', 0, { state: 'failed', status: 500, error: 'disk full' })
    await until(async () => (await sql`select ok from backups where id = ${r.data.id}`)[0].ok !== null)
    expect((await sql`select ok, error from backups where id = ${r.data.id}`)[0]).toEqual({ ok: false, error: 'disk full' })
    await until(async () => (await sql`select 1 from notifications`).length > 0)
    expect((await sql`select body from notifications`)[0].body).toBe('Big: disk full')
  })

  test('are picked up again after a restart of the panel', async () => {
    const w = await setup()
    const [b] = await sql`insert into backups (server_id, name, task) values (${w.server.id}, 'Lost', ${TASK}) returning id::text`
    later('backup', 0, { state: 'done', result: { id: 'bk-1', bytes: 5 } })
    expect(await resumeBackups()).toBe(1)
    await until(async () => (await sql`select ok from backups where id = ${b.id}`)[0].ok !== null)
    expect((await sql`select ok, daemon_id from backups where id = ${b.id}`)[0]).toEqual({ ok: true, daemon_id: 'bk-1' })
    expect(await resumeBackups()).toBe(0)
  })
})
