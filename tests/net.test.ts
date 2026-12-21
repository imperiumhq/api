import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addressesOf, fetchAt, PrivateAddress, useLookup } from '../src/lib/net'

const dir = mkdtempSync(join(tmpdir(), 'imperium-net-'))
let ca = ''
let port = 0
let stop = () => {}
const hosts: (string | null)[] = []

beforeAll(() => {
  Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'k.pem', '-out', 'c.pem', '-days', '2', '-subj', '/CN=good.test', '-addext', 'subjectAltName=DNS:good.test'], { cwd: dir, stderr: 'ignore' })
  ca = readFileSync(join(dir, 'c.pem'), 'utf8')
  const s = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    tls: { cert: ca, key: readFileSync(join(dir, 'k.pem'), 'utf8') },
    fetch(req) {
      hosts.push(req.headers.get('host'))
      return new URL(req.url).pathname === '/away' ? new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/' } }) : new Response('hello')
    },
  })
  port = s.port!
  stop = () => void s.stop(true)
})
afterEach(() => useLookup())
afterAll(() => {
  stop()
  rmSync(dir, { recursive: true, force: true })
})

describe('addresses', () => {
  test('every address has to be public', async () => {
    useLookup(async () => ['93.184.216.34', '10.0.0.4'])
    await expect(addressesOf('mixed.test', false)).rejects.toBeInstanceOf(PrivateAddress)
    expect(await addressesOf('mixed.test', true)).toEqual(['93.184.216.34', '10.0.0.4'])
    useLookup(async () => ['2606:4700::1111', '1.1.1.1'])
    expect(await addressesOf('public.test', false)).toEqual(['1.1.1.1', '2606:4700::1111'])
  })

  test('addresses given directly are checked without a lookup', async () => {
    useLookup(async () => {
      throw new Error('should not be asked')
    })
    for (const ip of ['127.0.0.1', '[::1]', '169.254.169.254', '::ffff:10.0.0.1']) await expect(addressesOf(ip, false)).rejects.toBeInstanceOf(PrivateAddress)
    expect(await addressesOf('1.1.1.1', false)).toEqual(['1.1.1.1'])
  })

  test('a name without addresses is an error', async () => {
    useLookup(async () => [])
    await expect(addressesOf('nothing.test', true)).rejects.toThrow('getaddrinfo nothing.test')
  })
})

describe('connecting to the checked address', () => {
  test('keeps the host header and checks the certificate against the name', async () => {
    useLookup(async () => {
      throw new Error('looked up again')
    })
    hosts.length = 0
    const r = await fetchAt(`https://good.test:${port}/x`, { tls: { ca } }, ['127.0.0.1'])
    expect(await r.text()).toBe('hello')
    expect(hosts).toEqual([`good.test:${port}`])
    await expect(fetchAt(`https://other.test:${port}/x`, { tls: { ca } }, ['127.0.0.1'])).rejects.toMatchObject({ code: 'ERR_TLS_CERT_ALTNAME_INVALID' })
    await expect(fetchAt(`https://good.test:${port}/x`, {}, ['127.0.0.1'])).rejects.toThrow()
  })

  test('does not follow redirects and refuses to go without an address', async () => {
    expect((await fetchAt(`https://good.test:${port}/away`, { tls: { ca } }, ['127.0.0.1'])).status).toBe(302)
    await expect(fetchAt(`https://good.test:${port}/x`, { tls: { ca } }, [])).rejects.toThrow('No checked address')
  })

  test('tries the next address when one does not answer', async () => {
    expect(await (await fetchAt(`https://good.test:${port}/x`, { method: 'POST', body: 'a', tls: { ca } }, ['127.0.0.2', '127.0.0.1'])).text()).toBe('hello')
  })
})
