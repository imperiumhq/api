import { describe, expect, test } from 'bun:test'
import { fetchIndex, nextRelease, nodeRelease, openIndex, plainNotes, RELEASE_KEYS, useReleases, type Release } from '../src/lib/releases'
import shared from './fixtures/release-index.json'
import { compareVersions, validVersion } from '../src/lib/versions'

const CONTEXT = 'imperium-release-index-v1\n'
const pair = async () => (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair
const hexOf = async (k: CryptoKeyPair) => Buffer.from(await crypto.subtle.exportKey('raw', k.publicKey)).toString('hex')

async function seal(k: CryptoKeyPair, value: unknown, context = CONTEXT) {
  const payload = Buffer.from(JSON.stringify(value))
  const signature = await crypto.subtle.sign('Ed25519', k.privateKey, new Uint8Array(Buffer.concat([Buffer.from(context), payload])))
  return JSON.stringify({ payload: payload.toString('base64'), signature: Buffer.from(signature).toString('base64') })
}

const raw = (version: string, more: Record<string, unknown> = {}) => ({ version, channel: version.includes('-') ? 'beta' : 'stable', released_at: 1, layout: 1, notes: 'Fixes', images: {}, daemon: {}, ...more })
const index = (...releases: unknown[]) => ({ schema: 1, issued_at: 100, releases })
const rel = (version: string, more: Partial<Release> = {}): Release => ({ version, channel: version.includes('-') ? 'beta' : 'stable', releasedAt: 1, minFrom: null, layout: 1, notes: '', withdrawn: null, ...more })

describe('versions', () => {
  test('order matches the daemon', () => {
    const order: [string, string, number | null][] = [
      ['v0.1.0-pre.2', 'v0.1.0-pre.1', 1],
      ['0.1.0-pre.10', '0.1.0-pre.9', 1],
      ['v0.1.0', 'v0.1.0-pre.9', 1],
      ['0.2.0-pre.1', '0.1.9', 1],
      ['1.0.0-alpha', '1.0.0-beta', -1],
      ['1.0.0-1', '1.0.0-beta', -1],
      ['1.0.0-beta', '1.0.0-beta.1', -1],
      ['v1.0.0', '1.0.0', 0],
      ['garbage', '1.0.0', null],
    ]
    for (const [a, b, want] of order) expect(compareVersions(a, b)).toBe(want)
  })

  test('only plain release versions pass', () => {
    for (const v of ['1.2.3', '0.5.0-beta.1']) expect(validVersion(v)).toBe(true)
    for (const v of ['', 'latest', 'v1.2.3', '1.2', '1.2.3-', '1.2.3/../x', '1.2.3 ', '1.2.3-a_b', 3, null]) expect(validVersion(v)).toBe(false)
  })
})

describe('the signed list', () => {
  test('opens with its key and nothing else', async () => {
    const k = await pair()
    const text = await seal(k, index(raw('1.2.0', { min_from: '1.0.0' })))
    expect(await openIndex(text, [await hexOf(k)])).toEqual({ issuedAt: 100, releases: [rel('1.2.0', { minFrom: '1.0.0', notes: 'Fixes' })] })
    await expect(openIndex(text, [await hexOf(await pair())])).rejects.toThrow('not signed')
    await expect(openIndex(text, RELEASE_KEYS)).rejects.toThrow('not signed')
  })

  test('a changed list and a signature over something else are refused', async () => {
    const k = await pair()
    const hex = [await hexOf(k)]
    const e = JSON.parse(await seal(k, index(raw('1.2.0'))))
    e.payload = Buffer.from(JSON.stringify(index(raw('9.0.0')))).toString('base64')
    await expect(openIndex(JSON.stringify(e), hex)).rejects.toThrow('not signed')
    await expect(openIndex(await seal(k, index(raw('1.2.0')), ''), hex)).rejects.toThrow('not signed')
    for (const bad of ['', '{}', '[]', '{"payload":1}']) await expect(openIndex(bad, hex)).rejects.toThrow()
  })

  test('any of the trusted keys will do, and none is not enough', async () => {
    const [a, b] = [await pair(), await pair()]
    const text = await seal(b, index(raw('1.2.0')))
    expect((await openIndex(text, [await hexOf(a), await hexOf(b)])).releases).toHaveLength(1)
    await expect(openIndex(text, [])).rejects.toThrow('not signed')
  })

  for (const c of shared.cases)
    test(`reads the same as the daemon: ${c.name}`, async () => {
      const got = await openIndex(c.envelope, [shared.key]).then(
        (i) => i.releases.map((r) => r.version),
        () => null,
      )
      expect(got).toEqual(c.versions as string[] | null)
    })

  test('versions read the same as in the daemon', () => {
    for (const v of shared.valid) expect(validVersion(v), v).toBe(true)
    for (const v of shared.invalid) expect(validVersion(v), v).toBe(false)
    for (const [a, b] of shared.newer) {
      expect(compareVersions(a!, b!), `${a} ${b}`).toBe(1)
      expect(compareVersions(b!, a!), `${b} ${a}`).toBe(-1)
    }
  })

  test('a running panel never takes a key or address from its environment', async () => {
    const before = process.env.NODE_ENV
    const seen: string[] = []
    const good = shared.cases[0]!.envelope
    process.env.IMPERIUM_RELEASE_PUBKEY = shared.key
    process.env.IMPERIUM_INDEX_URL = 'https://elsewhere.example/index.json'
    useReleases({
      fetch: async (u) => {
        seen.push(u)
        return new Response(good)
      },
    })
    try {
      process.env.NODE_ENV = 'production'
      await expect(fetchIndex('1.0.0')).rejects.toThrow('not signed')
      process.env.NODE_ENV = 'development'
      expect((await fetchIndex('1.0.0')).releases).toHaveLength(3)
    } finally {
      process.env.NODE_ENV = before
      delete process.env.IMPERIUM_RELEASE_PUBKEY
      delete process.env.IMPERIUM_INDEX_URL
      useReleases()
    }
    expect(seen[0]).toStartWith('https://github.com/imperiumhq/daemon/')
    expect(seen[1]).toBe('https://elsewhere.example/index.json')
  })

  test('notes come out as plain text', () => {
    expect(plainNotes('One\r\n\r\n\r\n\r\nTwo\u0000\u001b[31m\u202e\tthree')).toBe('One\n\nTwo[31m\tthree')
    expect(plainNotes('<img src=x onerror=alert(1)>')).toBe('<img src=x onerror=alert(1)>')
    expect(plainNotes(4)).toBe('')
    expect(plainNotes('x'.repeat(50_000)).length).toBe(20_000)
  })
})

describe('what to offer', () => {
  const list = [rel('1.0.0'), rel('1.1.0'), rel('1.2.0-beta.1'), rel('2.0.0', { minFrom: '1.1.0' })]

  test('stable skips betas and beta sees both', () => {
    expect(nextRelease([rel('1.1.0'), rel('1.2.0-beta.1')], '1.0.0', 'stable')?.version).toBe('1.1.0')
    expect(nextRelease([rel('1.1.0'), rel('1.2.0-beta.1')], '1.0.0', 'beta')?.version).toBe('1.2.0-beta.1')
  })

  test('a release that needs a stop on the way offers the stop first', () => {
    expect(nextRelease(list, '1.0.0', 'stable')?.version).toBe('1.1.0')
    expect(nextRelease(list, '1.1.0', 'stable')?.version).toBe('2.0.0')
    expect(nextRelease(list, '2.0.0', 'beta')).toBeNull()
  })

  test('a withdrawn release is never offered', () => {
    const gone = [rel('1.2.0', { withdrawn: 'It loses backups.' }), rel('1.1.0')]
    expect(nextRelease(gone, '1.0.0', 'stable')?.version).toBe('1.1.0')
    expect(nodeRelease(gone, '1.2.0')).toBeNull()
  })

  test('nodes go to the version the panel runs', () => {
    expect(nodeRelease(list, '1.1.0')?.version).toBe('1.1.0')
    expect(nodeRelease(list, '1.0.5')).toBeNull()
  })
})
