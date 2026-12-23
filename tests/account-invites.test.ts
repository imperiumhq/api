import { beforeEach, describe, expect, test } from 'bun:test'
import { sql } from '../src/lib/db'
import { resetLimits } from '../src/lib/ratelimit'
import { api, signIn, user, world } from './helpers'
import { codeIn, useMail } from './mail-kit'

const mail = useMail()
beforeEach(() => resetLimits())

async function boss() {
  const u = await user({ username: 'boss', admin: true })
  return { ...u, cookie: await signIn(u.id) }
}

async function staff(permissions: string[]) {
  const [r] = await sql`insert into admin_roles (name, description, permissions) values (${`role${Math.random()}`}, '', ${sql.array(permissions, 'TEXT')}) returning id::text`
  const u = await user({ username: 'helper' })
  await sql`update users set admin_role_id = ${r.id} where id = ${u.id}`
  return { ...u, cookie: await signIn(u.id) }
}

const guest = (cookie: string) => api('POST', '/admin/users', { cookie, body: { username: 'guest', email: 'guest@example.com' } })

describe('invites from an admin', () => {
  test('open once, let the person pick a name and password, and sign them in', async () => {
    const a = await boss()
    const made = await guest(a.cookie)
    expect(made.data.invite).toEqual({ sent: true })
    const token = codeIn(mail.sent[0]!.text, 'account')
    expect((await api('POST', '/auth/invite', { body: { token } })).data).toEqual({ username: 'guest', email: 'guest@example.com', name: '' })
    expect((await api('POST', '/auth/invite/accept', { body: { token, username: 'boss', password: 'a long password' } })).data.error.field).toBe('username')
    const r = await api('POST', '/auth/invite/accept', { body: { token, username: 'mara', password: 'a long password' } })
    expect(r.status).toBe(200)
    expect(r.data.user).toMatchObject({ username: 'mara', name: 'mara', emailVerified: true })
    expect(r.headers.getSetCookie().some((l) => l.startsWith('imperium_session='))).toBe(true)
    expect((await api('POST', '/auth/invite/accept', { body: { token, password: 'another password' } })).status).toBe(422)
    expect((await api('POST', '/auth/invite', { body: { token } })).status).toBe(422)
    expect((await api('POST', '/auth/login', { body: { login: 'mara', password: 'a long password' } })).status).toBe(200)
  })

  test('sending one again ends the first and lasts seven days', async () => {
    const a = await boss()
    const made = await guest(a.cookie)
    const first = codeIn(mail.sent[0]!.text, 'account')
    expect((await api('POST', `/admin/users/${made.data.user.id}/invite`, { cookie: a.cookie })).data).toEqual({ sent: true })
    expect((await api('POST', '/auth/invite', { body: { token: first } })).status).toBe(422)
    expect((await api('POST', '/auth/invite', { body: { token: codeIn(mail.sent[1]!.text, 'account') } })).status).toBe(200)
    const [t] = await sql`select expires_at > now() + interval '6 days' as long from email_tokens`
    expect(t.long).toBe(true)
  })

  test('say why when the mail did not go out, and give full admins the link', async () => {
    const a = await boss()
    const made = await guest(a.cookie)
    mail.refuse()
    const r = await api('POST', `/admin/users/${made.data.user.id}/invite`, { cookie: a.cookie })
    expect(r.data).toMatchObject({ sent: false, reason: 'Resend refused the mail: The domain is not verified.' })
    expect(r.data.url).toContain('/#/invite?account=')
    mail.off()
    expect((await api('POST', `/admin/users/${made.data.user.id}/invite`, { cookie: a.cookie })).data.reason).toBe('Mail is not set up on this panel.')
    const s = await staff(['admin.users'])
    expect((await api('POST', `/admin/users/${made.data.user.id}/invite`, { cookie: s.cookie })).data.url).toBeUndefined()
  })

  test('an account in use gets a reset, not an invite', async () => {
    const a = await boss()
    const u = await user({ username: 'mara', password: 'old password' })
    expect((await api('POST', `/admin/users/${u.id}/invite`, { cookie: a.cookie })).status).toBe(409)
    expect((await api('POST', `/admin/users/${u.id}/reset`, { cookie: a.cookie })).data).toEqual({ sent: true })
    const token = codeIn(mail.sent[0]!.text, 'token')
    expect((await api('POST', '/auth/reset', { body: { token, password: 'a new password' } })).status).toBe(204)
    const [log] = await sql`select after from audit_log where action = 'users.reset_link'`
    expect(log.after).toEqual({ sent: true })
  })
})

describe('server invites', () => {
  test('stay when the mail was refused, and the person who sent it hears about it', async () => {
    const w = await world()
    mail.refuse('secret detail')
    const r = await api('POST', '/servers/smp00001/people', { cookie: w.cookie, body: { email: 'friend@example.com', permissions: ['console.read'] } })
    expect(r.status).toBe(201)
    expect(JSON.stringify(r.data)).not.toContain('secret detail')
    expect((await sql`select 1 from server_invites`)).toHaveLength(1)
    const [n] = await sql`select title, body from notifications where user_id = ${w.owner.id}`
    expect(n.title).toBe('An invite email did not go out')
    expect(n.body).toContain('friend@example.com')
    expect(n.body).not.toContain('secret detail')
  })
})

