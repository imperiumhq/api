import { Hono } from 'hono'
import type { Context } from 'hono'
import { holdWork, readTask, taskError, taskId } from '../daemon/tasks'
import { ApiError, bad, body, bool, int, notFound, str } from '../lib/http'
import { nodeCan } from '../lib/node-features'
import { relayUrl } from '../lib/relay'
import { allow, camel, daemonOf, mint, raw } from '../lib/server-view'
import { access, log, type Access } from '../lib/servers'
import { ensureFree } from '../lib/work'
import { clientIp } from '../lib/ratelimit'

export const files = new Hono()

export function cleanPath(input: unknown, field = 'path', fallback?: string): string {
  if (input === undefined || input === null || input === '') {
    if (fallback !== undefined) return fallback
    throw bad(`${field} is required.`, field)
  }
  if (typeof input !== 'string') throw bad(`${field} must be text.`, field)
  if (input.includes('\0')) throw bad(`${field} has a character that can't be in a file name.`, field)
  if (input.length > 4096) throw bad(`${field} is too long.`, field)
  const out: string[] = []
  for (const part of input.replace(/\\/g, '/').split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (!out.length) throw bad(`${field} points outside the server's folder.`, field)
      out.pop()
      continue
    }
    out.push(part)
  }
  return `/${out.join('/')}`
}

const relative = (input: unknown, field: string) => {
  const p = cleanPath(input, field).slice(1)
  if (!p) throw bad(`${field} can't be the server's folder itself.`, field)
  return p
}

const list = (v: unknown, field: string, max = 1000) => {
  if (!Array.isArray(v) || !v.length) throw bad(`Pick at least one file.`, field)
  if (v.length > max) throw bad(`You can pick at most ${max} files at once.`, field)
  return v
}

const plainName = (v: unknown, field: string) => {
  const n = str(v, field, { max: 255 })
  if (n === '.' || n === '..' || n.includes('/') || n.includes('\\') || n.includes('\0')) throw bad(`${field} must be a plain name without slashes.`, field)
  return n
}

const at = (a: Access, rest: string) => `/api/servers/${a.server.uuid}/files/${rest}`
const ip = (c: Context) => clientIp(c) ?? undefined

files.get('/servers/:id/files', async (c) => {
  const a = await access(c, 'files.read')
  const directory = cleanPath(c.req.query('directory') ?? c.req.query('path'), 'directory', '/')
  const d = await daemonOf(a)
  const items = await d.call<unknown[]>('GET', at(a, 'list-directory'), undefined, { directory })
  return c.json({ directory, items: camel(Array.isArray(items) ? items : []) })
})

files.get('/servers/:id/files/contents', async (c) => {
  const a = await access(c, 'files.read-content')
  const file = cleanPath(c.req.query('file'), 'file')
  const content = await raw(a.server.node_id, 'GET', at(a, 'contents'), undefined, { file })
  return c.json({ file, content })
})

files.put('/servers/:id/files/contents', async (c) => {
  const a = await access(c, 'files.write')
  await ensureFree(a.server.id, { writes: true })
  const b = await body<Record<string, unknown>>(c)
  const file = cleanPath(b.file, 'file')
  if (file === '/') throw bad("file can't be the server's folder itself.", 'file')
  if (typeof b.content !== 'string') throw bad('content must be text.', 'content')
  if (b.content.length > 32 * 1024 * 1024) throw bad('That file is too big to save from the editor.', 'content')
  await raw(a.server.node_id, 'POST', at(a, 'write'), b.content, { file })
  await log(a, 'file.write', file, {}, ip(c))
  return c.json({ file })
})

export const MAX_BYTES = 16 * 1024 * 1024

