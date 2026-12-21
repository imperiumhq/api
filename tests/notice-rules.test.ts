import { expect, test } from 'bun:test'
import { browserName, prefOf, quietUntil, retryIn } from '../src/lib/notice-rules'

test('quiet hours over midnight hold until they end', () => {
  const q = { from: '22:00', to: '07:30', tz: 'UTC' }
  expect(quietUntil(q, new Date('2026-12-21T23:10:20Z'))?.toISOString()).toBe('2026-12-22T07:30:00.000Z')
  expect(quietUntil(q, new Date('2026-12-21T06:00:00Z'))?.toISOString()).toBe('2026-12-21T07:30:00.000Z')
  expect(quietUntil(q, new Date('2026-12-21T07:30:00Z'))).toBeNull()
  expect(quietUntil(q, new Date('2026-12-21T12:00:00Z'))).toBeNull()
})

test('quiet hours use the time zone of the person', () => {
  const q = { from: '13:00', to: '14:00', tz: 'Asia/Kolkata' }
  expect(quietUntil(q, new Date('2026-12-21T07:45:00Z'))?.toISOString()).toBe('2026-12-21T08:30:00.000Z')
  expect(quietUntil(q, new Date('2026-12-21T13:30:00Z'))).toBeNull()
  expect(quietUntil(null, new Date())).toBeNull()
  expect(quietUntil({ ...q, tz: 'Nowhere/Land' }, new Date())).toBeNull()
})

test('news is not mailed unless asked for, and saved choices win', () => {
  expect(prefOf('crash')).toEqual({ event: 'crash', email: true, push: true, discord: false })
  expect(prefOf('update').email).toBe(false)
  expect(prefOf('crash', { email: false, push: false, discord: true })).toEqual({ event: 'crash', email: false, push: false, discord: true })
})

test('tries again later and later', () => {
  expect([1, 2, 3, 9].map(retryIn)).toEqual([2, 4, 8, 360])
})

test('names a browser', () => {
  expect(browserName('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36 Edg/140.0')).toBe('Edge on Windows')
  expect(browserName('curl/8')).toBe('A browser we do not know')
})
