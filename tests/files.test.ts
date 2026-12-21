import { describe, expect, test } from 'bun:test'
import { sql } from '../src/lib/db'
import { ApiError } from '../src/lib/http'
import { cleanPath, PART } from '../src/routes/files'
import { api, calls, reply, sendBytes, signIn, user, world } from './helpers'

async function member(serverId: string, permissions: string[]) {
  const u = await user()
  await sql`insert into server_members (server_id, user_id, permissions) values (${serverId}, ${u.id}, ${sql.array(permissions, 'TEXT')})`
  return { ...u, cookie: await signIn(u.id) }
}

const events = async () => (await sql`select event, subject from activity order by id`).map((r: { event: string; subject: string }) => r.event)

describe('paths', () => {
  test('are normalised and kept inside the server', () => {
    expect(cleanPath('plugins/../world//region/./r.0.0.mca')).toBe('/world/region/r.0.0.mca')
    expect(cleanPath('/')).toBe('/')
    expect(cleanPath('a\\b')).toBe('/a/b')
    expect(cleanPath(undefined, 'directory', '/')).toBe('/')
    expect(() => cleanPath('../etc/passwd')).toThrow()
    expect(() => cleanPath('/a/../../b')).toThrow()
    expect(() => cleanPath('a\0b')).toThrow()
    expect(() => cleanPath(5)).toThrow()
  })
})