export function decodeBase64(v: unknown, field: string, max = MAX_BYTES) {
  if (typeof v !== 'string') throw bad(`${field} must be base64 text.`, field)
  if (v.length > Math.ceil(max / 3) * 4 + 4) throw bad(`${field} must be at most ${max / 1024 / 1024} MB.`, field)
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(v) || v.length % 4 === 1) throw bad(`${field} must be base64 text.`, field)
  const bytes = new Uint8Array(Buffer.from(v, 'base64'))
  if (bytes.length > max) throw bad(`${field} must be at most ${max / 1024 / 1024} MB.`, field)
  return bytes
}

files.put('/servers/:id/files/bytes', async (c) => {
  const a = await access(c, 'files.write')
  await ensureFree(a.server.id, { writes: true })
  const b = await body<Record<string, unknown>>(c)
  const file = cleanPath(b.file, 'file')
  if (file === '/') throw bad("file can't be the server's folder itself.", 'file')
  const data = decodeBase64(b.data, 'data')
  await raw(a.server.node_id, 'POST', at(a, 'write'), data, { file })
  await log(a, 'file.write', file, { bytes: data.length }, ip(c))
  return c.json({ file, bytes: data.length })
})

files.post('/servers/:id/files/upload-url', async (c) => {
  const a = await access(c, 'files.write')
  await ensureFree(a.server.id, { writes: true })
  const b = await body<Record<string, unknown>>(c)
  const directory = cleanPath(b.directory ?? b.path, 'directory', '/')
  const m = await mint(a, 'upload')
  await log(a, 'file.upload', directory, {}, ip(c))
  const { url, expiresAt } = await relayUrl(c, a, 'upload', m, { directory })
  return c.json({ url, expiresAt })
})

files.get('/servers/:id/files/download-url', async (c) => {
  const a = await access(c, 'files.read-content')
  const file = cleanPath(c.req.query('file'), 'file')
  if (file === '/') throw bad("file can't be the server's folder itself.", 'file')
  const m = await mint(a, 'download', { file })
  await log(a, 'file.download', file, {}, ip(c))
  const { url, expiresAt } = await relayUrl(c, a, 'download', m)
  return c.json({ url, expiresAt })
})

export const PART = 8 * 1024 * 1024

type Part = { id?: string; offset?: number; size?: number; done?: boolean }

const uploadAt = (a: Access, id?: string) => `/api/servers/${a.server.uuid}/uploads${id ? `/${id}` : ''}`

const uploadId = (v: string) => {
  if (!/^[0-9a-f-]{36}$/.test(v)) throw notFound('That upload')
  return v
}

files.post('/servers/:id/files/uploads', async (c) => {
  const a = await access(c, 'files.write')
  await ensureFree(a.server.id, { writes: true })
  const b = await body<Record<string, unknown>>(c)
  const path = cleanPath(b.path, 'path')
  if (path === '/') throw bad("path can't be the server's folder itself.", 'path')
  const size = int(b.size, 'size', { min: 0, max: Number.MAX_SAFE_INTEGER })
  if (!(await nodeCan(a.server.node_id, 'upload-parts'))) throw new ApiError(503, 'not_supported', 'This node takes a file in one go only. Update it for big uploads that can go on after a break.')
  const r = await (await daemonOf(a)).call<Part>('POST', uploadAt(a), { path, size })
  if (typeof r?.id !== 'string') throw new ApiError(502, 'daemon_error', 'The node did not start the upload.')
  await log(a, 'file.upload', path, { bytes: size }, ip(c))
  return c.json({ id: r.id, offset: Number(r.offset) || 0, size, part: PART, done: r.done === true }, 201)
})

files.get('/servers/:id/files/uploads/:upload', async (c) => {
  const a = await access(c, 'files.write')
  const id = uploadId(c.req.param('upload'))
  const r = await (await daemonOf(a)).call<Part>('GET', uploadAt(a, id)).catch(overUpload)
  return c.json({ id, offset: Number(r?.offset) || 0, size: Number(r?.size) || 0, part: PART, done: false })
})

