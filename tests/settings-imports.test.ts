import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { open } from '../src/lib/crypto'
import { sql } from '../src/lib/db'
import { useResolver } from '../src/lib/dns'
import { ApiError } from '../src/lib/http'
import { settled } from '../src/routes/settings/imports'
import { api, calls, reply, signIn, user, world } from './helpers'

async function member(serverId: string, permissions: string[]) {
  const u = await user()
  await sql`insert into server_members (server_id, user_id, permissions) values (${serverId}, ${u.id}, ${permissions})`
  return { ...u, cookie: await signIn(u.id) }
}

const hosts: Record<string, string[]> = { 'files.oldhost.com': ['45.137.98.20'], 'cdn.example.com': ['93.184.216.34'], 'internal.example.com': ['10.0.0.5'] }

beforeEach(() =>
  useResolver({
    resolve4: async (h) => hosts[h] ?? [],
    resolve6: async () => [],
    resolveCname: async () => [],
    resolveSrv: async () => [],
    resolveTxt: async () => [],
  }),
)
afterEach(() => useResolver())

describe('import profiles', () => {
  test('save, keep secrets, update and remove', async () => {
    const w = await world()
    const put = await api('PUT', '/servers/smp00001/imports/profiles', { cookie: w.cookie, body: { profiles: [{ name: 'Old host', protocol: 'sftp', host: 'files.oldhost.com', port: 2022, username: 'smp_4821', secret: 'p4ss' }] } })
    expect(put.status).toBe(200)
    const p = put.data.items[0]
    expect(p).toMatchObject({ name: 'Old host', protocol: 'sftp', host: 'files.oldhost.com', port: 2022, username: 'smp_4821', path: '/', keyAuth: false, hasSecret: true })
    expect(JSON.stringify(put.data)).not.toContain('p4ss')
    const [row] = await sql`select secret_enc from import_profiles`
    expect(await open(row.secret_enc)).toBe('p4ss')
    const again = await api('PUT', '/servers/smp00001/imports/profiles', { cookie: w.cookie, body: { profiles: [{ ...p, name: 'Renamed' }, { name: 'FTP', protocol: 'ftp', host: 'cdn.example.com', username: 'u' }] } })
    expect(again.data.items.map((x: any) => [x.name, x.hasSecret, x.port])).toEqual([['Renamed', true, 2022], ['FTP', false, 21]])
    const cleared = await api('PUT', '/servers/smp00001/imports/profiles', { cookie: w.cookie, body: { profiles: [{ ...p, secret: null }] } })
    expect(cleared.data.items).toEqual([{ ...p, hasSecret: false }])
    expect((await api('GET', '/servers/smp00001/imports/profiles', { cookie: w.cookie })).data.items.length).toBe(1)
    expect((await api('PUT', '/servers/smp00001/imports/profiles', { cookie: w.cookie, body: { profiles: [] } })).data.items).toEqual([])
  })

  test('validation', async () => {
    const w = await world()
    const put = (profiles: unknown) => api('PUT', '/servers/smp00001/imports/profiles', { cookie: w.cookie, body: { profiles } })
    expect((await put('nope')).status).toBe(422)
    expect((await put([{ name: 'x', protocol: 'scp', host: 'a.com', username: 'u' }])).status).toBe(422)
    expect((await put([{ name: 'x', host: 'a b', username: 'u' }])).status).toBe(422)
    expect((await put([{ name: 'x', host: 'a.com', username: 'u', path: '../etc' }])).status).toBe(422)
    expect((await put([{ id: '999', name: 'x', host: 'a.com', username: 'u' }])).status).toBe(422)
    expect((await put(Array.from({ length: 11 }, (_, i) => ({ name: `p${i}`, host: 'a.com', username: 'u' })))).status).toBe(422)
  })
})

