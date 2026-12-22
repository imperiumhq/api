import { afterEach, expect, test } from 'bun:test'
import { scheduledBackup } from '../src/lib/backups'
import { crashInput } from '../src/lib/crashes'
import { cached, cachedCount, clearCache } from '../src/lib/sources/fetch'

afterEach(clearCache)

const ID = '0b0c7a52-5f0e-4a51-9d39-0f8f5d1a0001'

test('a scheduled backup of a node is read field by field', () => {
  expect(scheduledBackup({ id: ID, server: ID, bytes: 5, schedule: 'Nightly', ignored: 'a\n\nb', sha256: 'x', created_at: 1_700_000_000 })).toEqual({ id: ID, server: ID, adapter: '', name: 'Nightly', ignored: ['a', 'b'], bytes: 5, sha256: 'x', made: new Date(1_700_000_000_000) })
  const odd = scheduledBackup({ id: ID, server: ID, bytes: 'many', schedule: { a: 1 }, ignored: 7, sha256: null, created_at: 'yesterday' })!
  expect(odd).toMatchObject({ name: 'Scheduled backup', ignored: [], bytes: null, sha256: null })
  expect(Number.isNaN(odd.made.getTime())).toBe(false)
  for (const v of [null, 'x', {}, { id: ID }, { id: '-'.repeat(36), server: ID }]) expect(scheduledBackup(v)).toBeNull()
})

test('a crash report has no characters the database refuses', () => {
  const r = crashInput({ file: 'a\0b', reason: 'x\0', console: ['one\0two'], log: '\0', diagnoses: [{ title: 'bad\0' }] })
  expect(JSON.stringify(r)).not.toContain('\\u0000')
  expect(r).toMatchObject({ file: 'ab', reason: 'x', console: ['onetwo'], diagnoses: [{ title: 'bad' }] })
})

test('what was looked up is not kept without end', async () => {
  for (let i = 0; i < 2500; i++) await cached(`k${i}`, async () => i)
  expect(cachedCount()).toBeLessThanOrEqual(2000)
  expect(await cached('k2499', async () => -1)).toBe(2499)
  expect(await cached('k0', async () => -1)).toBe(-1)
})