describe('what staff may do to people', () => {
  test('a role for people can not take over somebody with servers', async () => {
    const w = await world()
    const s = await staff(['admin.users'])
    expect((await api('PATCH', `/admin/users/${w.owner.id}`, { cookie: s.cookie, body: { email: 'mine@example.com' } })).status).toBe(403)
    expect((await api('DELETE', `/admin/users/${w.owner.id}`, { cookie: s.cookie, body: { transferTo: s.id } })).status).toBe(403)
    expect((await api('PATCH', `/admin/users/${w.owner.id}`, { cookie: s.cookie, body: { name: 'Owner' } })).status).toBe(200)
  })

  test('the old address hears about a change by an admin, and open links stop working', async () => {
    const a = await boss()
    const u = await user({ username: 'mara', password: 'old password' })
    await api('POST', `/admin/users/${u.id}/reset`, { cookie: a.cookie })
    const token = codeIn(mail.sent[0]!.text, 'token')
    expect((await api('PATCH', `/admin/users/${u.id}`, { cookie: a.cookie, body: { email: 'new@example.com', note: 'Paid by invoice', externalId: 'whmcs-7' } })).data).toMatchObject({ externalId: 'whmcs-7', note: 'Paid by invoice', emailVerified: false })
    expect(mail.sent[1]!.to).toEqual(['mara@example.com'])
    expect((await api('POST', '/auth/reset', { body: { token, password: 'a new password' } })).status).toBe(422)
    const other = await user({ username: 'zed' })
    expect((await api('PATCH', `/admin/users/${other.id}`, { cookie: a.cookie, body: { externalId: 'whmcs-7' } })).status).toBe(409)
  })

  test('sessions can be seen and ended one by one', async () => {
    const a = await boss()
    const u = await user({ username: 'mara' })
    const cookie = await signIn(u.id)
    await signIn(u.id)
    const list = await api('GET', `/admin/users/${u.id}/sessions`, { cookie: a.cookie })
    expect(list.data).toHaveLength(2)
    const token = cookie.split('=')[1]!
    expect(JSON.stringify(list.data)).not.toContain(token)
    for (const s of list.data) expect((await api('DELETE', `/admin/users/${u.id}/sessions/${s.id}`, { cookie: a.cookie })).status).toBe(204)
    expect((await api('GET', '/me', { cookie })).status).toBe(401)
    expect((await api('DELETE', `/admin/users/${u.id}/sessions/nope`, { cookie: a.cookie })).status).toBe(404)
  })
})

test('an account can be deleted together with its servers', async () => {
  const w = await world()
  const a = await boss()
  const both = await api('DELETE', `/admin/users/${w.owner.id}`, { cookie: a.cookie, body: { deleteServers: true, transferTo: a.id } })
  expect(both.status).toBe(422)
  expect((await api('DELETE', `/admin/users/${w.owner.id}`, { cookie: a.cookie, body: { deleteServers: true } })).status).toBe(204)
  expect((await sql`select 1 from servers`)).toHaveLength(0)
  expect((await sql`select 1 from users where username = 'owner'`)).toHaveLength(0)
  expect((await sql`select action from audit_log order by id`).map((r: { action: string }) => r.action)).toEqual(['servers.delete', 'users.delete'])
})

describe('accounts made by staff who are not full admins', () => {
  const withPassword = (cookie: string, headers: Record<string, string> = {}) => api('POST', '/admin/users', { cookie, headers, body: { username: 'guest', email: 'guest@example.com', password: 'a long password' } })

  test('start with an address that still has to be confirmed', async () => {
    const s = await staff(['admin.users.edit'])
    const r = await withPassword(s.cookie)
    expect(r.status).toBe(201)
    expect(r.data.user.emailVerified).toBe(false)
    expect((await sql`select email_verified_at from users where username = 'guest'`)[0].email_verified_at).toBeNull()
    expect((await api('POST', '/auth/login', { body: { login: 'guest', password: 'a long password' } })).status).toBe(200)
  })

  test('are confirmed at once when a full admin makes them', async () => {
    const a = await boss()
    expect((await withPassword(a.cookie)).data.user.emailVerified).toBe(true)
  })

  test('do not take a server invite before the address is confirmed', async () => {
    const w = await world()
    const s = await staff(['admin.users.edit'])
    await withPassword(s.cookie)
    expect((await api('POST', `/servers/${w.server.short_id}/people`, { cookie: w.cookie, body: { email: 'guest@example.com', permissions: ['console.read'] } })).status).toBeLessThan(300)
    const [g] = await sql`select id::text from users where username = 'guest'`
    const cookie = await signIn(g.id)
    expect((await api('GET', '/me/invites', { cookie })).data).toEqual([])
    expect(await sql`select 1 from server_members where user_id = ${g.id}`).toHaveLength(0)
  })

  test('the invite link is only shown to full admins', async () => {
    mail.off()
    const s = await staff(['admin.users.edit'])
    const r = await guest(s.cookie)
    expect(r.status).toBe(201)
    expect(r.data.invite).toEqual({ sent: false, reason: 'Mail is not set up on this panel.' })
    const a = await boss()
    const full = await api('POST', '/admin/users', { cookie: a.cookie, body: { username: 'other', email: 'other@example.com' } })
    expect(full.data.invite.url).toContain('/#/invite?account=')
  })
})