describe('import test and run', () => {
  test('private hosts are refused after DNS, SFTP is not supported yet', async () => {
    const w = await world()
    const t = (body: unknown) => api('POST', '/servers/smp00001/imports/test', { cookie: w.cookie, body })
    expect((await t({ protocol: 'sftp', host: 'internal.example.com', port: 22, username: 'u' })).status).toBe(422)
    expect((await t({ protocol: 'sftp', host: '127.0.0.1', username: 'u' })).data.error.message).toContain('private network')
    const ok = await t({ protocol: 'sftp', host: 'files.oldhost.com', username: 'u' })
    expect(ok.status).toBe(503)
    expect(ok.data.error.code).toBe('not_supported')
    expect((await t({ url: 'http://internal.example.com/world.zip' })).status).toBe(422)
    expect((await t({ url: 'https://cdn.example.com/world.zip' })).data).toEqual({ ok: true, kind: 'url', url: 'https://cdn.example.com/world.zip' })
    const run = await api('POST', '/servers/smp00001/imports', { cookie: w.cookie, body: { protocol: 'sftp', host: 'files.oldhost.com', username: 'u' } })
    expect(run.status).toBe(503)
    expect((await sql`select 1 from imports`).length).toBe(0)
    expect(calls.length).toBe(0)
  })

  test('saved profiles are checked too', async () => {
    const w = await world()
    await sql`insert into import_profiles (server_id, name, protocol, host, port, username) values (${w.server.id}, 'bad', 'sftp', 'internal.example.com', 22, 'u')`
    const [p] = await sql`select id::text from import_profiles`
    expect((await api('POST', '/servers/smp00001/imports/test', { cookie: w.cookie, body: { profile: p.id } })).status).toBe(422)
  })

  test('URL imports pull, unpack and finish', async () => {
    const w = await world()
    reply('POST /api/servers/.*/files/pull', { path: '/world/world.zip', bytes: 4096 })
    const r = await api('POST', '/servers/smp00001/imports', { cookie: w.cookie, body: { url: 'https://cdn.example.com/world.zip', targetDir: '/world' } })
    expect(r.status).toBe(202)
    expect(r.data).toMatchObject({ status: 'running', bytesDone: 0, targetDir: '/world', error: null, finishedAt: null })
    await settled(r.data.id)
    const list = await api('GET', '/servers/smp00001/imports', { cookie: w.cookie })
    expect(list.status).toBe(200)
    expect(list.data.items).toHaveLength(1)
    expect(list.data.items[0]).toMatchObject({ id: r.data.id, status: 'done', bytesDone: 4096, targetDir: '/world', error: null })
    expect(list.data.items[0].finishedAt).not.toBeNull()
    const u = w.server.uuid
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([`POST /api/servers/${u}/files/create-directory`, `POST /api/servers/${u}/files/pull`, `POST /api/servers/${u}/files/decompress`, `POST /api/servers/${u}/files/delete`])
    expect(calls[1]!.body).toEqual({ root: '/world', url: 'https://cdn.example.com/world.zip' })
    expect(calls[2]!.body).toEqual({ root: '/world', file: 'world.zip' })
  })

  test('a failed pull is recorded and the next import can start', async () => {
    const w = await world()
    reply('POST /api/servers/.*/files/pull', () => {
      throw new ApiError(502, 'daemon_error', 'https://cdn.example.com/x.jar answered 404 Not Found')
    })
    const r = await api('POST', '/servers/smp00001/imports', { cookie: w.cookie, body: { url: 'https://cdn.example.com/x.jar' } })
    expect(r.status).toBe(202)
    await settled(r.data.id)
    const [row] = await sql`select status, error from imports where id = ${r.data.id}`
    expect(row.status).toBe('failed')
    expect(row.error).toContain('404')
    expect(calls.some((c) => c.path.endsWith('decompress'))).toBe(false)
    const next = await api('POST', '/servers/smp00001/imports', { cookie: w.cookie, body: { url: 'https://cdn.example.com/y.jar' } })
    expect(next.status).toBe(202)
    await settled(next.data.id)
  })

  test('cancel only stops running imports', async () => {
    const w = await world()
    const [running] = await sql`insert into imports (server_id, source_url, status) values (${w.server.id}, 'https://cdn.example.com/a.zip', 'running') returning id::text`
    expect((await api('POST', '/servers/smp00001/imports', { cookie: w.cookie, body: { url: 'https://cdn.example.com/b.zip' } })).status).toBe(409)
    expect((await api('DELETE', `/servers/smp00001/imports/${running.id}`, { cookie: w.cookie })).status).toBe(204)
    expect((await sql`select status from imports`)[0].status).toBe('cancelled')
    expect((await api('DELETE', `/servers/smp00001/imports/${running.id}`, { cookie: w.cookie })).status).toBe(409)
    expect((await api('DELETE', '/servers/smp00001/imports/424242', { cookie: w.cookie })).status).toBe(404)
  })

  test('cancel aborts a running import between steps', async () => {
    const w = await world()
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    reply('POST /api/servers/.*/files/pull', async () => {
      await gate
      return { path: '/world.zip', bytes: 10 }
    })
    const r = await api('POST', '/servers/smp00001/imports', { cookie: w.cookie, body: { url: 'https://cdn.example.com/world.zip' } })
    expect(r.status).toBe(202)
    for (let i = 0; i < 100 && !calls.some((c) => c.path.endsWith('files/pull')); i++) await Bun.sleep(5)
    expect((await api('DELETE', `/servers/smp00001/imports/${r.data.id}`, { cookie: w.cookie })).status).toBe(204)
    release()
    await settled(r.data.id)
    const [row] = await sql`select status, bytes_done from imports where id = ${r.data.id}`
    expect(row.status).toBe('cancelled')
    expect(Number(row.bytes_done)).toBe(0)
    expect(calls.some((c) => c.path.endsWith('decompress'))).toBe(false)
  })

  test('needs settings.import', async () => {
    const w = await world()
    const m = await member(w.server.id, ['files.write'])
    expect((await api('GET', '/servers/smp00001/imports/profiles', { cookie: m.cookie })).status).toBe(403)
    expect((await api('GET', '/servers/smp00001/imports', { cookie: m.cookie })).status).toBe(403)
    expect((await api('POST', '/servers/smp00001/imports', { cookie: m.cookie, body: { url: 'https://cdn.example.com/a.zip' } })).status).toBe(403)
  })
})

