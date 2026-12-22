import { expect, test } from 'bun:test'
import { Hono } from 'hono'
import { readUpTo, withheld } from '../src/daemon/place'
import { body, onError } from '../src/lib/http'
import { bodyLimit, readBody } from '../src/routes/daemon-common'

const app = new Hono()
app.onError(onError)
app.post('/x', async (c) => c.json({ bytes: (await readBody(c, 20)).length, said: await body(c) }))
const post = (sent?: BodyInit, headers: Record<string, string> = {}) => app.request('/x', { method: 'POST', body: sent, headers })

const endless = (seen: { cancelled: boolean }) =>
  new ReadableStream<Uint8Array>({
    pull: (ctl) => ctl.enqueue(new Uint8Array(9)),
    cancel: () => void (seen.cancelled = true),
  })

test('a body inside the limit is still there for the route', async () => {
  expect(await (await post('{"a":1}')).json()).toEqual({ bytes: 7, said: { a: 1 } })
  expect(await (await post()).json()).toEqual({ bytes: 0, said: {} })
})

test('a body over the limit is not read to its end', async () => {
  expect((await post('x'.repeat(21))).status).toBe(413)
  expect((await post('{}', { 'content-length': '999999' })).status).toBe(413)
  const seen = { cancelled: false }
  expect((await post(endless(seen))).status).toBe(413)
  expect(seen.cancelled).toBe(true)
})

test('pairing and sign-ins take little, reports take what a node sends', () => {
  for (const path of ['/api/daemon/pair', '/daemon/enrol', '/api/daemon/sftp/auth']) expect(bodyLimit(path)).toBe(65_536)
  expect(bodyLimit('/api/daemon/activity')).toBeGreaterThan(500 * 8192)
  expect(bodyLimit('/api/daemon/servers/x/install')).toBe(1_048_576)
  for (const path of ['/daemon/constructor', '/daemon/toString', '/daemon/__proto__']) expect(bodyLimit(path)).toBe(1_048_576)
})

test('an answer of a node is read up to a limit', async () => {
  expect(await readUpTo(new Response('caf\u00e9'), 5)).toBe('caf\u00e9')
  expect(await readUpTo(new Response(null), 5)).toBe('')
  expect(await readUpTo(new Response('123456'), 5)).toBeNull()
  const seen = { cancelled: false }
  expect(await readUpTo(new Response(endless(seen)), 100)).toBeNull()
  expect(seen.cancelled).toBe(true)
  const split = new ReadableStream<Uint8Array>({
    start(ctl) {
      for (const byte of new TextEncoder().encode('\u00e9')) ctl.enqueue(new Uint8Array([byte]))
      ctl.close()
    },
  })
  expect(await readUpTo(new Response(split), 5)).toBe('\u00e9')
})

test('http is only held back from a node that has shown that it can encrypt', () => {
  const n = { api_url: 'http://203.0.113.9:8080', tls_cert: null, tls_seen_at: new Date(), plain_allowed: false }
  expect(withheld(n)).toBe(true)
  expect(withheld({ ...n, plain_allowed: true })).toBe(false)
  expect(withheld({ ...n, tls_seen_at: null })).toBe(false)
  expect(withheld({ ...n, tls_cert: 'x' })).toBe(false)
  expect(withheld({ ...n, api_url: 'http://127.0.0.1:8080' })).toBe(false)
  expect(withheld({ ...n, api_url: 'https://node.example.com' })).toBe(false)
})
