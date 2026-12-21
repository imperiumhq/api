import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { begin, complete, look, partSize, putPart, read, remove, sentParts, signed, StorageError, versionOf, whole, type Bucket } from '../src/lib/s3'
import { s3Server } from './s3-server'

const s3 = s3Server()
const b: Bucket = { endpoint: s3.endpoint, region: 'us-east-1', bucket: 'backups', prefix: '', pathStyle: true, keyId: 'AKID', secret: 'secret', allowPrivate: true }

afterAll(() => s3.stop())
beforeEach(() => {
  s3.objects.clear()
  s3.uploads.clear()
  s3.seen.length = 0
  Object.assign(s3.state, { refuse: null, versions: false, etag: null })
})

const bytes = (s: string) => new TextEncoder().encode(s)

async function store(key = 'a/b') {
  const id = await begin(b, key)
  await putPart(b, key, id, 1, bytes('hello'))
  await complete(b, key, id, await sentParts(b, key, id))
}

describe('header signing', () => {
  const aws: Bucket = { endpoint: 'https://s3.amazonaws.com', region: 'us-east-1', bucket: 'examplebucket', prefix: '', pathStyle: false, keyId: 'AKIAIOSFODNN7EXAMPLE', secret: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' }
  const at = new Date('2013-05-24T00:00:00Z')

  test('matches the examples in the AWS docs', () => {
    const lifecycle = signed(aws, 'GET', '', { lifecycle: '' }, '', at)
    expect(lifecycle.url).toBe('https://examplebucket.s3.amazonaws.com/?lifecycle=')
    expect(lifecycle.headers.authorization).toEndWith('Signature=fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543')
    expect(signed(aws, 'GET', '', { 'max-keys': '2', prefix: 'J' }, '', at).headers.authorization).toEndWith('Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7')
  })

  test('never puts a signature in the address', async () => {
    await store()
    expect(signed(b, 'POST', 'x', { uploads: '' }).url).not.toContain('X-Amz')
    expect(s3.objects.has('a/b')).toBe(true)
  })
})

describe('versions', () => {
  test('are left out for R2 and when there is none', () => {
    expect(versionOf(b, 'v1')).toEqual({ versionId: 'v1' })
    expect(versionOf(b, null)).toEqual({})
    expect(versionOf({ ...b, endpoint: 'https://abc.r2.cloudflarestorage.com' }, 'v1')).toEqual({})
  })

  test('a provider that does not know them is asked without one', async () => {
    await store()
    expect(await look(b, 'a/b', 'v1')).toEqual({ bytes: 5, etag: expect.stringMatching(/-1$/), version: null })
    await remove(b, 'a/b', 'v1')
    expect(s3.objects.size).toBe(0)
  })

  test('a provider that has them gives one back', async () => {
    s3.state.versions = true
    await store()
    expect((await look(b, 'a/b'))?.version).toBe('v1')
    expect((await look(b, 'a/b', 'v1'))?.version).toBe('v1')
    expect(await read(b, 'a/b', 'v1')).toBe('hello')
  })
})

test('a finished upload is judged by its size and its number of parts', () => {
  const md5 = 'a'.repeat(32)
  expect(whole({ bytes: 10, etag: `${md5}-3` }, 10, 3)).toBe(true)
  expect(whole({ bytes: 10, etag: `${md5}-2` }, 10, 3)).toBe(false)
  expect(whole({ bytes: 9, etag: `${md5}-3` }, 10, 3)).toBe(false)
  expect(whole({ bytes: 10, etag: 'something-else' }, 10, 3)).toBe(true)
  expect(whole({ bytes: 10, etag: '' }, 10, 3)).toBe(true)
  expect(partSize(5)).toBe(16 * 1024 * 1024)
})

test('storage on a private address needs to be allowed', async () => {
  const e = await look({ ...b, allowPrivate: false }, 'a/b').catch((x) => x)
  expect(e).toBeInstanceOf(StorageError)
  expect(e.fault.kind).toBe('private')
  expect(s3.seen).toEqual([])
})