describe('import from another host', () => {
  const ready = async () => {
    const w = await world()
    await sql`update nodes set facts = ${{ features: ['remote-import'] }}`
    return w
  }
  const key = `SHA256:${'a'.repeat(43)}`
  const other = `SHA256:${'b'.repeat(43)}`
  const source = { protocol: 'sftp', host: 'files.oldhost.com', username: 'u', secret: 'p4ss-word', path: '/server' }
  const trusts = (serverId: string) => sql`insert into import_hosts (server_id, host, port, fingerprint) values (${serverId}, 'files.oldhost.com', 22, ${key})`

  test('lists the folder without giving the password back', async () => {
    const w = await ready()
    await trusts(w.server.id)
    reply('POST /api/servers/.*/remote/list', { files: [{ name: 'world', size: 0, kind: 'directory' }, { name: 'server.jar', size: 5, kind: 'file' }] })
    const r = await api('POST', '/servers/smp00001/imports/test', { cookie: w.cookie, body: source })
    expect(r.data).toEqual({ ok: true, kind: 'remote', path: '/server', files: [{ name: 'world', size: 0, kind: 'directory' }, { name: 'server.jar', size: 5, kind: 'file' }] })
    expect(calls[0]!.body).toEqual({ source: { protocol: 'sftp', host: 'files.oldhost.com', port: 22, username: 'u', password: 'p4ss-word', private_key: null, path: '/server', host_key: key } })
  })

  test('a new host is shown first, then trusted, and a changed key is refused', async () => {
    const w = await ready()
    const look = (body: Record<string, unknown> = {}) => api('POST', '/servers/smp00001/imports/test', { cookie: w.cookie, body: { ...source, ...body } })
    const start = (body: Record<string, unknown> = {}) => api('POST', '/servers/smp00001/imports', { cookie: w.cookie, body: { ...source, ...body } })
    let shown = key
    reply('POST /api/servers/.*/remote/list', (c: { body?: unknown }) => {
      const given = (c.body as { source: { host_key?: string } }).source.host_key
      return given === shown ? { files: [{ name: 'world', size: 0, kind: 'directory' }] } : { files: [], stranger: { fingerprint: shown, kind: 'ssh-ed25519' } }
    })
    expect((await look()).data).toEqual({ ok: false, kind: 'host-key', hostKey: { fingerprint: key, kind: 'ssh-ed25519' }, trusted: null })
    expect((await start()).data.error.code).toBe('host_key_unknown')
    expect((await look({ hostKey: 'yes' })).status).toBe(422)
    expect((await look({ hostKey: other })).data.kind).toBe('host-key')
    expect(await sql`select 1 from import_hosts`).toHaveLength(0)
    expect((await look({ hostKey: key })).data).toMatchObject({ ok: true, kind: 'remote' })
    expect((await sql`select host, port, fingerprint from import_hosts`)[0]).toEqual({ host: 'files.oldhost.com', port: 22, fingerprint: key })
    expect((await look()).data.ok).toBe(true)

    shown = other
    expect((await look({ hostKey: other })).data).toEqual({ ok: false, kind: 'host-key', hostKey: { fingerprint: other, kind: 'ssh-ed25519' }, trusted: key })
    expect((await start({ hostKey: other })).data.error.code).toBe('host_key_changed')
    expect(await sql`select 1 from imports`).toHaveLength(0)
    expect((await api('DELETE', '/servers/smp00001/imports/hosts/files.oldhost.com?port=22', { cookie: w.cookie })).status).toBe(204)
    expect((await api('DELETE', '/servers/smp00001/imports/hosts/files.oldhost.com', { cookie: w.cookie })).status).toBe(404)
    expect((await look({ hostKey: other })).data.ok).toBe(true)
  })

  test('the list says whether the node can do it', async () => {
    const w = await world()
    expect((await api('GET', '/servers/smp00001/imports', { cookie: w.cookie })).data).toEqual({ items: [], remote: false })
    await sql`update nodes set facts = ${{ features: ['remote-import'] }}`
    expect((await api('GET', '/servers/smp00001/imports', { cookie: w.cookie })).data.remote).toBe(true)
  })

  test('FTP needs no key', async () => {
    const w = await ready()
    reply('POST /api/servers/.*/remote/list', { files: [] })
    expect((await api('POST', '/servers/smp00001/imports/test', { cookie: w.cookie, body: { ...source, protocol: 'ftp' } })).data.ok).toBe(true)
    expect(JSON.stringify(calls[0]!.body)).not.toContain('host_key')
  })

  test('a link import keeps files when asked, on a node that can', async () => {
    const w = await ready()
    const body = { url: 'https://cdn.example.com/world.zip', overwrite: false }
    expect((await api('POST', '/servers/smp00001/imports', { cookie: w.cookie, body })).data.error.code).toBe('not_supported')
    await sql`update nodes set facts = ${{ features: ['keep-files'] }}`
    reply('POST /api/servers/.*/files/pull', { path: '/world.zip', bytes: 10 })
    reply('POST /api/servers/.*/files/decompress', { entries: 4, skipped: 2 })
    const r = await api('POST', '/servers/smp00001/imports', { cookie: w.cookie, body })
    await settled(r.data.id)
    expect(calls.filter((x) => /pull|decompress/.test(x.path)).map((x) => (x.body as { overwrite?: boolean }).overwrite)).toEqual([false, false])
    expect((await api('GET', '/servers/smp00001/imports', { cookie: w.cookie })).data.items[0]).toMatchObject({ status: 'done', overwrite: false, filesSkipped: 2 })
  })

  test('rar files are not taken for something the node can open', async () => {
    const w = await ready()
    const start = (url: string, extract?: boolean) => api('POST', '/servers/smp00001/imports', { cookie: w.cookie, body: { url, extract } })
    expect((await start('https://cdn.example.com/world.rar', true)).status).toBe(422)
    reply('POST /api/servers/.*/files/pull', { path: '/world.rar', bytes: 10 })
    const r = await start('https://cdn.example.com/download?id=5', true)
    await settled(r.data.id)
    expect((await sql`select status, error from imports`)[0]).toMatchObject({ status: 'failed' })
    expect((await sql`select error from imports`)[0].error).toContain('rar')
    expect(calls.some((x) => x.path.endsWith('decompress'))).toBe(false)
  })

  test('runs as a job with progress, from a saved connection', async () => {
    const w = await ready()
    await trusts(w.server.id)
    const saved = await api('PUT', '/servers/smp00001/imports/profiles', { cookie: w.cookie, body: { profiles: [{ name: 'Old', ...source }] } })
    calls.length = 0
    reply('POST /api/servers/.*/remote/import', { task: '6d3c1f0e-8a4b-4c55-9f61-2b9e6f0f7a11', kind: 'remote', state: 'running' })
    reply('GET /api/servers/.*/tasks/.*', { task: '6d3c1f0e-8a4b-4c55-9f61-2b9e6f0f7a11', kind: 'remote', state: 'done', progress: { bytes_done: 50, bytes_total: 50, files_done: 3 } })
    const r = await api('POST', '/servers/smp00001/imports', { cookie: w.cookie, body: { profile: saved.data.items[0].id, targetDir: '/' } })
    expect(r.status).toBe(202)
    await settled(r.data.id)
    expect((await api('GET', '/servers/smp00001/imports', { cookie: w.cookie })).data.items[0]).toMatchObject({ status: 'done', bytesDone: 50, bytesTotal: 50, filesDone: 3, error: null })
    const seen = JSON.stringify(await sql`select subject, properties from activity`)
    expect(seen).toContain('sftp://files.oldhost.com/server')
    expect(seen).not.toContain('p4ss-word')
  })

  test('a failed copy says why', async () => {
    const w = await ready()
    await trusts(w.server.id)
    reply('POST /api/servers/.*/remote/import', { task: '6d3c1f0e-8a4b-4c55-9f61-2b9e6f0f7a11', kind: 'remote', state: 'running' })
    reply('GET /api/servers/.*/tasks/.*', { task: '6d3c1f0e-8a4b-4c55-9f61-2b9e6f0f7a11', kind: 'remote', state: 'failed', error: 'permission denied' })
    const r = await api('POST', '/servers/smp00001/imports', { cookie: w.cookie, body: source })
    await settled(r.data.id)
    expect((await sql`select status, error from imports`)[0]).toEqual({ status: 'failed', error: 'permission denied' })
  })
})