describe('files', () => {
  test('list passes the directory and camelCases entries', async () => {
    const w = await world()
    reply('GET /api/servers/.*/files/list-directory', [{ name: 'server.properties', kind: 'file', size: 12, mode: 420, modified_ts: 1 }])
    const r = await api('GET', '/servers/smp00001/files?directory=plugins/../world', { cookie: w.cookie })
    expect(r.status).toBe(200)
    expect(r.data).toEqual({ directory: '/world', items: [{ name: 'server.properties', kind: 'file', size: 12, mode: 420, modifiedTs: 1 }] })
    expect(calls.at(-1)).toMatchObject({ method: 'GET', path: `/api/servers/${w.server.uuid}/files/list-directory`, query: { directory: '/world' } })
    expect((await api('GET', '/servers/smp00001/files?directory=../../', { cookie: w.cookie })).status).toBe(422)
  })

  test('contents read and write go through as raw text', async () => {
    const w = await world()
    reply('GET /api/servers/.*/files/contents', 'motd=Hello\n')
    const r = await api('GET', '/servers/smp00001/files/contents?file=server.properties', { cookie: w.cookie })
    expect(r.data).toEqual({ file: '/server.properties', content: 'motd=Hello\n' })
    reply('GET /api/servers/.*/files/contents', { a: 1 })
    expect((await api('GET', '/servers/smp00001/files/contents?file=ops.json', { cookie: w.cookie })).data.content).toBe('{"a":1}')
    const put = await api('PUT', '/servers/smp00001/files/contents', { cookie: w.cookie, body: { file: 'server.properties', content: 'motd=Hi\n' } })
    expect(put.status).toBe(200)
    expect(calls.at(-1)).toMatchObject({ method: 'POST', path: `/api/servers/${w.server.uuid}/files/write`, body: 'motd=Hi\n', query: { file: '/server.properties' } })
    expect(await events()).toEqual(['file.write'])
    expect((await api('PUT', '/servers/smp00001/files/contents', { cookie: w.cookie, body: { file: '/', content: '' } })).status).toBe(422)
    expect((await api('PUT', '/servers/smp00001/files/contents', { cookie: w.cookie, body: { file: 'a.txt' } })).status).toBe(422)
  })

  test('upload and download links are minted on the node', async () => {
    const w = await world()
    reply('POST /api/servers/.*/tokens', (c: any) => ({ token: 'imp1.t.s', path: c.body.kind === 'upload' ? '/upload/file?token=imp1.t.s' : '/download/file?token=imp1.t.s', expires_at: 2000000000 }))
    const up = await api('POST', '/servers/smp00001/files/upload-url', { cookie: w.cookie, body: { directory: 'plugins' } })
    expect(up.status).toBe(200)
    expect(up.data.url).toMatch(/\/api\/relay\/upload\?token=[\w-]{40,}$/)
    expect(calls.at(-1)!.body).toMatchObject({ kind: 'upload' })
    const down = await api('GET', '/servers/smp00001/files/download-url?file=world.zip', { cookie: w.cookie })
    expect(down.data.url).toMatch(/\/api\/relay\/download\?token=[\w-]{40,}$/)
    expect(calls.at(-1)!.body).toMatchObject({ kind: 'download', file: '/world.zip' })
    expect(Date.parse(down.data.expiresAt)).toBeLessThanOrEqual(Date.now() + 300_000)
  })

  test('folder, rename, copy, chmod', async () => {
    const w = await world()
    expect((await api('POST', '/servers/smp00001/files/folder', { cookie: w.cookie, body: { path: '/plugins', name: 'Essentials' } })).status).toBe(200)
    expect(calls.at(-1)!.body).toEqual({ name: 'Essentials', path: '/plugins' })
    expect((await api('POST', '/servers/smp00001/files/folder', { cookie: w.cookie, body: { name: 'a/b' } })).status).toBe(422)
    reply('PUT /api/servers/.*/files/rename', { renamed: 1 })
    const ren = await api('PUT', '/servers/smp00001/files/rename', { cookie: w.cookie, body: { root: '/', files: [{ from: 'a.txt', to: 'b/a.txt' }] } })
    expect(ren.data.renamed).toBe(1)
    expect(calls.at(-1)!.body).toEqual({ root: '/', files: [{ from: 'a.txt', to: 'b/a.txt' }] })
    expect((await api('PUT', '/servers/smp00001/files/rename', { cookie: w.cookie, body: { files: [{ from: 'a', to: '../../x' }] } })).status).toBe(422)
    reply('POST /api/servers/.*/files/copy', { path: '/a copy.txt' })
    expect((await api('POST', '/servers/smp00001/files/copy', { cookie: w.cookie, body: { location: 'a.txt' } })).data.path).toBe('/a copy.txt')
    expect((await api('POST', '/servers/smp00001/files/chmod', { cookie: w.cookie, body: { files: [{ file: 'start.sh', mode: '755' }] } })).status).toBe(200)
    expect((await api('POST', '/servers/smp00001/files/chmod', { cookie: w.cookie, body: { files: [{ file: 'start.sh', mode: 'rwx' }] } })).status).toBe(422)
    expect(await events()).toEqual(['file.folder', 'file.rename', 'file.copy'])
  })

  test('delete, compress, decompress, pull log activity', async () => {
    const w = await world()
    await api('POST', '/servers/smp00001/files/delete', { cookie: w.cookie, body: { root: '/logs', files: ['old.log'] } })
    expect(calls.at(-1)!.body).toEqual({ root: '/logs', files: ['old.log'], trash: true })
    reply('POST /api/servers/.*/files/compress', { path: '/world.tar.gz' })
    const comp = await api('POST', '/servers/smp00001/files/compress', { cookie: w.cookie, body: { files: ['world'], format: 'zip' } })
    expect(comp.data.path).toBe('/world.tar.gz')
    expect(calls.at(-1)!.body).toEqual({ root: '/', files: ['world'], format: 'zip' })
    expect((await api('POST', '/servers/smp00001/files/compress', { cookie: w.cookie, body: { files: ['world'], format: 'rar' } })).status).toBe(422)
    reply('POST /api/servers/.*/files/decompress', { entries: 5 })
    expect((await api('POST', '/servers/smp00001/files/decompress', { cookie: w.cookie, body: { file: 'world.zip' } })).data.entries).toBe(5)
    reply('POST /api/servers/.*/files/pull', { path: '/plugins/x.jar', bytes: 10 })
    const pull = await api('POST', '/servers/smp00001/files/pull', { cookie: w.cookie, body: { root: 'plugins', url: 'https://cdn.example.com/x.jar', fileName: 'x.jar' } })
    expect(pull.data).toEqual({ path: '/plugins/x.jar', bytes: 10 })
    expect(calls.at(-1)!.body).toEqual({ root: '/plugins', url: 'https://cdn.example.com/x.jar', file_name: 'x.jar' })
    expect((await api('POST', '/servers/smp00001/files/pull', { cookie: w.cookie, body: { url: 'file:///etc/passwd' } })).status).toBe(422)
    expect(await events()).toEqual(['file.delete', 'file.compress', 'file.decompress', 'file.pull'])
  })

  test('search, sizes and trash', async () => {
    const w = await world()
    reply('GET /api/servers/.*/files/search', [{ path: '/a.yml', directory: false, bytes: 3, matches: 1 }])
    expect((await api('GET', '/servers/smp00001/files/search?query=motd&content=1', { cookie: w.cookie })).data).toEqual([{ path: '/a.yml', directory: false, bytes: 3, matches: 1 }])
    expect(calls.at(-1)!.query).toEqual({ root: '/', query: 'motd', include_content: 'true', limit: '100' })
    expect((await api('GET', '/servers/smp00001/files/search', { cookie: w.cookie })).status).toBe(422)
    reply('GET /api/servers/.*/files/directory-sizes', [{ path: '/world', bytes: 100 }])
    expect((await api('GET', '/servers/smp00001/files/sizes', { cookie: w.cookie })).data).toEqual([{ path: '/world', bytes: 100 }])
    reply('GET /api/servers/.*/files/trash', [{ id: 'abc-1', path: '/old.log', deleted_at: 1700000000, bytes: 4, directory: false }])
    expect((await api('GET', '/servers/smp00001/files/trash', { cookie: w.cookie })).data[0]).toEqual({ id: 'abc-1', path: '/old.log', bytes: 4, directory: false, deletedAt: new Date(1700000000000).toISOString() })
    reply('POST /api/servers/.*/files/trash/.*/restore', { path: '/old.log' })
    expect((await api('POST', '/servers/smp00001/files/trash/abc-1/restore', { cookie: w.cookie })).data.path).toBe('/old.log')
    expect((await api('POST', '/servers/smp00001/files/trash/a%2F..%2Fb/restore', { cookie: w.cookie })).status).toBe(404)
    reply('DELETE /api/servers/.*/files/trash', { removed: 3 })
    expect((await api('DELETE', '/servers/smp00001/files/trash', { cookie: w.cookie })).data.removed).toBe(3)
  })

  test('one trashed item can be deleted for good', async () => {
    const w = await world()
    reply('GET /api/servers/.*/files/trash', [{ id: 'abc-1', path: '/old.log', deleted_at: 1, bytes: 4, directory: false }])
    expect((await api('DELETE', '/servers/smp00001/files/trash/abc-1', { cookie: w.cookie })).status).toBe(204)
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', path: `/api/servers/${w.server.uuid}/files/trash/abc-1` })
    expect((await api('DELETE', '/servers/smp00001/files/trash/abc-2', { cookie: w.cookie })).status).toBe(404)
    expect(await sql`select event, subject from activity`).toEqual([{ event: 'file.trash.delete', subject: '/old.log' }])
    const writer = await member(w.server.id, ['files.read', 'files.write'])
    expect((await api('DELETE', '/servers/smp00001/files/trash/abc-1', { cookie: writer.cookie })).status).toBe(403)
  })

  test('a folder that takes long to copy goes on as a job', async () => {
    const w = await world()
    const task = '6d3c1f0e-8a4b-4c55-9f61-2b9e6f0f7a11'
    reply('POST /api/servers/.*/files/copy', { task, kind: 'copy', state: 'running' })
    reply('GET /api/servers/.*/tasks/.*', { task, kind: 'copy', state: 'done', result: { path: '/world copy' } })
    expect((await api('POST', '/servers/smp00001/files/copy', { cookie: w.cookie, body: { location: '/world' } })).data).toEqual({ path: '/world copy' })
    expect((await api('GET', `/servers/smp00001/files/tasks/${task}`, { cookie: w.cookie })).data).toMatchObject({ kind: 'copy', state: 'done', result: { path: '/world copy' } })
  })

  test('big uploads go in parts and can go on', async () => {
    const w = await world()
    const id = '0b1f1c86-57f6-4d8c-8f0e-6d1f0f7a1122'
    const start = () => api('POST', '/servers/smp00001/files/uploads', { cookie: w.cookie, body: { path: 'world.zip', size: 20 } })
    expect((await start()).data.error.code).toBe('not_supported')
    await sql`update nodes set facts = ${{ features: ['upload-parts'] }}`
    reply('POST /api/servers/.*/uploads', { id, offset: 0, size: 20, done: false })
    const made = await start()
    expect([made.status, made.data]).toEqual([201, { id, offset: 0, size: 20, part: PART, done: false }])
    const put = (offset: number, bytes: Uint8Array) => sendBytes('PUT', `/servers/smp00001/files/uploads/${id}?offset=${offset}`, bytes, w.cookie)
    reply('POST /api/servers/.*/uploads/.*', JSON.stringify({ id, offset: 5, done: false }))
    expect((await put(0, new Uint8Array(5))).data).toEqual({ id, offset: 5, done: false })
    expect(calls.at(-1)).toMatchObject({ method: 'POST', query: { offset: '0' } })
    expect((await put(5, new Uint8Array())).status).toBe(422)
    expect((await put(5, new Uint8Array(PART + 1))).status).toBe(422)
    reply('GET /api/servers/.*/uploads/.*', { id, offset: 5, size: 20 })
    expect((await api('GET', `/servers/smp00001/files/uploads/${id}`, { cookie: w.cookie })).data.offset).toBe(5)
    reply('GET /api/servers/.*/uploads/.*', () => {
      throw new ApiError(502, 'daemon_error', 'this upload is over or was never started')
    })
    expect((await api('GET', `/servers/smp00001/files/uploads/${id}`, { cookie: w.cookie })).data.error.code).toBe('upload_gone')
    expect((await api('DELETE', `/servers/smp00001/files/uploads/${id}`, { cookie: w.cookie })).status).toBe(204)
    expect((await api('GET', '/servers/smp00001/files/uploads/..%2Fx', { cookie: w.cookie })).status).toBe(404)
    const reader = await member(w.server.id, ['files.read'])
    expect((await sendBytes('PUT', `/servers/smp00001/files/uploads/${id}?offset=0`, new Uint8Array(1), reader.cookie)).status).toBe(403)
  })

  test('permissions: member without the permission gets 403, stranger 404', async () => {
    const w = await world()
    const reader = await member(w.server.id, ['files.read'])
    expect((await api('GET', '/servers/smp00001/files', { cookie: reader.cookie })).status).toBe(200)
    expect((await api('GET', '/servers/smp00001/files/contents?file=a', { cookie: reader.cookie })).status).toBe(403)
    expect((await api('PUT', '/servers/smp00001/files/contents', { cookie: reader.cookie, body: { file: 'a', content: '' } })).status).toBe(403)
    expect((await api('POST', '/servers/smp00001/files/delete', { cookie: reader.cookie, body: { files: ['a'] } })).status).toBe(403)
    expect((await api('POST', '/servers/smp00001/files/compress', { cookie: reader.cookie, body: { files: ['a'] } })).status).toBe(403)
    expect((await api('DELETE', '/servers/smp00001/files/trash', { cookie: reader.cookie })).status).toBe(403)
    const u = await user()
    const cookie = await signIn(u.id)
    expect((await api('GET', '/servers/smp00001/files', { cookie })).status).toBe(404)
  })
})