const overUpload = (e: unknown): never => {
  if (e instanceof ApiError && /over or was never started/.test(e.message)) throw new ApiError(404, 'upload_gone', 'The node no longer has the start of this upload. Send the file again.')
  throw e
}

files.put('/servers/:id/files/uploads/:upload', async (c) => {
  const a = await access(c, 'files.write')
  await ensureFree(a.server.id, { writes: true })
  const id = uploadId(c.req.param('upload'))
  const offset = int(c.req.query('offset'), 'offset', { min: 0, max: Number.MAX_SAFE_INTEGER })
  const bytes = new Uint8Array(await c.req.arrayBuffer())
  if (!bytes.length) throw bad('This part of the file is empty.', 'data')
  if (bytes.length > PART) throw bad(`Send at most ${PART / 1024 / 1024} MiB at a time.`, 'data')
  const text = await raw(a.server.node_id, 'POST', uploadAt(a, id), bytes, { offset: String(offset) }).catch(overUpload)
  let r: Part = {}
  try {
    r = JSON.parse(text) as Part
  } catch {}
  if (typeof r.offset !== 'number') throw new ApiError(502, 'daemon_error', 'The node did not say how much of the file it has.')
  return c.json({ id, offset: r.offset, done: r.done === true })
})

files.delete('/servers/:id/files/uploads/:upload', async (c) => {
  const a = await access(c, 'files.write')
  await (await daemonOf(a)).call('DELETE', uploadAt(a, uploadId(c.req.param('upload'))))
  return c.body(null, 204)
})

files.post('/servers/:id/files/folder', async (c) => {
  const a = await access(c, 'files.write')
  await ensureFree(a.server.id, { writes: true })
  const b = await body<Record<string, unknown>>(c)
  const path = cleanPath(b.path ?? b.root, 'path', '/')
  const name = plainName(b.name, 'name')
  const d = await daemonOf(a)
  await d.call('POST', at(a, 'create-directory'), { name, path })
  await log(a, 'file.folder', `${path === '/' ? '' : path}/${name}`, {}, ip(c))
  return c.json({ path: `${path === '/' ? '' : path}/${name}` })
})

files.put('/servers/:id/files/rename', async (c) => {
  const a = await access(c, 'files.write')
  await ensureFree(a.server.id, { writes: true })
  const b = await body<Record<string, unknown>>(c)
  const root = cleanPath(b.root, 'root', '/')
  const items = list(b.files, 'files').map((f, i) => {
    if (!f || typeof f !== 'object') throw bad('Each rename needs from and to.', `files.${i}`)
    const r = f as Record<string, unknown>
    return { from: relative(r.from, `files.${i}.from`), to: relative(r.to, `files.${i}.to`) }
  })
  const d = await daemonOf(a)
  const res = await d.call<{ renamed?: number }>('PUT', at(a, 'rename'), { root, files: items })
  await log(a, 'file.rename', root, { files: items }, ip(c))
  return c.json({ renamed: res?.renamed ?? items.length })
})

files.post('/servers/:id/files/copy', async (c) => {
  const a = await access(c, 'files.write')
  await ensureFree(a.server.id, { writes: true })
  const b = await body<Record<string, unknown>>(c)
  const location = cleanPath(b.location ?? b.file, 'location')
  if (location === '/') throw bad("location can't be the server's folder itself.", 'location')
  const d = await daemonOf(a)
  const w = await holdWork<{ path?: string }>(d, a.server.uuid, 'files/copy', { location }, holdFor(c))
  const res = 'result' in w ? w.result : null
  await log(a, 'file.copy', location, {}, ip(c))
  if ('task' in w) return c.json({ task: w.task, state: 'running' }, 202)
  return c.json({ path: res?.path ?? null })
})

