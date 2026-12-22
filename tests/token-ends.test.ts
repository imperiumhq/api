import { beforeEach, expect, test } from 'bun:test'
import { hash } from '../src/lib/crypto'
import { sql } from '../src/lib/db'
import { resetLimits } from '../src/lib/ratelimit'
import { api, signIn, user } from './helpers'

beforeEach(resetLimits)

const kinds = ['change', 'reset', 'verify'] as const

async function person() {
  const u = await user({ username: 'alex', password: 'correct horse' })
  for (const k of kinds) await sql`insert into email_tokens (token_hash, user_id, purpose, new_email, expires_at) values (${hash(k)}, ${u.id}, ${k}, ${k === 'change' ? 'thief@example.com' : null}, now() + interval '1 hour')`
  return { ...u, cookie: await signIn(u.id) }
}

const left = async (id: string) => (await sql`select purpose from email_tokens where user_id = ${id} order by purpose`).map((r: { purpose: string }) => r.purpose)
const email = async (id: string) => (await sql`select email::text from users where id = ${id}`)[0].email

test('a new password ends every open link', async () => {
  const u = await person()
  expect((await api('PUT', '/me/password', { cookie: u.cookie, body: { current: 'correct horse', password: 'brand new password' } })).status).toBe(204)
  expect(await left(u.id)).toEqual([])
  expect((await api('POST', '/auth/verify-email', { body: { token: 'change' } })).status).toBe(422)
  expect(await email(u.id)).toBe('alex@example.com')
})

test('a reset ends them too', async () => {
  const u = await person()
  expect((await api('POST', '/auth/reset', { body: { token: 'reset', password: 'brand new password' } })).status).toBe(204)
  expect(await left(u.id)).toEqual([])
  expect((await api('POST', '/auth/verify-email', { body: { token: 'change' } })).status).toBe(422)
  expect(await email(u.id)).toBe('alex@example.com')
})

test('a wrong password changes nothing', async () => {
  const u = await person()
  expect((await api('PUT', '/me/password', { cookie: u.cookie, body: { current: 'nope nope', password: 'brand new password' } })).status).toBe(422)
  expect(await left(u.id)).toEqual(['change', 'reset', 'verify'])
})

test('signing someone out everywhere or suspending them ends email changes and resets', async () => {
  const cookie = await signIn((await user({ admin: true })).id)
  const u = await person()
  expect((await api('DELETE', `/admin/users/${u.id}/sessions`, { cookie })).status).toBe(200)
  expect(await left(u.id)).toEqual(['verify'])
  await sql`insert into email_tokens (token_hash, user_id, purpose, new_email, expires_at) values ('x', ${u.id}, 'change', 'thief@example.com', now() + interval '1 hour')`
  expect((await api('PATCH', `/admin/users/${u.id}`, { cookie, body: { suspended: true } })).status).toBe(200)
  expect(await left(u.id)).toEqual(['verify'])
})
