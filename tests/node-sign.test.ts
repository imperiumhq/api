import { describe, expect, test } from 'bun:test'
import { CLOCK_MS, Calls, answerMac, callFits, goodNonce, identityFits, newNonce, nodeKey, pairedMac, pairingFits, readCall, readPairing } from '../src/lib/node-sign'

const key = 'a-node-key-that-is-long-enough-1234567890'
const token = 'imp2_a-token-from-the-panel'
const node = '6d3c1f0e-8a4b-4c55-9f61-2b9e6f0f7a11'
const ab = 'ab'.repeat(32)
const cd = 'cd'.repeat(32)
const ef = 'ef'.repeat(32)
const at = 1766330000000
const sent = `Imperium-1 ${node}.${at}.${ab}.65806316d7a17f246f902e851b862785cafe1c3c3ba43a60998cc26bfb682a2d`

describe('what a node signs', () => {
  test('is worked out the same way as in the daemon', () => {
    expect(identityFits(key, ab, ef, '88e89775887759144d213a03ac3a1c6cfa7cb342380159a8cb6d4be8826e7fb7')).toBe(true)
    const call = readCall(sent)!
    expect(call).toMatchObject({ node, at, nonce: ab })
    expect(callFits(key, call, 'POST', '/api/daemon/state', '{"full":true}')).toBe(true)
    expect(callFits(key, call, 'POST', '/daemon/state', new TextEncoder().encode('{"full":true}'))).toBe(true)
    expect(answerMac(key, ab, 200, '{"ok":true}')).toBe('fa252c5e4b8c7c42b771407f30c00f367a9b98b441d39f867f7740bce6bc8742')
    const asked = readPairing('Imperium-Pair c64896431b5b12707d733871ad2c7b5d110af086773e582c376df17ee9989139.735925ca2849c880ccec14392c01263d9ad3d6dcb59cb921d0293540114fd3e6')!
    expect(asked.id).toBe(new Bun.CryptoHasher('sha256').update(token).digest('hex'))
    expect(pairingFits(token, '{"nonce":"x"}', asked.mac)).toBe(true)
    expect(pairedMac(token, ab, '{"ok":true}')).toBe('d29fefd82e26137c02e8de02ca8eb7e58fd02fd6ff1f914d95f8a228635e3a05')
    expect(nodeKey(token, ab, cd)).toBe('12f513442985166d020be44dc2f9fc0efe8934adbbb9372319c2ccc060197c9e')
  })

  test('does not fit when anything about it changed', () => {
    const call = readCall(sent)!
    const body = '{"full":true}'
    expect(callFits('another key', call, 'POST', '/daemon/state', body)).toBe(false)
    expect(callFits(key, call, 'PUT', '/daemon/state', body)).toBe(false)
    expect(callFits(key, call, 'POST', '/daemon/sftp/auth', body)).toBe(false)
    expect(callFits(key, call, 'POST', '/daemon/state', '{"full":false}')).toBe(false)
    expect(callFits(key, { ...call, at: at + 1 }, 'POST', '/daemon/state', body)).toBe(false)
    expect(callFits(key, { ...call, nonce: cd }, 'POST', '/daemon/state', body)).toBe(false)
    expect(callFits(key, { ...call, node: node.replace('6d', '7d') }, 'POST', '/daemon/state', body)).toBe(false)
    expect(identityFits(key, cd, ef, '88e89775887759144d213a03ac3a1c6cfa7cb342380159a8cb6d4be8826e7fb7')).toBe(false)
    expect(identityFits(key, ab, ab, '88e89775887759144d213a03ac3a1c6cfa7cb342380159a8cb6d4be8826e7fb7')).toBe(false)
    expect(identityFits(key, ab, ef, null)).toBe(false)
  })

  test('is not read when it is badly formed', () => {
    for (const bad of ['', 'Bearer x.y', sent.replace('Imperium-1', 'Imperium-2'), sent.slice(0, -1), `${sent}0`, sent.replace(node, 'x'), sent.replace(String(at), '-5')]) expect(readCall(bad)).toBeNull()
    for (const bad of ['', `Imperium-Pair ${ab}`, `Imperium-Pair ${ab}.${ab}.${ab}`, `Imperium-Pair ${ab}.${'zz'.repeat(32)}`]) expect(readPairing(bad)).toBeNull()
  })

  test('counts once and only for a short time', () => {
    const calls = new Calls(at - 1000)
    const call = readCall(sent)!
    expect(calls.take(call, at)).toBe('fresh')
    expect(calls.take(call, at)).toBe('replayed')
    expect(calls.take({ ...call, node: node.replace('6d', '7d') }, at)).toBe('fresh')
    expect(calls.take({ ...call, nonce: cd }, at + CLOCK_MS + 1)).toBe('clock')
    expect(calls.take({ ...call, nonce: cd }, at - CLOCK_MS - 1)).toBe('clock')
    expect(new Calls(at + 1).take(call, at + 2)).toBe('clock')
  })

  test('is forgotten only after it could no longer be used', () => {
    const calls = new Calls(0)
    const call = readCall(sent)!
    expect(calls.take({ ...call, at: at + CLOCK_MS }, at)).toBe('fresh')
    expect(calls.take({ ...call, at: at + CLOCK_MS }, at + 2 * CLOCK_MS)).toBe('replayed')
    calls.take({ ...call, nonce: cd, at: at + 3 * CLOCK_MS }, at + 3 * CLOCK_MS)
    expect(calls.size).toBe(1)
  })
})

test('nonces are long and never the same', () => {
  const some = new Set(Array.from({ length: 50 }, newNonce))
  expect(some.size).toBe(50)
  for (const n of some) expect(goodNonce(n)).toBe(true)
  for (const bad of [null, 'ab', 'AB'.repeat(32), 'ab'.repeat(33)]) expect(goodNonce(bad)).toBe(false)
})
