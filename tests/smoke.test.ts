import { expect, test } from 'bun:test'
import { api, world } from './helpers'

test('health answers', async () => {
  expect((await api('GET', '/health')).data).toEqual({ ok: true, version: expect.any(String) })
})

test('unknown routes are JSON 404s', async () => {
  const r = await api('GET', '/nope')
  expect(r.status).toBe(404)
  expect(r.data.error.code).toBe('not_found')
})

test('world fixture builds', async () => {
  const w = await world()
  expect(w.server.short_id).toBe('smp00001')
})
