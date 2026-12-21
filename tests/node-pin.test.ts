import { afterAll, beforeAll, expect, test } from 'bun:test'
import { certificateTrouble, connectionOf, fingerprintOf, nodeFetch, onThisMachine, pinned, placeOf, plainOf, readCertificate } from '../src/daemon/place'
import { FakeNode, certificate, type Pair } from './node-kit'

let right: Pair
let wrong: Pair
let node: FakeNode

beforeAll(async () => {
  right = certificate()
  wrong = certificate()
  node = await new FakeNode('k', right).start()
})
afterAll(() => node.stop())

const get = (cert: string, path = '/api/system') => {
  const place = placeOf(node.url, cert)
  return nodeFetch(place, `${place.url}${path}`, { headers: { authorization: 'Bearer k' } })
}

test('the right certificate is taken on a bare address', async () => {
  expect((await get(right.cert)).status).toBe(200)
  expect(node.heard.at(-1)).toMatchObject({ tls: true, key: 'k' })
})

test('a wrong certificate ends the call before the key is sent', async () => {
  node.heard.length = 0
  const e = await get(wrong.cert).then(
    () => null,
    (e) => e,
  )
  expect(certificateTrouble(e)).toBe(true)
  expect(node.heard).toHaveLength(0)
})

test('being signed by a trusted certificate is not enough', async () => {
  node.heard.length = 0
  const place = placeOf(node.url, wrong.cert)
  const e = await fetch(`${place.url}/api/system`, { tls: { ...pinned(wrong.cert), ca: right.cert }, headers: { authorization: 'Bearer k' } } as RequestInit).then(
    () => null,
    (e) => e,
  )
  expect(certificateTrouble(e)).toBe(true)
  expect(node.heard).toHaveLength(0)
})

test('a node with a certificate is never called over http', async () => {
  node.heard.length = 0
  await expect(nodeFetch({ url: node.url, cert: right.cert }, `${node.url}/api/system`, {})).rejects.toThrow('only reached over TLS')
  expect(node.heard).toHaveLength(0)
})

test('the console socket is pinned as well', async () => {
  const open = (cert: string) =>
    new Promise<string | null>((done) => {
      const ws = new WebSocket(`wss://0.0.0.0:${node.port}/api/servers/x/ws`, { tls: pinned(cert) } as never)
      ws.onmessage = (e) => {
        done(String(e.data))
        ws.close()
      }
      ws.onclose = () => done(null)
    })
  expect(await open(right.cert)).toBe('over tls')
  expect(await open(wrong.cert)).toBeNull()
})

test('addresses are told apart', () => {
  expect(placeOf('http://1.2.3.4:8080/', 'x')).toEqual({ url: 'https://1.2.3.4:8080', cert: 'x' })
  expect(placeOf('http://1.2.3.4:8080/', null)).toEqual({ url: 'http://1.2.3.4:8080', cert: null })
  expect(plainOf('https://[2001:db8::1]:8080/')).toBe('http://[2001:db8::1]:8080')
  for (const u of ['http://127.0.0.1:8090', 'http://localhost:1', 'http://[::1]:1']) expect(onThisMachine(u)).toBe(true)
  for (const u of ['http://127.example.com', 'http://172.17.0.1', 'http://localhost.example.com', 'nonsense']) expect(onThisMachine(u)).toBe(false)
  expect(connectionOf(null, null)).toBeNull()
  expect(connectionOf('https://n.example.com', null)).toBe('certificate')
  expect(connectionOf('http://127.0.0.1:8090', null)).toBe('local')
  expect(connectionOf('http://10.0.0.5:8080', null)).toBe('open')
  expect(connectionOf('https://10.0.0.5:8080', 'x')).toBe('encrypted')
})

test('only certificates are read, and only the first one', () => {
  for (const bad of [null, 5, '', 'nonsense', '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----', 'x'.repeat(20_000)]) expect(readCertificate(bad)).toBeNull()
  expect(fingerprintOf(readCertificate(right.cert + wrong.cert)!)).toBe(fingerprintOf(right.cert))
  expect(fingerprintOf(right.cert)).toMatch(/^[0-9a-f]{64}$/)
})
