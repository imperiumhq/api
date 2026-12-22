import { expect, test } from 'bun:test'
import { mayPair } from '../src/lib/ptero/machines'

const at = (state: Parameters<typeof mayPair>[0]['state'], more: Partial<Parameters<typeof mayPair>[0]> = {}) => mayPair({ state, linked: true, justPaired: false, servers: {}, ...more })

test('a machine is paired once per command', () => {
  for (const s of ['waiting', 'checked', 'rolled_back'] as const) expect(at(s, { linked: false })).toBe(true)
  expect(at('failed', { linked: false })).toBe(true)
  expect(at('failed')).toBe(false)
  for (const s of ['moving', 'partly', 'done', 'rolling_back'] as const) expect(at(s, { justPaired: true })).toBe(false)
})

test('a lost answer can be asked for again for a short time', () => {
  expect(at('paired', { justPaired: true })).toBe(true)
  expect(at('failed', { justPaired: true })).toBe(true)
  expect(at('paired')).toBe(false)
})

test('a machine that runs servers here is never paired again by its command', () => {
  for (const s of ['waiting', 'failed', 'paired'] as const) expect(at(s, { justPaired: true, servers: { a: { state: 'imperium' } } })).toBe(false)
  expect(at('waiting', { servers: { a: { state: 'wings' } } })).toBe(true)
})
