import { expect, test } from 'bun:test'
import { sql } from '../src/lib/db'
import { mails, trySend } from '../src/lib/mail'
import { pruneMailLog } from '../src/lib/mail-log'
import { api, signIn, user } from './helpers'
import { codeIn, useMail } from './mail-kit'

const post = useMail()

async function boss() {
  const b = await user({ username: 'boss', admin: true })
  return signIn(b.id)
}

test('writes down what went out, without the text, the link or the token', async () => {
  const cookie = await boss()
  const sam = await user({ username: 'sam', password: 'long password' })
  expect((await api('POST', `/admin/users/${sam.id}/reset`, { cookie })).data).toEqual({ sent: true })
  const token = codeIn(post.sent[0]!.text, 'token')
  const r = await api('GET', '/admin/mail', { cookie })
  expect(r.data.keptDays).toBe(30)
  expect(r.data.items).toMatchObject([{ kind: 'reset', to: 'sam@example.com', subject: 'Reset your password', state: 'sent', provider: 'resend', providerId: 'm1', error: null, user: { username: 'sam' }, canResend: true }])
  const [row] = await sql`select to_jsonb(l)::text as all from mail_log l`
  expect(row.all).not.toContain(token)
  expect(row.all).not.toContain('Choose a new password')
})

test('says why a mail did not go out', async () => {
  const cookie = await boss()
  post.refuse('The domain is not verified')
  await trySend(mails.test('a@example.com'))
  post.off()
  await trySend(mails.test('b@example.com'))
  const r = await api('GET', '/admin/mail', { cookie })
  expect(r.data.items.map((m: { state: string }) => m.state)).toEqual(['skipped', 'failed'])
  expect(r.data.items[1].error).toContain('The domain is not verified')
  expect((await api('GET', '/admin/mail?state=failed', { cookie })).data.items).toHaveLength(1)
  expect((await api('GET', '/admin/mail?q=b%40exa', { cookie })).data.items).toHaveLength(1)
})

test('sends again with a new link, to the address the account has now', async () => {
  const cookie = await boss()
  const sam = await user({ username: 'sam', password: 'long password' })
  await api('POST', `/admin/users/${sam.id}/reset`, { cookie })
  const [first] = (await api('GET', '/admin/mail', { cookie })).data.items
  expect((await api('POST', `/admin/mail/${first.id}/resend`, { cookie })).data).toEqual({ sent: true })
  expect(codeIn(post.sent[1]!.text, 'token')).not.toBe(codeIn(post.sent[0]!.text, 'token'))
  const list = (await api('GET', '/admin/mail', { cookie })).data.items
  expect(list).toHaveLength(2)
  expect(list[1].resentBy).toBe('boss')
  await sql`update users set email = 'new@example.com' where id = ${sam.id}`
  expect((await api('GET', '/admin/mail', { cookie })).data.items[0].canResend).toBe(false)
  expect((await api('POST', `/admin/mail/${first.id}/resend`, { cookie })).status).toBe(409)
  expect(post.sent).toHaveLength(2)
})

test('mails whose link is gone can not be sent again', async () => {
  const cookie = await boss()
  await trySend(mails.serverInvite('x@example.com', 'boss', 'Survival', 7, 'https://panel.example.com/#/signup?invite=abc'))
  const [m] = (await api('GET', '/admin/mail', { cookie })).data.items
  expect(m.canResend).toBe(false)
  expect((await api('POST', `/admin/mail/${m.id}/resend`, { cookie })).status).toBe(409)
})

test('is kept as long as the setting says, and not at all when it is off', async () => {
  const cookie = await boss()
  await trySend(mails.test('a@example.com'))
  await sql`update mail_log set created_at = now() - interval '8 days'`
  expect(await pruneMailLog()).toBe(0)
  expect((await api('PUT', '/admin/settings', { cookie, body: { mail: { logDays: 7 } } })).status).toBe(200)
  expect(await pruneMailLog()).toBe(1)
  await api('PUT', '/admin/settings', { cookie, body: { mail: { logDays: 0 } } })
  await trySend(mails.test('a@example.com'))
  expect(await sql`select 1 from mail_log`).toHaveLength(0)
  expect(post.sent).toHaveLength(2)
})

test('is for full admins, and goes with the account', async () => {
  const cookie = await boss()
  const [role] = await sql`insert into admin_roles (name, permissions) values ('Staff', '{admin.settings,admin.users}') returning id::text`
  const s = await user({ username: 'staff' })
  await sql`update users set admin_role_id = ${role.id} where id = ${s.id}`
  expect((await api('GET', '/admin/mail', { cookie: await signIn(s.id) })).status).toBe(403)
  await trySend(mails.notices('staff@example.com', [{ title: 'A backup failed', body: 'x', link: 'https://x' }], 'https://x'))
  expect((await api('GET', '/admin/mail', { cookie })).data.items).toHaveLength(1)
  await sql`delete from users where id = ${s.id}`
  expect((await api('GET', '/admin/mail', { cookie })).data.items).toHaveLength(0)
})
