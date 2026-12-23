import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { adoptScheduled, clearRemovals, expired, pace, pruneBackups, resumeBackups, send, settled } from '../src/lib/backups'
import { taskTiming } from '../src/daemon/tasks'
import { seal } from '../src/lib/crypto'
import { sql } from '../src/lib/db'
import { ApiError } from '../src/lib/http'
import { explain, partSize, presign, type Bucket } from '../src/lib/s3'
import { bucketOf } from '../src/lib/storage'
import { api, app, calls, reply, signIn, user, world, type Call } from './helpers'
import { md5, s3Server } from './s3-server'

const s3 = s3Server()
const SECRET = 'very-secret-key-value'
const MIB = 1024 * 1024
pace.poll = 5
taskTiming.pauseMs = 1

afterAll(() => s3.stop())
beforeEach(async () => {
  await settled()
  s3.objects.clear()
  s3.uploads.clear()
  Object.assign(s3.state, { refuse: null, versions: false, etag: null })
  s3.seen.length = 0
})

const config = (more: Record<string, unknown> = {}) => ({ endpoint: s3.endpoint, region: 'us-east-1', bucket: 'backups', prefix: 'panel', keyId: 'AKID', secretKey: SECRET, privateNetwork: true, ...more })

async function storage(more: Record<string, unknown> = {}) {
  const [d] = await sql`insert into backup_destinations (name, kind, config_enc, is_default) values ('Offsite', 's3', ${await seal(JSON.stringify(config(more)))}, true) returning id::text`
  return d.id as string
}

const files = new Map<string, Uint8Array>()
const uploads = new Map<string, unknown>()
const node = { cut: 0 }

function daemon(size = 100) {
  files.clear()
  uploads.clear()
  node.cut = 0
  const idOf = (c: Call) => c.path.split('/')[5]!
  reply('GET /api/system', { version: 'x', features: ['backup-upload'] })
  reply('POST /api/servers/[^/]+/backup', (c: Call) => {
    const id = (c.body as { id: string }).id
    files.set(id, new Uint8Array(size).fill(7))
    return { task: id, kind: 'backup', state: 'running' }
  })
  reply('GET /api/servers/[^/]+/tasks/.*', (c: Call) => {
    const id = c.path.split('/').at(-1)!
    return { task: id, kind: 'backup', state: 'done', result: { id, bytes: files.get(id)?.length, sha256: createHash('sha256').update(files.get(id) ?? '').digest('hex'), adapter: 'archive' } }
  })
  reply('POST /api/servers/[^/]+/backups/[^/]+/upload', async (c: Call) => {
    const id = idOf(c)
    const body = files.get(id)
    if (!body) throw new ApiError(502, 'daemon_error', `backup ${id} not found`)
    const { part_size, parts, private: near } = c.body as { part_size: number; parts: { number: number; url: string }[]; private: boolean }
    if (near !== true) throw new ApiError(502, 'daemon_error', 'private')
    const pieces = Array.from({ length: Math.ceil(body.length / part_size) }, (_, i) => body.slice(i * part_size, (i + 1) * part_size))
    const sent: { number: number; etag: string }[] = []
    let fault = null
    for (const p of parts) {
      if (node.cut > 0 && sent.length >= 1) {
        node.cut--
        fault = { kind: 'network', message: 'cut' }
        break
      }
      const r = await fetch(p.url, { method: 'PUT', body: pieces[p.number - 1] })
      if (!r.ok) {
        fault = { kind: 'http', status: r.status, code: /<Code>(.*?)</.exec(await r.text())?.[1] ?? '' }
        break
      }
      sent.push({ number: p.number, etag: r.headers.get('etag')! })
    }
    uploads.set(id, { state: fault ? 'failed' : 'done', md5: pieces.map((p) => md5(p)), parts: sent, fault })
    return { state: 'running' }
  })
  reply('GET /api/servers/[^/]+/backups/[^/]+/upload', (c: Call) => uploads.get(idOf(c)))
  reply('GET /api/servers/[^/]+/backups', () => [...files].map(([id, b]) => ({ id, bytes: b.length, adapter: 'archive' })))
  reply('DELETE /api/servers/[^/]+/backups/.*', (c: Call) => {
    files.delete(idOf(c))
    return null
  })
}

