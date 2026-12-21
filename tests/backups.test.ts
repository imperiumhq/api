import { describe, expect, test } from 'bun:test'
import { sql } from '../src/lib/db'
import { ApiError } from '../src/lib/http'
import { api, calls, reply, signIn, user, world } from './helpers'

async function member(serverId: string, permissions: string[]) {
  const u = await user()
  await sql`insert into server_members (server_id, user_id, permissions) values (${serverId}, ${u.id}, ${sql.array(permissions, 'TEXT')})`
  return { ...u, cookie: await signIn(u.id) }
}

async function setup(limit = 3) {
  const w = await world()
  await sql`update servers set backup_limit = ${limit} where id = ${w.server.id}`
  reply('POST /api/servers/.*/backup', { id: 'bk-1', adapter: 'archive', created_at: 1700000000, bytes: 2048, files: 3, sha256: 'abc', location: '/b/bk-1.tar.gz' })
  return w
}

const make = (cookie: string, body: Record<string, unknown> = {}) => api('POST', '/servers/smp00001/backups', { cookie, body })

describe('backups', () => {
  test('create stores the row and asks the daemon', async () => {
    const w = await setup()
    const r = await make(w.cookie, { name: 'Before update', ignored: ['logs', 'cache'] })
    expect(r.status).toBe(201)
    expect(r.data).toMatchObject({ name: 'Before update', bytes: 2048, ok: true, locked: false, error: null })
    expect(r.data.completedAt).toBeTruthy()
    expect(calls.at(-1)).toMatchObject({ method: 'POST', path: `/api/servers/${w.server.uuid}/backup`, body: { adapter: 'local', ignore: 'logs\ncache' } })
    const [row] = await sql`select daemon_id, checksum from backups`
    expect(row).toEqual({ daemon_id: 'bk-1', checksum: 'abc' })
    const [act] = await sql`select event from activity`
    expect(act.event).toBe('backup.create')
  })

  test('uses the s3 adapter when the default destination is s3', async () => {
    const w = await setup()
    await sql`insert into backup_destinations (name, kind, is_default) values ('B2', 'b2', true)`
    await make(w.cookie)
    expect((calls.at(-1)!.body as any).adapter).toBe('s3')
  })

  test('respects the backup limit and ignores failed backups', async () => {
    const w = await setup(1)
    expect((await make(w.cookie)).status).toBe(201)
    const r = await make(w.cookie)
    expect(r.status).toBe(409)
    expect(r.data.error.message).toContain('limit')
    await sql`update backups set ok = false`
    expect((await make(w.cookie)).status).toBe(201)
    await sql`update servers set backup_limit = 0`
    await sql`delete from backups`
    expect((await make(w.cookie)).status).toBe(409)
  })

  test('a failed daemon backup is kept as failed', async () => {
    const w = await setup()
    reply('POST /api/servers/.*/backup', () => {
      throw new ApiError(502, 'daemon_error', 'disk full')
    })
    const r = await make(w.cookie)
    expect(r.status).toBe(502)
    const list = await api('GET', '/servers/smp00001/backups', { cookie: w.cookie })
    expect(list.data[0]).toMatchObject({ ok: false, error: 'disk full' })
  })

  test('list merges daemon sizes and survives an offline node', async () => {
    const w = await setup()
    await sql`insert into backups (server_id, name, daemon_id) values (${w.server.id}, 'Old', 'bk-9')`
    reply('GET /api/servers/.*/backups', [{ id: 'bk-9', bytes: 999, adapter: 'archive' }])
    const r = await api('GET', '/servers/smp00001/backups', { cookie: w.cookie })
    expect(r.data[0]).toMatchObject({ name: 'Old', bytes: 999, ok: true })
    reply('GET /api/servers/.*/backups', () => {
      throw new ApiError(503, 'node_offline', 'down')
    })
    const r2 = await api('GET', '/servers/smp00001/backups', { cookie: w.cookie })
    expect(r2.status).toBe(200)
    expect(r2.data[0]).toMatchObject({ name: 'Old', bytes: null, ok: null })
  })

  test('patch renames, locks and unlocks', async () => {
    const w = await setup()
    const { data } = await make(w.cookie)
    const r = await api('PATCH', `/servers/smp00001/backups/${data.id}`, { cookie: w.cookie, body: { name: 'Keep me', locked: true } })
    expect(r.data).toMatchObject({ name: 'Keep me', locked: true })
    const r2 = await api('PATCH', `/servers/smp00001/backups/${data.id}`, { cookie: w.cookie, body: { locked: false } })
    expect(r2.data.locked).toBe(false)
    expect((await sql`select event from activity order by id`).map((x: { event: string }) => x.event)).toEqual(['backup.create', 'backup.lock', 'backup.rename', 'backup.unlock'])
    expect((await api('PATCH', '/servers/smp00001/backups/999', { cookie: w.cookie, body: { locked: true } })).status).toBe(404)
  })

  test('restore sets restoring, calls the daemon and refuses a second restore', async () => {
    const w = await setup()
    const { data } = await make(w.cookie)
    let during: string | null = 'x'
    reply('POST /api/servers/.*/backups/.*/restore', async () => {
      during = (await sql`select status from servers`)[0].status
      return {}
    })
    const r = await api('POST', `/servers/smp00001/backups/${data.id}/restore`, { cookie: w.cookie, body: { truncate: true } })
    expect(r.status).toBe(200)
    expect(during).toBe('restoring')
    expect(calls.at(-1)).toMatchObject({ path: `/api/servers/${w.server.uuid}/backups/bk-1/restore`, body: { truncate_directory: true } })
    expect((await sql`select status from servers`)[0].status).toBeNull()
    await sql`update servers set status = 'restoring'`
    const again = await api('POST', `/servers/smp00001/backups/${data.id}/restore`, { cookie: w.cookie })
    expect(again.status).toBe(409)
    expect(again.data.error.message).toContain('already running')
  })

  test('restore clears the status when the daemon fails', async () => {
    const w = await setup()
    const { data } = await make(w.cookie)
    reply('POST /api/servers/.*/backups/.*/restore', () => {
      throw new ApiError(409, 'daemon_error', 'stop the server before restoring a backup')
    })
    const r = await api('POST', `/servers/smp00001/backups/${data.id}/restore`, { cookie: w.cookie })
    expect(r.status).toBe(409)
    expect((await sql`select status from servers`)[0].status).toBeNull()
  })

  test('download url uses a backup token', async () => {
    const w = await setup()
    const { data } = await make(w.cookie)
    reply('POST /api/servers/.*/tokens', { token: 'imp1.x.y', path: '/download/backup?token=imp1.x.y', expires_at: 2000000000 })
    const r = await api('GET', `/servers/smp00001/backups/${data.id}/download-url`, { cookie: w.cookie })
    expect(r.data.url).toMatch(/\/api\/relay\/download\?token=[\w-]{40,}$/)
    expect(calls.at(-1)!.body).toMatchObject({ kind: 'backup_download', backup: 'bk-1' })
  })

  test('delete refuses locked backups unless the owner forces it', async () => {
    const w = await setup()
    const { data } = await make(w.cookie, { locked: true })
    const m = await member(w.server.id, ['backups.read', 'backups.delete'])
    expect((await api('DELETE', `/servers/smp00001/backups/${data.id}`, { cookie: w.cookie })).status).toBe(409)
    expect((await api('DELETE', `/servers/smp00001/backups/${data.id}`, { cookie: m.cookie, body: { force: true } })).status).toBe(403)
    const r = await api('DELETE', `/servers/smp00001/backups/${data.id}`, { cookie: w.cookie, body: { force: true } })
    expect(r.status).toBe(200)
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', path: `/api/servers/${w.server.uuid}/backups/bk-1` })
    expect((await sql`select count(*)::int as n from backups`)[0].n).toBe(0)
  })

  test('delete tolerates a backup the node already forgot', async () => {
    const w = await setup()
    const { data } = await make(w.cookie)
    reply('DELETE /api/servers/.*/backups/.*', () => {
      throw new ApiError(404, 'daemon_error', 'gone')
    })
    expect((await api('DELETE', `/servers/smp00001/backups/${data.id}`, { cookie: w.cookie })).status).toBe(200)
  })

  test('permissions', async () => {
    const w = await setup()
    const { data } = await make(w.cookie)
    const reader = await member(w.server.id, ['backups.read'])
    expect((await api('GET', '/servers/smp00001/backups', { cookie: reader.cookie })).status).toBe(200)
    expect((await make(reader.cookie)).status).toBe(403)
    expect((await api('POST', `/servers/smp00001/backups/${data.id}/restore`, { cookie: reader.cookie })).status).toBe(403)
    expect((await api('GET', `/servers/smp00001/backups/${data.id}/download-url`, { cookie: reader.cookie })).status).toBe(403)
    expect((await api('DELETE', `/servers/smp00001/backups/${data.id}`, { cookie: reader.cookie })).status).toBe(403)
    const u = await user()
    expect((await api('GET', '/servers/smp00001/backups', { cookie: await signIn(u.id) })).status).toBe(404)
  })
})
