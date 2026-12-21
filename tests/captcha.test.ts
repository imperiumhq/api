import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { turnstile } from '../src/lib/captcha'
import { seal } from '../src/lib/crypto'
import { sql } from '../src/lib/db'
import { outbox } from '../src/lib/mail'
import { resetLimits } from '../src/lib/ratelimit'
import { api, signIn, user } from './helpers'

const real = turnstile.fetch
let seen: any[] = []
let answer: (b: any) => unknown

beforeEach(() => {
  resetLimits()
  outbox.length = 0
  seen = []
  answer = (b) => (b.response.startsWith('good-') ? { success: true, action: b.response.slice(5) } : { success: false, 'error-codes': ['invalid-input-response'] })
  turnstile.fetch = async (_url, init) => {
    const b = JSON.parse(String(init.body))
    seen.push(b)
    return Response.json(answer(b))
  }
})
afterEach(() => {
  turnstile.fetch = real
  delete process.env.CAPTCHA_OFF
})

async function on() {
  await sql`insert into panel_settings (key, value) values ('registration', '"open"'::jsonb), ('captcha', ${{ enabled: true, siteKey: 'site-1', secret_enc: Buffer.from(await seal('secret-1')).toString('base64') }})`
}

const forms = [
  ['login', '/auth/login', { login: 'mara', password: 'correct horse' }, 200],
  ['signup', '/auth/register', { username: 'newbie', email: 'newbie@example.com', password: 'a long password' }, 201],
  ['forgot', '/auth/forgot', { email: 'mara@example.com' }, 202],
] as const

describe('every form that shows the check also needs it', () => {
  for (const [form, path, body, ok] of forms) {
    test(form, async () => {
      await user({ username: 'mara', password: 'correct horse' })
      await on()
      expect((await api('POST', path, { body })).data.error).toMatchObject({ code: 'captcha_required', field: 'captcha' })
      expect((await api('POST', path, { body: { ...body, captcha: 'made-up' } })).data.error.code).toBe('captcha_failed')
      const other = form === 'login' ? 'forgot' : 'login'
      expect((await api('POST', path, { body: { ...body, captcha: `good-${other}` } })).data.error.code).toBe('captcha_failed')
      resetLimits()
      expect((await api('POST', path, { body: { ...body, captcha: `good-${form}` }, headers: { 'x-forwarded-for': '203.0.113.9' } })).status).toBe(ok)
      expect(seen.at(-1)).toEqual({ secret: 'secret-1', response: `good-${form}`, remoteip: '203.0.113.9' })
    })
  }
})

test('the sign-in page gets the site key and never the secret', async () => {
  expect((await api('GET', '/auth/methods')).data.captcha).toBeNull()
  await on()
  const r = await api('GET', '/auth/methods')
  expect(r.data.captcha).toEqual({ siteKey: 'site-1' })
  expect(JSON.stringify(r.data)).not.toContain('secret-1')
})

test('nobody gets in when Cloudflare can not be asked, unless the server says so', async () => {
  await user({ username: 'mara', password: 'correct horse' })
  await on()
  const body = { login: 'mara', password: 'correct horse', captcha: 'good-login' }
  turnstile.fetch = async () => {
    throw new Error('offline')
  }
  expect((await api('POST', '/auth/login', { body })).data.error.code).toBe('captcha_down')
  process.env.CAPTCHA_OFF = '1'
  expect((await api('POST', '/auth/login', { body })).status).toBe(200)
})

test('turning it on checks the keys first', async () => {
  const a = await user({ username: 'boss', admin: true })
  const cookie = await signIn(a.id)
  const put = (captcha: object) => api('PUT', '/admin/settings', { cookie, body: { captcha } })
  expect((await put({ enabled: true })).data.error.field).toBe('captcha.siteKey')
  expect((await put({ enabled: true, siteKey: 'site' })).data.error.field).toBe('captcha.secret')
  answer = () => ({ success: false, 'error-codes': ['invalid-input-secret'] })
  expect((await put({ enabled: true, siteKey: 'site', secret: 'wrong' })).data.error.field).toBe('captcha.secret')
  answer = () => ({ success: false, 'error-codes': ['invalid-input-response'] })
  expect((await put({ enabled: true, siteKey: 'site', secret: 'right' })).data.captcha).toEqual({ enabled: true, siteKey: 'site', secret: { set: true } })
})
