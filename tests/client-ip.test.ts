import { afterEach, expect, test } from 'bun:test'
import { Hono } from 'hono'
import { clientIp, forwardedIp } from '../src/lib/ratelimit'

afterEach(() => {
  delete process.env.TRUST_PROXY
})

test('the address the proxy saw counts, not what the visitor claims', () => {
  expect(forwardedIp('203.0.113.9', '1')).toBe('203.0.113.9')
  expect(forwardedIp('1.2.3.4, 203.0.113.9', '1')).toBe('203.0.113.9')
  expect(forwardedIp('1.2.3.4, 203.0.113.9, 172.18.0.2, 127.0.0.1', '1')).toBe('203.0.113.9')
  expect(forwardedIp('2001:db8::5, fd00::1', '1')).toBe('2001:db8::5')
})

test('named proxies are skipped', () => {
  expect(forwardedIp('1.2.3.4, 203.0.113.9, 162.158.1.1', 'cloudflare')).toBe('203.0.113.9')
  expect(forwardedIp('1.2.3.4, 203.0.113.9, 162.158.1.1', '1')).toBe('162.158.1.1')
  expect(forwardedIp('1.2.3.4, 203.0.113.9, 198.51.100.7', '192.0.2.1, 198.51.100.0/24')).toBe('203.0.113.9')
  expect(forwardedIp('203.0.113.9, 198.51.100.7, 162.158.1.1', 'cloudflare,198.51.100.7')).toBe('203.0.113.9')
})

test('at home everyone has a private address', () => {
  expect(forwardedIp('192.168.1.20', '1')).toBe('192.168.1.20')
  expect(forwardedIp('10.0.0.8, 192.168.1.20', '1')).toBe('192.168.1.20')
})

test('nonsense never comes out', () => {
  expect(forwardedIp('x', '1')).toBeNull()
  expect(forwardedIp('x, 203.0.113.9', '1')).toBe('203.0.113.9')
  expect(forwardedIp('203.0.113.9, x', '1')).toBeNull()
  expect(forwardedIp('203.0.113.9, x, 10.0.0.1', '1')).toBe('10.0.0.1')
  expect(forwardedIp('', '1')).toBeNull()
  expect(forwardedIp('::ffff:203.0.113.9', '1')).toBe('203.0.113.9')
  expect(forwardedIp('fe80::1%eth0', '1')).toBeNull()
})

test('without a trusted proxy the header does not count when the connection is known', async () => {
  const app = new Hono().get('/', (c) => c.json(clientIp(c)))
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req, s) => app.fetch(req, s) })
  const ask = async () => (await fetch(server.url, { headers: { 'x-forwarded-for': '1.2.3.4, 203.0.113.9' } })).json()
  try {
    expect(await ask()).toBe('127.0.0.1')
    process.env.TRUST_PROXY = '1'
    expect(await ask()).toBe('203.0.113.9')
  } finally {
    await server.stop(true)
  }
})