files.post('/servers/:id/files/chmod', async (c) => {
  const a = await access(c, 'files.write')
  await ensureFree(a.server.id, { writes: true })
  const b = await body<Record<string, unknown>>(c)
  const root = cleanPath(b.root, 'root', '/')
  const items = list(b.files, 'files').map((f, i) => {
    if (!f || typeof f !== 'object') throw bad('Each change needs a file and a mode.', `files.${i}`)
    const r = f as Record<string, unknown>
    const mode = typeof r.mode === 'number' ? r.mode.toString(8) : str(r.mode, `files.${i}.mode`)
    if (!/^[0-7]{3,4}$/.test(mode)) throw bad('mode must look like 644 or 0755.', `files.${i}.mode`)
    return { file: relative(r.file, `files.${i}.file`), mode }
  })
  const d = await daemonOf(a)
  await d.call('POST', at(a, 'chmod'), { root, files: items })
  return c.json({ ok: true })
})

files.post('/servers/:id/files/delete', async (c) => {
  const a = await access(c, 'files.delete')
  await ensureFree(a.server.id, { writes: true })
  const b = await body<Record<string, unknown>>(c)
  const root = cleanPath(b.root, 'root', '/')
  const names = list(b.files, 'files').map((f, i) => relative(f, `files.${i}`))
  const trash = b.trash === undefined ? true : bool(b.trash, 'trash')
  const d = await daemonOf(a)
  await d.call('POST', at(a, 'delete'), { root, files: names, trash })
  await log(a, 'file.delete', root, { files: names, trash }, ip(c))
  return c.json({ ok: true })
})

const READ_MAX = 4 * 1024 * 1024

export const HOLD = Symbol('imperium.hold')

export const holdMs = { request: 20_000 }

const holdFor = (c: Context) => {
  const given = (c.env as Record<symbol, unknown> | undefined)?.[HOLD]
  return typeof given === 'number' ? given : holdMs.request
}

const formats = ['tar_gz', 'tar.gz', 'tgz', 'tar_zst', 'tar.zst', 'tar', 'zip', 'tar_xz', 'tar.xz', 'txz', 'tar_bz2', 'tar.bz2', 'tbz2']

files.post('/servers/:id/files/compress', async (c) => {
  const a = await access(c, 'files.archive')
  await ensureFree(a.server.id)
  const b = await body<Record<string, unknown>>(c)
  const root = cleanPath(b.root, 'root', '/')
  const names = list(b.files, 'files').map((f, i) => relative(f, `files.${i}`))
  const format = b.format === undefined || b.format === null || b.format === '' ? 'tar_gz' : str(b.format, 'format')
  if (!formats.includes(format)) throw bad('format must be zip, tar, tar.gz, tar.zst, tar.xz or tar.bz2.', 'format')
  const name = b.name === undefined || b.name === null || b.name === '' ? undefined : plainName(b.name, 'name')
  const d = await daemonOf(a)
  const w = await holdWork<{ path?: string }>(d, a.server.uuid, 'files/compress', { root, files: names, format, ...(name ? { name } : {}) }, holdFor(c))
  const res = 'result' in w ? w.result : null
  await log(a, 'file.compress', root, { files: names, path: res?.path ?? null }, ip(c))
  if ('task' in w) return c.json({ task: w.task, state: 'running' }, 202)
  return c.json({ path: res?.path ?? null })
})

files.post('/servers/:id/files/decompress', async (c) => {
  const a = await access(c, 'files.archive')
  await ensureFree(a.server.id)
  const b = await body<Record<string, unknown>>(c)
  const root = cleanPath(b.root, 'root', '/')
  const file = relative(b.file, 'file')
  const d = await daemonOf(a)
  const w = await holdWork<{ entries?: number }>(d, a.server.uuid, 'files/decompress', { root, file }, holdFor(c))
  const res = 'result' in w ? w.result : null
  await log(a, 'file.decompress', `${root === '/' ? '' : root}/${file}`, { entries: res?.entries ?? null }, ip(c))
  if ('task' in w) return c.json({ task: w.task, state: 'running' }, 202)
  return c.json({ entries: res?.entries ?? null })
})

