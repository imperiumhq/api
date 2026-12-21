import { beforeEach, expect, test } from 'bun:test'
import { sql } from '../src/lib/db'
import { resetLimits } from '../src/lib/ratelimit'
import { api, user } from './helpers'
import { codeIn, useMail } from './mail-kit'

const mail = useMail()
beforeEach(async () => {
  resetLimits()
  await sql`insert into panel_settings (key, value) values ('registration', '"open"'::jsonb)`
})

const form = { username: 'newbie', email: 'newbie@example.com', password: 'a long password' }

test('signing up answers the same whether or not the address has an account', async () => {
  await user({ username: 'mara' })
  const fresh = await api('POST', '/auth/register', { body: form })
  const taken = await api('POST', '/auth/register', { body: { ...form, username: 'other', email: 'mara@example.com' } })
  expect([fresh.status, taken.status]).toEqual([202, 202])
  expect(Object.keys(taken.data)).toEqual(Object.keys(fresh.data))
  expect(taken.headers.getSetCookie()).toEqual(fresh.headers.getSetCookie())
  expect(mail.sent.map((m) => m.subject)).toEqual(['Confirm your email address', 'You already have an account'])
  expect((await sql`select 1 from users where username in ('newbie', 'other')`)).toHaveLength(0)
  expect((await api('POST', '/auth/login', { body: { login: 'newbie@example.com', password: form.password } })).status).toBe(401)
})

test('the link and the chosen password together make the account', async () => {
  await api('POST', '/auth/register', { body: form })
  const token = codeIn(mail.sent[0]!.text, 'token')
  expect((await api('POST', '/auth/verify-email', { body: { token } })).data).toEqual({ needsPassword: true, username: 'newbie' })
  const wrong = await api('POST', '/auth/verify-email', { body: { token, password: 'not that one' } })
  expect(wrong.data.error.code).toBe('wrong_password')
  const ok = await api('POST', '/auth/verify-email', { body: { token, password: form.password } })
  expect(ok.data.user).toMatchObject({ username: 'newbie', emailVerified: true })
  expect(ok.headers.getSetCookie().some((l) => l.startsWith('imperium_session='))).toBe(true)
  expect((await api('POST', '/auth/verify-email', { body: { token, password: form.password } })).status).toBe(422)
})

test('a name that was taken in the meantime gets a number', async () => {
  await api('POST', '/auth/register', { body: form })
  await user({ username: 'newbie' })
  await sql`update users set email = 'else@example.com' where username = 'newbie'`
  const r = await api('POST', '/auth/verify-email', { body: { token: codeIn(mail.sent[0]!.text, 'token'), password: form.password } })
  expect(r.data.user.username).toMatch(/^newbie\d{4}$/)
})

test('asking for a reset never says whether the account exists', async () => {
  await user({ username: 'mara', password: 'old password' })
  const yes = await api('POST', '/auth/forgot', { body: { email: 'mara@example.com' } })
  const no = await api('POST', '/auth/forgot', { body: { email: 'nobody@example.com' } })
  mail.refuse()
  const failed = await api('POST', '/auth/forgot', { body: { email: 'mara@example.com' } })
  expect(no).toMatchObject({ status: yes.status, data: yes.data })
  expect(failed).toMatchObject({ status: yes.status, data: yes.data })
})
