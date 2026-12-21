import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createHmac } from 'node:crypto'
import { sql } from '../src/lib/db'
import { useLookup } from '../src/lib/net'
import { resetLimits } from '../src/lib/ratelimit'
import { hooksQueued, hookUrl, outgoing, sendHooks, signature, waitAfter, webhookJobs } from '../src/lib/webhooks'
import { emit } from '../src/plugins/events'
import { api, signIn, user } from './helpers'

const real = outgoing.post
let got: { url: string; headers: Record<string, string>; body: string }[] = []
let answer: () => Response | Promise<Response>

beforeEach(() => {
  resetLimits()
  got = []
  answer = () => new Response('internal detail')
  useLookup(async (h) => (h.startsWith('inside') ? ['10.0.0.5'] : ['93.184.216.34']))
  outgoing.post = async (url, init) => {
    got.push({ url, headers: init.headers as Record<string, string>, body: String(init.body) })
    return answer()
  }
})
afterEach(async () => {
  await hooksQueued()
  outgoing.post = real
  useLookup()
})

async function setup(events = ['user.created']) {
  const a = await user({ username: 'boss', admin: true })
  const cookie = await signIn(a.id)
  const r = await api('POST', '/admin/webhooks', { cookie, body: { name: 'Billing', url: 'https://example.com/hook?key=url-secret', events } })
  expect(r.status).toBe(201)
  return { cookie, id: r.data.webhook.id as string, secret: r.data.secret as string, made: r }
}

const log = async (cookie: string, id: string) => (await api('GET', `/admin/webhooks/${id}/deliveries`, { cookie })).data.items

describe('addresses', () => {
  test('only https and nothing that carries a password', () => {
    expect(hookUrl(' https://example.com/a#x ').href).toBe('https://example.com/a')
    for (const u of ['', 'example.com', 'http://example.com', 'ftp://example.com', 'https://a:b@example.com', 'file:///etc/passwd']) expect(() => hookUrl(u), u).toThrow()
  })

  test('private networks are refused when saving and again when sending', async () => {
    const { cookie, id } = await setup()
    const r = await api('POST', '/admin/webhooks', { cookie, body: { name: 'x', url: 'https://inside.example.com/', events: ['user.created'] } })
    expect(r.data.error).toMatchObject({ field: 'url' })
    outgoing.post = real
    useLookup(async () => ['169.254.169.254'])
    const t = await api('POST', `/admin/webhooks/${id}/test`, { cookie })
    expect(t.data).toMatchObject({ state: 'failed', status: null })
    expect(t.data.error).toContain('private network')
  })
})

test('a delivery is signed over the time and the exact body', async () => {
  const { id, secret, cookie } = await setup()
  emit('user.created', { user: '7', username: 'mara' })
  await hooksQueued()
  expect(got).toHaveLength(1)
  const [t, v1] = got[0]!.headers['imperium-signature']!.split(',').map((p) => p.split('=')[1]!)
  expect(v1).toBe(createHmac('sha256', secret).update(`${t}.${got[0]!.body}`).digest('hex'))
  expect(signature('k', 1, '{}')).toMatch(/^t=1,v1=[0-9a-f]{64}$/)
  expect(JSON.parse(got[0]!.body)).toMatchObject({ event: 'user.created', data: { user: '7', username: 'mara' } })
  expect(await log(cookie, id)).toEqual([expect.objectContaining({ state: 'sent', status: 200, tries: 1 })])
})

test('only the events that were picked, and nothing while it is off', async () => {
  const { id, cookie } = await setup(['server.deleted'])
  emit('user.created', { user: '7', username: 'mara' })
  await hooksQueued()
  await api('PATCH', `/admin/webhooks/${id}`, { cookie, body: { events: ['user.created'], enabled: false } })
  emit('user.created', { user: '8', username: 'bea' })
  await hooksQueued()
  expect(got).toHaveLength(0)
})

test('failures are tried again with longer waits, then given up', async () => {
  const { id, cookie } = await setup()
  answer = () => new Response('no', { status: 500 })
  emit('user.created', { user: '7', username: 'mara' })
  await hooksQueued()
  expect((await log(cookie, id))[0]).toMatchObject({ state: 'waiting', tries: 1, status: 500, error: 'It answered 500.' })
  expect(await sendHooks()).toBe(0)
  expect(got).toHaveLength(1)
  for (let i = 0; i < 6; i++) {
    await sql`update webhook_deliveries set next_at = now()`
    await sendHooks()
  }
  expect((await log(cookie, id))[0]).toMatchObject({ state: 'failed', tries: 7 })
  expect([1, 2, 6, 99].map(waitAfter)).toEqual([1, 5, 720, 720])
  answer = () => new Response(null, { status: 204 })
  expect((await api('POST', `/admin/webhooks/${id}/deliveries/${(await log(cookie, id))[0].id}/retry`, { cookie })).status).toBe(202)
  await hooksQueued()
  expect((await api('GET', '/admin/webhooks', { cookie })).data[0]).toMatchObject({ failingSince: null, lastError: null, waiting: 0 })
})

test('a redirect counts as a failure', async () => {
  const { id, cookie } = await setup()
  answer = () => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } })
  expect((await api('POST', `/admin/webhooks/${id}/test`, { cookie })).data).toMatchObject({ state: 'failed', status: 302 })
  expect(got).toHaveLength(1)
})

test('nothing in the panel gives the address, the secret or an answer away', async () => {
  const { id, cookie, secret, made } = await setup()
  answer = () => new Response('internal detail', { status: 500 })
  await api('POST', `/admin/webhooks/${id}/test`, { cookie })
  await api('PATCH', `/admin/webhooks/${id}`, { cookie, body: { url: 'https://example.org/other?key=url-secret' } })
  const all = JSON.stringify([made.data.webhook, (await api('GET', '/admin/webhooks', { cookie })).data, await log(cookie, id), (await api('GET', '/admin/audit', { cookie })).data])
  for (const s of ['url-secret', secret, 'internal detail']) expect(all).not.toContain(s)
  const [row] = await sql`select url_enc, secret_enc from webhooks`
  expect(Buffer.from(row.url_enc).toString('latin1')).not.toContain('url-secret')
  expect(Buffer.from(row.secret_enc).toString('latin1')).not.toContain(secret)
  expect((await api('POST', `/admin/webhooks/${id}/secret`, { cookie })).data.secret).not.toBe(secret)
})

test('one that never works is turned off after a week and admins hear about it', async () => {
  const { cookie } = await setup()
  await sql`update webhooks set failing_since = now() - interval '8 days'`
  expect((await webhookJobs()).turnedOff).toBe(1)
  expect((await api('GET', '/admin/webhooks', { cookie })).data[0].enabled).toBe(false)
  expect((await sql`select title from notifications`)[0].title).toBe('The webhook Billing was turned off')
})