files.post('/servers/:id/files/pull', async (c) => {
  const a = await access(c, 'files.write')
  await ensureFree(a.server.id)
  const b = await body<Record<string, unknown>>(c)
  const root = cleanPath(b.root ?? b.directory, 'root', '/')
  const url = str(b.url, 'url', { max: 2048 })
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw bad('url must be a full web address.', 'url')
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw bad('url must start with http:// or https://.', 'url')
  const fileName = b.fileName === undefined || b.fileName === null || b.fileName === '' ? undefined : plainName(b.fileName, 'fileName')
  const hash = (v: unknown, field: string, len: number) => {
    if (v === undefined || v === null || v === '') return undefined
    if (typeof v !== 'string' || !new RegExp(`^[0-9a-fA-F]{${len}}$`).test(v)) throw bad(`${field} must be ${len} hex characters.`, field)
    return v.toLowerCase()
  }
  const sha256 = hash(b.sha256, 'sha256', 64)
  const sha512 = hash(b.sha512, 'sha512', 128)
  const d = await daemonOf(a)
  const w = await holdWork<{ path?: string; bytes?: number; verified?: boolean }>(d, a.server.uuid, 'files/pull', { root, url, ...(fileName ? { file_name: fileName } : {}), ...(sha256 ? { sha256 } : {}), ...(sha512 ? { sha512 } : {}) }, holdFor(c))
  const res = 'result' in w ? w.result : null
  await log(a, 'file.pull', url, { root, path: res?.path ?? null }, ip(c))
  if ('task' in w) return c.json({ task: w.task, state: 'running' }, 202)
  return c.json({ path: res?.path ?? null, bytes: res?.bytes ?? null, ...(sha256 || sha512 ? { verified: res?.verified === true } : {}) })
})

const NEEDS = { pull: 'files.write', copy: 'files.write', compress: 'files.archive', decompress: 'files.archive' } as const

files.get('/servers/:id/files/tasks/:task', async (c) => {
  const a = await access(c, 'files.read')
  const id = taskId(c.req.param('task'))
  const waitQ = c.req.query('wait')
  const wait = waitQ === undefined ? 0 : int(waitQ, 'wait', { min: 0, max: 20 })
  const t = await readTask<{ path?: string; bytes?: number; verified?: boolean; entries?: number }>(await daemonOf(a), a.server.uuid, id, wait)
  if (!Object.hasOwn(NEEDS, t.kind)) throw notFound('That job')
  allow(c, a, NEEDS[t.kind as keyof typeof NEEDS])
  const r = t.result
  return c.json({
    id,
    kind: t.kind,
    state: t.state,
    result: t.state === 'done' ? (t.kind === 'decompress' ? { entries: r?.entries ?? null } : { path: r?.path ?? null, ...(t.kind === 'pull' ? { bytes: r?.bytes ?? null, verified: r?.verified === true } : {}) }) : null,
    error: t.state === 'failed' ? taskError(t).message : null,
  })
})

files.get('/servers/:id/files/bytes', async (c) => {
  const a = await access(c, 'files.read-content')
  const file = cleanPath(c.req.query('file'), 'file')
  if (file === '/') throw bad("file can't be the server's folder itself.", 'file')
  const offset = c.req.query('offset') === undefined ? 0 : int(c.req.query('offset'), 'offset', { min: 0, max: Number.MAX_SAFE_INTEGER })
  const length = c.req.query('length') === undefined ? READ_MAX : int(c.req.query('length'), 'length', { min: 1, max: READ_MAX })
  const d = await daemonOf(a)
  const r = await d.call<{ data?: string; size?: number }>('GET', at(a, 'bytes'), undefined, { file, offset: String(offset), length: String(length) }).catch((e) => {
    if (e instanceof ApiError && e.status === 404) throw new ApiError(502, 'node_too_old', 'This node cannot read parts of files yet. Update imperiumd on it.')
    throw e
  })
  if (typeof r?.data !== 'string' || typeof r.size !== 'number') throw new ApiError(502, 'daemon_error', 'The node did not send the file.')
  const got = Buffer.from(r.data, 'base64').length
  return c.json({ file, data: r.data, offset, length: got, size: r.size, end: offset + got >= r.size })
})