async function setup(size?: number, more?: Record<string, unknown>) {
  const w = await world()
  await sql`update servers set backup_limit = 5`
  const dest = await storage(more)
  daemon(size)
  return { ...w, dest }
}

const make = async (cookie: string, body: Record<string, unknown> = {}) => {
  const r = await api('POST', '/servers/smp00001/backups', { cookie, body })
  await settled()
  return r
}
const list = async (cookie: string) => (await api('GET', '/servers/smp00001/backups', { cookie })).data

describe('signing', () => {
  const b: Bucket = { endpoint: 'https://s3.amazonaws.com', region: 'us-east-1', bucket: 'examplebucket', prefix: '', pathStyle: false, keyId: 'AKIAIOSFODNN7EXAMPLE', secret: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' }

  test('matches the example in the AWS docs', () => {
    const url = presign(b, 'GET', 'test.txt', {}, 86400, new Date('2013-05-24T00:00:00Z'))
    expect(url).toStartWith('https://examplebucket.s3.amazonaws.com/test.txt?')
    expect(url).toEndWith('&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404')
  })

  test('path style keeps the bucket in the path and escapes keys', () => {
    expect(presign({ ...b, endpoint: 'http://10.0.0.1:9000', pathStyle: true }, 'GET', "a b/it's")).toStartWith('http://10.0.0.1:9000/examplebucket/a%20b/it%27s?')
  })

  test('parts stay under a thousand', () => {
    expect(partSize(5)).toBe(16 * MIB)
    expect(Math.ceil((900 * 1024 * MIB) / partSize(900 * 1024 * MIB))).toBeLessThanOrEqual(1000)
  })

  test('providers fill in what they can', () => {
    const c = { bucket: 'b', keyId: 'k', secretKey: 's' }
    expect(bucketOf('b2', { ...c, endpoint: 's3.eu-central-003.backblazeb2.com', region: 'us-east-1' })).toMatchObject({ endpoint: 'https://s3.eu-central-003.backblazeb2.com', region: 'eu-central-003', pathStyle: true })
    expect(bucketOf('s3', { ...c, endpoint: 'https://abc.r2.cloudflarestorage.com/b' })).toMatchObject({ endpoint: 'https://abc.r2.cloudflarestorage.com', region: 'auto' })
    expect(bucketOf('s3', { ...c, region: 'eu-west-1' })).toMatchObject({ endpoint: 'https://s3.eu-west-1.amazonaws.com', region: 'eu-west-1', pathStyle: false })
    expect(bucketOf('s3', { bucket: 'b' })).toBeNull()
  })

  test('faults are explained in plain words', () => {
    const say = (f: Parameters<typeof explain>[0]) => explain(f, b, 'Node 1')
    expect(say({ kind: 'http', status: 403, code: 'InvalidAccessKeyId' })).toContain('key ID')
    expect(say({ kind: 'http', status: 403, code: 'SignatureDoesNotMatch' })).toContain('secret key is wrong')
    expect(say({ kind: 'http', status: 404, code: 'NoSuchBucket' })).toContain('no bucket called examplebucket')
    expect(say({ kind: 'http', status: 400, code: 'AuthorizationHeaderMalformed', region: 'eu-west-1' })).toContain('is in eu-west-1')
    expect(say({ kind: 'http', status: 403, code: 'RequestTimeTooSkewed' })).toContain('clock')
    expect(say({ kind: 'timeout' })).toBe('Node 1 got no answer from s3.amazonaws.com. A firewall may be blocking it.')
  })
})

describe('sending', () => {
  test('a backup counts as offsite only after the upload is confirmed', async () => {
    const w = await setup()
    const r = await make(w.cookie)
    expect(r.status).toBe(201)
    expect(r.data).toMatchObject({ ok: true, offsite: false, upload: { storage: 'Offsite' } })
    const [b] = await list(w.cookie)
    expect(b).toMatchObject({ ok: true, offsite: true, upload: { state: 'stored', pct: 100, error: null } })
    expect([...s3.objects.keys()]).toHaveLength(1)
    expect([...s3.objects.keys()][0]).toStartWith(`panel/${w.server.uuid}/`)
    expect(files.size).toBe(0)
    expect((await sql`select on_node, upload_id from backups`)[0]).toEqual({ on_node: false, upload_id: null })
  })

  test('nothing sent to the node or returned holds the secret key', async () => {
    const w = await setup()
    await make(w.cookie)
    const a = await user({ admin: true })
    const seen = JSON.stringify([calls, await list(w.cookie), (await api('GET', '/admin/backup-destinations', { cookie: await signIn(a.id) })).data, await sql`select * from audit_log`, await sql`select * from activity`])
    expect(seen).not.toContain(SECRET)
  })

  test('a cut upload keeps the copy, then sends only what is missing', async () => {
    const w = await setup(40 * MIB)
    node.cut = 1
    await make(w.cookie)
    const [b] = await list(w.cookie)
    expect(b).toMatchObject({ ok: true, offsite: false, upload: { state: 'waiting' } })
    expect(b.upload.retryAt).toBeString()
    expect(files.size).toBe(1)
    const before = s3.seen.filter((x) => x.startsWith('PUT')).length
    await sql`update backups set upload_next_at = now()`
    await resumeBackups()
    await settled()
    expect((await list(w.cookie))[0].offsite).toBe(true)
    expect(s3.seen.filter((x) => x.startsWith('PUT')).length - before).toBe(2)
  })

  test('a wrong key fails at once, says why and can be retried', async () => {
    const w = await setup()
    s3.state.refuse = () => s3.xml('SignatureDoesNotMatch', 403)
    await make(w.cookie)
    const [b] = await list(w.cookie)
    expect(b).toMatchObject({ ok: true, offsite: false, upload: { state: 'failed' } })
    expect(b.upload.error).toContain('secret key is wrong')
    expect(files.size).toBe(1)
    expect((await sql`select kind from notifications`)[0].kind).toBe('backup')
    s3.state.refuse = null
    expect((await api('POST', `/servers/smp00001/backups/${b.id}/upload`, { cookie: w.cookie })).status).toBe(202)
    await settled()
    expect((await list(w.cookie))[0].offsite).toBe(true)
    expect((await api('POST', `/servers/smp00001/backups/${b.id}/upload`, { cookie: w.cookie })).status).toBe(409)
  })

  test('a provider that works out its own ETags is believed when the size and parts are right', async () => {
    const w = await setup(40 * MIB)
    s3.state.etag = () => `${'0'.repeat(32)}-3`
    await make(w.cookie)
    expect((await list(w.cookie))[0]).toMatchObject({ offsite: true, upload: { state: 'stored' } })
  })

  test('an upload with a part missing is not believed', async () => {
    const w = await setup(40 * MIB)
    s3.state.etag = () => `${'0'.repeat(32)}-2`
    await make(w.cookie)
    expect((await list(w.cookie))[0]).toMatchObject({ offsite: false, upload: { state: 'failed' } })
    expect(files.size).toBe(1)
    expect(s3.objects.size).toBe(0)
  })

  test('storage on a private address needs the switch', async () => {
    const w = await setup(100, { privateNetwork: false })
    await make(w.cookie)
    const [b] = await list(w.cookie)
    expect(b.upload).toMatchObject({ state: 'failed' })
    expect(b.upload.error).toContain('on a private network')
    expect(s3.seen).toEqual([])
  })

  test('admins hear once that uploads fail, and the storage says so until one works', async () => {
    const w = await setup()
    const boss = await user({ admin: true })
    const cookie = await signIn(boss.id)
    s3.state.refuse = () => s3.xml('InvalidAccessKeyId', 403)
    await make(w.cookie)
    await make(w.cookie, { name: 'Again' })
    const told = await sql`select title, body from notifications where user_id = ${boss.id}`
    expect(told).toHaveLength(1)
    expect(told[0].title).toBe("Backups can't be sent to Offsite")
    const seen = async () => (await api('GET', '/admin/backup-destinations', { cookie })).data[0].failing
    expect(await seen()).toMatchObject({ error: expect.stringContaining('key ID') })
    s3.state.refuse = null
    const [b] = await list(w.cookie)
    await api('POST', `/servers/smp00001/backups/${b.id}/upload`, { cookie: w.cookie })
    await settled()
    expect(await seen()).toBeNull()
  })

  test('an object of the wrong size is never reported as stored', async () => {
    const w = await setup()
    s3.state.refuse = (method) => (method === 'HEAD' ? new Response('short', { headers: { etag: '"x"' } }) : null)
    await make(w.cookie)
    const [b] = await list(w.cookie)
    expect(b).toMatchObject({ offsite: false, upload: { state: 'failed' } })
    expect(files.size).toBe(1)
  })

  test('an older node keeps using its own bucket, or says it is too old', async () => {
    const w = await setup()
    reply('GET /api/system', { version: 'old' })
    reply('POST /api/servers/[^/]+/backup', { id: 'old-1', bytes: 5, sha256: 'a', adapter: 's3' })
    await make(w.cookie)
    expect((await list(w.cookie))[0]).toMatchObject({ offsite: true, upload: { state: 'stored' } })
    await sql`delete from backups`
    reply('POST /api/servers/[^/]+/backup', (c: Call) => {
      if ((c.body as { adapter: string }).adapter === 's3') throw new ApiError(502, 'daemon_error', 'no s3 bucket is set up for backups')
      return { id: 'old-2', bytes: 5, sha256: 'a', adapter: 'archive' }
    })
    await make(w.cookie)
    const [b] = await list(w.cookie)
    expect(b).toMatchObject({ ok: true, offsite: false, upload: { state: 'failed' } })
    expect(b.upload.error).toContain('Update the node')
  })

  test('a node can have its own storage', async () => {
    const w = await setup()
    const [own] = await sql`insert into backup_destinations (name, kind) values ('Node disk', 'local') returning id::text`
    await sql`update nodes set backup_destination_id = ${own.id}`
    await make(w.cookie)
    expect((await list(w.cookie))[0]).toMatchObject({ offsite: false, upload: null })
  })
})

test('a node that goes quiet while packing is asked again later', async () => {
  const w = await setup()
  const lost = taskTiming.lostMs
  taskTiming.lostMs = 0
  reply('GET /api/servers/[^/]+/tasks/.*', () => {
    throw new ApiError(503, 'node_offline', 'The node is not answering right now.')
  })
  expect((await make(w.cookie)).status).toBe(503)
  expect((await list(w.cookie))[0].error).toBeNull()
  taskTiming.lostMs = lost
  const [id] = [...files.keys()]
  reply('GET /api/servers/[^/]+/tasks/.*', { task: id, kind: 'backup', state: 'done', result: { id, bytes: 100, adapter: 'archive' } })
  await resumeBackups()
  await settled()
  expect((await list(w.cookie))[0]).toMatchObject({ ok: true, offsite: true })
})

describe('after sending', () => {
  test('restores on another node with a signed link', async () => {
    const w = await setup()
    const { data } = await make(w.cookie)
    const [other] = await sql`insert into nodes (name, fqdn, memory_mib, disk_mib, api_url) values ('Node 2', 'b.example.com', 1, 1, 'http://b') returning id::text`
    await sql`update servers set node_id = ${other.id}`
    reply('POST /api/servers/[^/]+/backups/[^/]+/restore', {})
    const r = await api('POST', `/servers/smp00001/backups/${data.id}/restore`, { cookie: w.cookie, body: { truncate: true } })
    expect(r.data).toEqual({ ok: true })
    const call = calls.at(-1)!
    expect(call.node).toBe(other.id)
    const { source, truncate_directory } = call.body as { source: { url: string; sha256: string; bytes: number; private: boolean }; truncate_directory: boolean }
    expect(truncate_directory).toBe(true)
    expect(source).toMatchObject({ private: true, bytes: 100, sha256: createHash('sha256').update(new Uint8Array(100).fill(7)).digest('hex') })
    expect((await (await fetch(source.url)).arrayBuffer()).byteLength).toBe(100)
    await settled()
    expect((await list(w.cookie))[0].restore).toEqual({ state: 'done', error: null })
  })

  test('a copy that is only on the old node says where it is', async () => {
    const w = await setup()
    await sql`delete from backup_destinations`
    const { data } = await make(w.cookie)
    const [other] = await sql`insert into nodes (name, fqdn, memory_mib, disk_mib, api_url) values ('Node 2', 'b.example.com', 1, 1, 'http://b') returning id::text`
    await sql`update servers set node_id = ${other.id}`
    const r = await api('POST', `/servers/smp00001/backups/${data.id}/restore`, { cookie: w.cookie })
    expect(r.status).toBe(409)
    expect(r.data.error.message).toContain('only on Falkenstein 1')
  })

  test('downloads go through the panel', async () => {
    const w = await setup()
    const { data } = await make(w.cookie)
    const { data: d } = await api('GET', `/servers/smp00001/backups/${data.id}/download-url`, { cookie: w.cookie })
    expect(d.url).toContain('/api/relay/download?token=')
    const res = await app.request(d.url.replace(/^https?:\/\/[^/]+/, ''))
    expect(res.headers.get('content-disposition')).toMatch(/^attachment; filename="backup-.*\.tar\.zst"$/)
    expect((await res.arrayBuffer()).byteLength).toBe(100)
  })

  test('delete removes the object and keeps the row when it cannot', async () => {
    const w = await setup()
    const { data } = await make(w.cookie)
    s3.state.refuse = (m) => (m === 'DELETE' ? s3.xml('AccessDenied', 403) : null)
    expect((await api('DELETE', `/servers/smp00001/backups/${data.id}`, { cookie: w.cookie })).status).toBe(502)
    expect(await list(w.cookie)).toHaveLength(1)
    s3.state.refuse = null
    expect((await api('DELETE', `/servers/smp00001/backups/${data.id}`, { cookie: w.cookie })).status).toBe(200)
    expect(s3.objects.size).toBe(0)
    expect((await sql`select 1 from backup_removals`).length).toBe(0)
  })

  test('deleting a server clears its backups from the storage', async () => {
    const w = await setup()
    await make(w.cookie)
    await sql`delete from servers`
    expect(s3.objects.size).toBe(1)
    expect(await clearRemovals()).toBe(1)
    expect(s3.objects.size).toBe(0)
  })

  test('a finished file is removed even when only its upload was saved', async () => {
    const w = await setup()
    const { data } = await make(w.cookie)
    await sql`update backups set upload_state = 'waiting', upload_id = 'up1', upload_next_at = now() + interval '1 hour' where id = ${data.id}`
    expect((await api('DELETE', `/servers/smp00001/backups/${data.id}`, { cookie: w.cookie })).status).toBe(200)
    expect(s3.objects.size).toBe(0)
  })

  test('storage waits for its deleted backups before it can go', async () => {
    const w = await setup()
    await make(w.cookie)
    await sql`delete from servers`
    const cookie = await signIn((await user({ admin: true })).id)
    const r = await api('PUT', '/admin/backup-destinations', { cookie, body: { destinations: [] } })
    expect(r.status).toBe(409)
    expect(r.data.error.message).toContain('still being removed')
    await clearRemovals()
    expect((await api('PUT', '/admin/backup-destinations', { cookie, body: { destinations: [] } })).status).toBe(200)
  })

  test('storage that holds backups cannot be removed or pointed elsewhere', async () => {
    const w = await setup()
    await make(w.cookie)
    const cookie = await signIn((await user({ admin: true })).id)
    const put = (destinations: unknown[]) => api('PUT', '/admin/backup-destinations', { cookie, body: { destinations } })
    expect((await put([])).status).toBe(409)
    const same = { id: w.dest, name: 'Offsite', kind: 's3' }
    expect((await put([{ ...same, config: config({ bucket: 'other', secretKey: { set: true } }) }])).status).toBe(409)
    const r = await put([{ ...same, config: config({ secretKey: { set: true }, keepDaily: 3 }), nodes: [w.node] }])
    expect(r.status).toBe(200)
    expect(r.data[0]).toMatchObject({ nodes: [w.node], config: { secretKey: { set: true }, keepDaily: 3 } })
    expect(r.data[0].held).toBeUndefined()
  })
})

describe('retention', () => {
  const at = (id: string, date: string, more = {}) => ({ id, made: new Date(date), offsite: true, locked: false, ...more })
  const keep = (daily = 0, weekly = 0, monthly = 0, most = 0) => ({ daily, weekly, monthly, most })

  test('keeps the newest of each day, week and month', () => {
    const rows = [at('a', '2026-12-20T04:00:00Z'), at('b', '2026-12-20T01:00:00Z'), at('c', '2026-12-19T04:00:00Z'), at('d', '2026-12-12T04:00:00Z'), at('e', '2026-11-30T04:00:00Z')]
    expect(expired(rows, keep(2), 10)).toEqual(['b', 'd', 'e'])
    expect(expired(rows, keep(1, 2), 10)).toEqual(['b', 'c', 'e'])
    expect(expired(rows, keep(1, 0, 2), 10)).toEqual(['b', 'c', 'd'])
  })

  test('never drops locked ones, the newest, or the newest offsite one', () => {
    const rows = [at('a', '2026-12-20T04:00:00Z', { offsite: false }), at('b', '2026-12-19T04:00:00Z', { offsite: false }), at('c', '2026-12-18T04:00:00Z'), at('d', '2026-12-17T04:00:00Z', { locked: true })]
    expect(expired(rows, keep(1), 10)).toEqual(['b'])
    expect(expired(rows, keep(0, 0, 0, 1), 10)).toEqual(['b'])
    expect(expired(rows, keep(), 0)).toEqual(['b'])
  })

  test('unsent ones are kept to the newest three and never push out a good one', () => {
    const rows = [1, 2, 3, 4, 5].map((d) => at(`f${d}`, `2026-12-2${d}T04:00:00Z`, { offsite: false, failed: true }))
    const good = at('good', '2026-12-10T04:00:00Z')
    expect(expired([...rows, good], keep(), 100).sort()).toEqual(['f1', 'f2'])
    expect(expired([...rows, good], keep(1), 100).sort()).toEqual(['f1', 'f2'])
    expect(expired([...rows, good], keep(), 1).sort()).toEqual(['f1', 'f2', 'f3', 'f4'])
    expect(expired([{ ...rows[0]!, locked: true }, ...rows.slice(1), good], keep(), 1)).not.toContain('f1')
  })

  async function nightly(server: string, node: string, dest: string | null, n: number, state: string | null, from = 0) {
    for (let i = 0; i < n; i++) {
      const id = crypto.randomUUID()
      files.set(id, new Uint8Array(10))
      await sql`insert into backups (uuid, server_id, node_id, destination_id, daemon_id, name, source, via, bytes, ok, created_at, completed_at, upload_state) values (${id}::uuid, ${server}, ${node}, ${dest}, ${id}, ${`n${from + i}`}, 'schedule', 'panel', 10, true, now() - make_interval(hours => ${from + i}), now(), ${state})`
    }
  }

  test('unsent backups go even when the storage refuses everything', async () => {
    const w = await setup()
    await sql`update servers set backup_limit = 50`
    await nightly(w.server.id, w.node, w.dest, 6, 'failed')
    await sql`update backups set object = ${{ key: 'x', bucket: 'backups', endpoint: s3.endpoint }}, upload_id = 'gone' where name = 'n5'`
    s3.state.refuse = () => s3.xml('InvalidAccessKeyId', 403)
    expect(await pruneBackups()).toBe(3)
    expect(files.size).toBe(3)
    expect((await sql`select name from backups order by name`).map((r: { name: string }) => r.name)).toEqual(['n0', 'n1', 'n2'])
    expect(await sql`select 1 from backup_removals`).toHaveLength(1)
  })

  test('the limit counts for the whole server, not for each storage', async () => {
    const w = await setup()
    await sql`update servers set backup_limit = 3`
    await nightly(w.server.id, w.node, null, 3, null)
    await nightly(w.server.id, w.node, w.dest, 3, 'failed', 3)
    await pruneBackups()
    expect((await sql`select name from backups order by name`).map((r: { name: string }) => r.name)).toEqual(['n0', 'n1', 'n2'])
  })

  test('one scheduled backup that can not be saved does not stop the others', async () => {
    const w = await setup()
    await sql`update nodes set token_enc = '\\x00', last_seen_at = now()`
    await sql.unsafe(`create function no_bad() returns trigger language plpgsql as $$ begin if new.name = 'Bad' then raise exception 'no'; end if; return new; end $$; create trigger no_bad before insert on backups for each row execute function no_bad()`)
    try {
      reply('GET /api/backups/scheduled', ['Bad', 'Good'].map((schedule) => ({ id: crypto.randomUUID(), server: w.server.uuid, schedule, created_at: 1_766_000_000, bytes: 1, adapter: 's3', sha256: 'x' })))
      expect(await adoptScheduled()).toBe(1)
    } finally {
      await sql.unsafe('drop trigger no_bad on backups; drop function no_bad()')
    }
    expect((await sql`select name from backups`).map((r: { name: string }) => r.name)).toEqual(['Good'])
  })

  test('a server with very many old backups leaves room for the others', async () => {
    const w = await setup()
    await sql`update servers set backup_limit = 1`
    const [other] = await sql`insert into servers (owner_id, node_id, template_id, name, game, software, memory_mib, disk_mib, cpu_pct, startup, image, backup_limit) select owner_id, node_id, template_id, 'Second', game, software, 1024, 1024, 100, startup, image, 1 from servers limit 1 returning id::text`
    await nightly(w.server.id, w.node, null, 130, null)
    await nightly(other.id, w.node, null, 6, null)
    expect(await pruneBackups()).toBe(100)
    const left = async (id: string) => (await sql`select count(*)::int as n from backups where server_id = ${id}`)[0].n
    expect([await left(w.server.id), await left(other.id)]).toEqual([35, 1])
  })

  test('a storage that does not answer is asked once per round', async () => {
    const w = await setup()
    for (let i = 0; i < 5; i++) await sql`insert into backup_removals (destination_id, object) values (${w.dest}, ${{ key: `k${i}`, bucket: 'backups', endpoint: s3.endpoint }})`
    s3.state.refuse = () => new Response('busy', { status: 503 })
    s3.seen.length = 0
    expect(await clearRemovals()).toBe(0)
    expect(s3.seen).toHaveLength(1)
    expect(await sql`select 1 from backup_removals where next_at <= now()`).toHaveLength(0)
  })

  test('scheduled backups are picked up, sent and pruned, and manual ones stay', async () => {
    const w = await setup(100, { keepDaily: 1 })
    await sql`update nodes set token_enc = '\\x00', last_seen_at = now()`
    await make(w.cookie, { name: 'By hand' })
    const ids = [crypto.randomUUID(), crypto.randomUUID()]
    for (const id of ids) files.set(id, new Uint8Array(100).fill(1))
    reply('GET /api/backups/scheduled', ids.map((id, i) => ({ id, server: w.server.uuid, schedule: 'Nightly', created_at: 1_766_000_000 - i * 86400, bytes: 100, adapter: 'archive', sha256: createHash('sha256').update(files.get(id)!).digest('hex') })))
    expect(await adoptScheduled()).toBe(2)
    await settled()
    expect(await adoptScheduled()).toBe(0)
    expect(s3.objects.size).toBe(3)
    expect(await pruneBackups()).toBe(1)
    const left = await list(w.cookie)
    expect(left.map((b: { name: string }) => b.name).sort()).toEqual(['By hand', 'Nightly'])
    expect(s3.objects.size).toBe(2)
  })
})

describe('testing a storage', () => {
  const run = async (dest: string) => api('POST', `/admin/backup-destinations/${dest}/test`, { cookie: await signIn((await user({ admin: true })).id) })

  test('the panel checks first and the node second', async () => {
    const w = await setup()
    expect((await run(w.dest)).data).toMatchObject({ ok: true, node: null })
    await sql`update nodes set token_enc = '\\x00', last_seen_at = now()`
    const date = new Date().toUTCString()
    reply('POST /api/backups/test', { now: Math.floor(Date.now() / 1000), steps: ['write', 'read', 'delete'].map((step) => ({ step, ok: true, date })) })
    expect((await run(w.dest)).data).toMatchObject({ ok: true, node: 'Falkenstein 1' })
    expect(calls.at(-1)).toMatchObject({ path: '/api/backups/test', body: { private: true } })
    reply('POST /api/backups/test', { now: 0, steps: [{ step: 'write', ok: false, fault: { kind: 'timeout' } }] })
    const r = await run(w.dest)
    expect(r.data.ok).toBe(false)
    expect(r.data.message).toStartWith('Falkenstein 1 got no answer')
    s3.state.refuse = () => s3.xml('InvalidAccessKeyId', 403)
    expect((await run(w.dest)).data).toMatchObject({ ok: false, node: null })
    expect(s3.uploads.size).toBe(0)
  })
})

test('two workers never send the same backup at once', async () => {
  const w = await setup()
  const { data } = await make(w.cookie)
  await sql`update backups set upload_state = 'waiting', busy_until = now() + interval '1 minute' where id = ${data.id}`
  s3.seen.length = 0
  await send(data.id)
  expect(s3.seen).toEqual([])
})
