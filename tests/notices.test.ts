import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { sql } from '../src/lib/db'
import { ApiError } from '../src/lib/http'
import { syncNode } from '../src/lib/node-sync'
import { discord, notices } from '../src/lib/notices'
import { resetLimits } from '../src/lib/ratelimit'
import { api, reply, signIn, user, world } from './helpers'
import { useMail } from './mail-kit'

const mail = useMail()
const real = discord.post
const hook = 'https://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz_ABCDEF-123'
let posts: { url: string; payload: any }[] = []
let status = 200

beforeEach(() => {
  resetLimits()
  posts = []
  status = 200
  discord.post = async (url, payload) => {
    posts.push({ url, payload })
    return new Response('{}', { status })
  }
})
afterEach(() => {
  discord.post = real
})

async function person(prefs: Record<string, [boolean, boolean, boolean]> = {}) {
  const u = await user({ username: 'mara', password: 'correct horse' })
  const cookie = await signIn(u.id)
  for (const [event, [email, push, chat]] of Object.entries(prefs)) await sql`insert into notification_prefs (user_id, event, email, push, discord) values (${u.id}, ${event}, ${email}, ${push}, ${chat})`
  return { ...u, cookie }
}

const add = (id: string, kind = 'crash', title = 'It fell over') => sql`insert into notifications (user_id, kind, title, body) values (${id}, ${kind}, ${title}, 'Out of memory.')`

describe('a notification goes where the person asked', () => {
  test('by email once, not twice', async () => {
    const u = await person()
    await add(u.id)
    expect(await notices()).toEqual({ routed: 1, sent: 1 })
    expect(await notices()).toEqual({ routed: 0, sent: 0 })
    expect(mail.sent).toHaveLength(1)
    expect(mail.sent[0]).toMatchObject({ to: ['mara@example.com'], subject: 'It fell over' })
  })

  test('turning a type off stops it everywhere it was turned off', async () => {
    const u = await person({ crash: [false, false, false] })
    await add(u.id)
    await add(u.id, 'backup', 'A backup failed')
    await notices()
    expect(mail.sent.map((m) => m.subject)).toEqual(['A backup failed'])
    const list = await api('GET', '/me/notifications', { cookie: u.cookie })
    expect(list.data.items.map((n: any) => n.title)).toEqual(['A backup failed'])
    expect(list.data.unread).toBe(1)
  })

  test('to Discord without pinging anyone', async () => {
    const u = await person({ crash: [false, true, true] })
    await api('PUT', '/me/notification-prefs', { cookie: u.cookie, body: { webhookUrl: hook } })
    await add(u.id, 'crash', '@everyone SMP crashed')
    await notices()
    expect(posts).toHaveLength(1)
    expect(posts[0]!.url).toBe(hook)
    expect(posts[0]!.payload.allowed_mentions).toEqual({ parse: [] })
    expect(mail.sent).toHaveLength(0)
  })

  test('not to an address nobody confirmed, and not to suspended people', async () => {
    const u = await person()
    await sql`update users set email_verified_at = null where id = ${u.id}`
    await add(u.id)
    const s = await user({ username: 'gone' })
    await sql`update users set suspended_at = now() where id = ${s.id}`
    await add(s.id)
    expect(await notices()).toEqual({ routed: 0, sent: 0 })
  })
})

test('many at once become one message', async () => {
  const u = await person()
  await add(u.id, 'crash', 'First')
  await notices()
  for (let i = 0; i < 4; i++) await add(u.id, 'crash', `Again ${i}`)
  await notices()
  expect(mail.sent).toHaveLength(1)
  await sql`update notification_sends set done_at = now() - interval '6 minutes' where state = 'sent'`
  await sql`update notification_sends set next_at = now() where state = 'waiting'`
  await notices()
  expect(mail.sent).toHaveLength(2)
  expect(mail.sent[1]!.subject).toStartWith('4 things happened')
})

test('a refused mail is tried again and given up in the end', async () => {
  const u = await person()
  mail.refuse()
  await add(u.id)
  for (let i = 0; i < 6; i++) {
    await notices()
    await sql`update notification_sends set next_at = now() where state = 'waiting'`
  }
  expect((await sql`select state, tries, error from notification_sends`)[0]).toMatchObject({ state: 'failed', tries: 6, error: expect.stringContaining('Resend refused') })
})

test('a deleted Discord webhook is turned off and the person sees why', async () => {
  const u = await person({ crash: [false, true, true] })
  await api('PUT', '/me/notification-prefs', { cookie: u.cookie, body: { webhookUrl: hook } })
  status = 404
  await add(u.id)
  await notices()
  await add(u.id)
  await notices()
  expect(posts).toHaveLength(1)
  expect((await api('GET', '/me/notification-prefs', { cookie: u.cookie })).data.discord.error).toContain('does not exist')
  status = 200
  expect((await api('POST', '/me/notification-prefs/test', { cookie: u.cookie, body: { channel: 'discord' } })).data).toEqual({ sent: true })
  expect((await api('GET', '/me/notification-prefs', { cookie: u.cookie })).data.discord.error).toBeNull()
})

test('old plain webhook links are sealed', async () => {
  const u = await person()
  await sql`update users set notify_webhook_url = ${hook} where id = ${u.id}`
  expect((await api('GET', '/me/notification-prefs', { cookie: u.cookie })).data.discord.set).toBe(true)
  await notices()
  const [row] = await sql`select notify_webhook_url, notify_webhook_enc is not null as sealed from users where id = ${u.id}`
  expect(row).toEqual({ notify_webhook_url: null, sealed: true })
})

test('a sign-in from a new browser is told, the first one ever is not', async () => {
  const u = await person()
  const body = { login: 'mara', password: 'correct horse' }
  const first = await api('POST', '/auth/login', { body })
  const device = first.headers.getSetCookie().find((l) => l.startsWith('imperium_device='))!.split(';')[0]!
  await api('POST', '/auth/login', { body, cookie: device })
  expect(await sql`select 1 from notifications where user_id = ${u.id}`).toHaveLength(0)
  await api('POST', '/auth/login', { body, headers: { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0', 'x-forwarded-for': '203.0.113.9' } })
  const [n] = await sql`select kind, title, body from notifications where user_id = ${u.id}`
  expect(n).toMatchObject({ kind: 'login', title: 'New sign-in' })
  expect(n.body).toStartWith('Firefox on Linux, from 203.0.113.9.')
})

test('notices written by other parts of the panel follow the same choices', async () => {
  const w = await world()
  const a = await user({ username: 'boss', admin: true })
  const b = await user({ username: 'second', admin: true })
  await sql`insert into notification_prefs (user_id, event, email, push, discord) values (${b.id}, 'node', false, false, false)`
  await sql`update nodes set last_seen_at = now() - interval '1 hour', offline_since = now() - interval '10 minutes' where id = ${w.node}`
  reply('GET /api/system', () => {
    throw new ApiError(503, 'node_offline', 'No answer.')
  })
  await syncNode(sql, w.node)
  await notices()
  expect(mail.sent.map((m) => [m.to[0], m.subject])).toEqual([['boss@example.com', 'Falkenstein 1 is offline']])
  expect((await api('GET', '/me/notifications', { cookie: await signIn(a.id) })).data.unread).toBe(1)
  expect((await api('GET', '/me/notifications', { cookie: await signIn(b.id) })).data.unread).toBe(0)
})
