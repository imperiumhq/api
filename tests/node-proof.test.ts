import { afterEach, beforeAll, beforeEach, expect, test } from 'bun:test'
import { provenAt } from '../src/daemon/address'
import { fingerprintOf } from '../src/daemon/place'
import { seal } from '../src/lib/crypto'
import { FakeNode, certificate, type Pair } from './node-kit'

const KEY = 'the-key-from-the-pairing-0123456789'
let one: Pair
let two: Pair
let node: FakeNode

beforeAll(() => {
  one = certificate()
  two = certificate()
})

beforeEach(async () => {
  node = await new FakeNode(KEY, one).start()
})

afterEach(() => node.stop())

const known = async (cert: string | null = null, next: string | null = null) => ({ tls_cert: cert, token_enc: await seal(KEY), token_next_enc: next ? await seal(next) : null })

test('a node without a pinned certificate proves itself with its key and shows its certificate', async () => {
  const at = await provenAt(await known(), node.url)
  expect(at.url).toBe(`https://0.0.0.0:${node.port}`)
  expect(fingerprintOf(at.cert)).toBe(fingerprintOf(one.cert))
  expect(node.heard.every((h) => h.key === null)).toBe(true)
})

test('a key on its way counts as well', async () => {
  node.key = 'the-next-key-0123456789'
  expect((await provenAt(await known(null, node.key), node.url)).url).toStartWith('https://')
})

test('nobody else passes, and no key is sent to find out', async () => {
  for (const mode of ['forged', 'old', 'no_tls'] as const) {
    node.mode = mode
    await expect(provenAt(await known(), node.url)).rejects.toMatchObject({ code: 'node_unproven' })
  }
  await expect(provenAt(await known(), 'http://127.0.0.1:1')).rejects.toMatchObject({ code: 'node_unproven' })
  expect(node.heard.every((h) => h.key === null)).toBe(true)
})

test('a pinned node counts by its certificate alone', async () => {
  expect(await provenAt(await known(one.cert), node.url)).toEqual({ url: `https://0.0.0.0:${node.port}`, cert: one.cert })
  await node.swap(two)
  await expect(provenAt(await known(one.cert), node.url)).rejects.toMatchObject({ code: 'node_unproven' })
  expect(node.heard.every((h) => h.key === null)).toBe(true)
})