files.get('/servers/:id/files/search', async (c) => {
  const a = await access(c, 'files.read')
  const inside = c.req.query('content') === '1' || c.req.query('content') === 'true'
  if (inside) await access(c, 'files.read-content')
  const root = cleanPath(c.req.query('root'), 'root', '/')
  const query = str(c.req.query('query') ?? c.req.query('q'), 'query', { max: 200 })
  const limitQ = c.req.query('limit')
  const limit = limitQ === undefined ? 100 : int(limitQ, 'limit', { min: 1, max: 1000 })
  const d = await daemonOf(a)
  const found = await d.call<unknown[]>('GET', at(a, 'search'), undefined, { root, query, include_content: String(inside), limit: String(limit) })
  return c.json(camel(Array.isArray(found) ? found : []))
})

files.get('/servers/:id/files/sizes', async (c) => {
  const a = await access(c, 'files.read')
  const root = cleanPath(c.req.query('root'), 'root', '/')
  const d = await daemonOf(a)
  const sizes = await d.call<unknown[]>('GET', at(a, 'directory-sizes'), undefined, { root })
  return c.json(camel(Array.isArray(sizes) ? sizes : []))
})

files.get('/servers/:id/files/trash', async (c) => {
  const a = await access(c, 'files.read')
  const d = await daemonOf(a)
  const items = await d.call<{ id: string; path: string; deleted_at: number; bytes: number; directory: boolean }[]>('GET', at(a, 'trash'))
  return c.json((Array.isArray(items) ? items : []).map((t) => ({ id: t.id, path: t.path, bytes: t.bytes, directory: t.directory, deletedAt: t.deleted_at ? new Date(t.deleted_at * 1000).toISOString() : null })))
})

const trashItem = (item: string) => {
  if (!/^[A-Za-z0-9_.-]{1,128}$/.test(item) || item === '.' || item === '..') throw notFound('That trash item')
  return item
}

files.delete('/servers/:id/files/trash/:item', async (c) => {
  const a = await access(c, 'files.delete')
  await ensureFree(a.server.id, { writes: true })
  const item = trashItem(c.req.param('item'))
  const d = await daemonOf(a)
  const items = await d.call<{ id: string; path: string }[]>('GET', at(a, 'trash'))
  const found = Array.isArray(items) ? items.find((t) => t.id === item) : undefined
  if (!found) throw notFound('That trash item')
  await d.call('DELETE', at(a, `trash/${item}`))
  await log(a, 'file.trash.delete', found.path, {}, ip(c))
  return c.body(null, 204)
})

files.post('/servers/:id/files/trash/:item/restore', async (c) => {
  const a = await access(c, 'files.write')
  await ensureFree(a.server.id, { writes: true })
  const item = trashItem(c.req.param('item'))
  const d = await daemonOf(a)
  const res = await d.call<{ path?: string }>('POST', at(a, `trash/${item}/restore`))
  await log(a, 'file.trash.restore', res?.path ?? item, {}, ip(c))
  return c.json({ path: res?.path ?? null })
})

files.delete('/servers/:id/files/trash', async (c) => {
  const a = await access(c, 'files.delete')
  await ensureFree(a.server.id, { writes: true })
  const d = await daemonOf(a)
  const res = await d.call<{ removed?: number }>('DELETE', at(a, 'trash'))
  await log(a, 'file.trash.empty', '', { removed: res?.removed ?? null }, ip(c))
  return c.json({ removed: res?.removed ?? 0 })
})

