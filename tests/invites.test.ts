import { beforeEach, describe, expect, test } from 'bun:test'
import { hash } from '../src/lib/crypto'
import { sql } from '../src/lib/db'
import { outbox } from '../src/lib/mail'
import { resetLimits } from '../src/lib/ratelimit'
import { api, signIn, user, world } from './helpers'

beforeEach(() => {
  resetLimits()
  outbox.length = 0
})

const form = { username: 'newbie', email: 'newbie@example.com', password: 'a long password' }

const setRegistration = (mode: string) => sql`insert into panel_settings (key, value) values ('registration', ${mode}) on conflict (key) do update set value = excluded.value`

async function invite(serverId: string, email: string, invitedBy: string, opts: { token?: string; expired?: boolean } = {}) {
  const t = opts.token ?? 'invite-token'
  await sql`insert into server_invites (token_hash, server_id, email, permissions, invited_by, expires_at)
    values (${hash(t)}, ${serverId}, ${email}, ${['console.read', 'files.read']}, ${invitedBy}, now() + ${opts.expired ? '-1 hour' : '1 day'}::interval)`
  return t
}

const accepted = async (t: string) => (await sql`select accepted_at from server_invites where token_hash = ${hash(t)}`)[0].accepted_at

describe('register with an invite', () => {
  test('adds the member, marks the invite accepted and tells the inviter', async () => {
    const w = await world()
    await setRegistration('invite')
    const t = await invite(w.server.id, 'newbie@example.com', w.owner.id)
    const r = await api('POST', '/auth/register', { body: { ...form, invite: t } })
    expect(r.status).toBe(201)
    expect(r.data.server).toEqual({ id: 'smp00001', name: 'Survival SMP' })
    expect(r.data.user.emailVerified).toBe(true)
    expect(outbox).toHaveLength(0)
    const [m] = await sql`select m.permissions from server_members m join users u on u.id = m.user_id where u.username = 'newbie' and m.server_id = ${w.server.id}`
    expect(m.permissions).toEqual(['console.read', 'files.read'])
    expect(await accepted(t)).not.toBeNull()
    const [n] = await sql`select kind, title from notifications where user_id = ${w.owner.id}`
    expect(n).toEqual({ kind: 'invite', title: 'newbie accepted your invite' })
    const [a] = await sql`select event, subject from activity where server_id = ${w.server.id} and event = 'people.joined'`
    expect(a).toEqual({ event: 'people.joined', subject: 'newbie' })
    expect((await api('POST', '/auth/register', { body: { ...form, username: 'again', invite: t } })).status).toBe(422)
  })

  test('nothing is kept when the account cannot be made', async () => {
    const w = await world()
    await setRegistration('invite')
    const t = await invite(w.server.id, 'newbie@example.com', w.owner.id)
    await user({ username: 'newbie' })
    expect((await api('POST', '/auth/register', { body: { ...form, invite: t } })).status).toBe(409)
    expect(await accepted(t)).toBeNull()
    expect((await sql`select count(*)::int as n from server_members`)[0].n).toBe(0)
  })

  test('works in open mode too, and expired invites are refused', async () => {
    const w = await world()
    await setRegistration('open')
    const old = await invite(w.server.id, 'newbie@example.com', w.owner.id, { token: 'old', expired: true })
    expect((await api('POST', '/auth/register', { body: { ...form, invite: old } })).data.error.field).toBe('invite')
    const t = await invite(w.server.id, 'newbie@example.com', w.owner.id, { token: 'fresh' })
    expect((await api('POST', '/auth/register', { body: { ...form, invite: t } })).status).toBe(201)
    expect((await sql`select count(*)::int as n from server_members`)[0].n).toBe(1)
  })
})

describe('POST /invites/accept', () => {
  test('an existing account joins with a matching email', async () => {
    const w = await world()
    const bea = await user({ username: 'bea' })
    const t = await invite(w.server.id, 'Bea@Example.com', w.owner.id)
    const cookie = await signIn(bea.id)
    const r = await api('POST', '/invites/accept', { cookie, body: { token: t } })
    expect(r.status).toBe(200)
    expect(r.data).toEqual({ server: { id: 'smp00001', name: 'Survival SMP' }, permissions: ['console.read', 'files.read'], added: true })
    expect((await api('GET', '/servers/smp00001', { cookie })).status).toBe(200)
    expect(await accepted(t)).not.toBeNull()
    expect((await sql`select count(*)::int as n from notifications where user_id = ${w.owner.id} and kind = 'invite'`)[0].n).toBe(1)
    expect((await api('POST', '/invites/accept', { cookie, body: { token: t } })).status).toBe(422)
  })

  test('refuses another email, the owner, bad tokens and signed-out callers', async () => {
    const w = await world()
    const t = await invite(w.server.id, 'someone@example.com', w.owner.id)
    const bea = await user({ username: 'bea' })
    const other = await api('POST', '/invites/accept', { cookie: await signIn(bea.id), body: { token: t } })
    expect(other.status).toBe(403)
    expect(other.data.error.code).toBe('invite_email')
    expect(await accepted(t)).toBeNull()
    const mine = await invite(w.server.id, 'owner@example.com', w.owner.id, { token: 'self' })
    expect((await api('POST', '/invites/accept', { cookie: w.cookie, body: { token: mine } })).status).toBe(409)
    expect((await api('POST', '/invites/accept', { cookie: w.cookie, body: { token: 'nope' } })).data.error.field).toBe('token')
    expect((await api('POST', '/invites/accept', { cookie: w.cookie, body: {} })).status).toBe(422)
    expect((await api('POST', '/invites/accept', { body: { token: t } })).status).toBe(401)
  })
})

describe('first admin', () => {
  test('the first account is an admin even with sign-ups off, and it is audited', async () => {
    const r = await api('POST', '/auth/register', { body: form })
    expect(r.status).toBe(201)
    expect(r.data.user.admin).toBe(true)
    const [log] = await sql`select a.action, a.target, a.actor_id::text from audit_log a`
    expect(log).toEqual({ action: 'users.first_admin', target: 'newbie', actor_id: r.data.user.id })
    const next = await api('POST', '/auth/register', { body: { ...form, username: 'second', email: 'second@example.com' } })
    expect(next.status).toBe(403)
  })

  test('later accounts are not admins', async () => {
    await setRegistration('open')
    expect((await api('POST', '/auth/register', { body: form })).data.user.admin).toBe(true)
    const r = await api('POST', '/auth/register', { body: { ...form, username: 'second', email: 'second@example.com' } })
    expect(r.data.user.admin).toBe(false)
    expect((await sql`select count(*)::int as n from audit_log where action = 'users.first_admin'`)[0].n).toBe(1)
  })

  test('the first account needs no invite in invite mode', async () => {
    await setRegistration('invite')
    const r = await api('POST', '/auth/register', { body: form })
    expect(r.status).toBe(201)
    expect(r.data.user.admin).toBe(true)
  })

  test('two sign-ups at once make only one admin', async () => {
    await setRegistration('open')
    const rs = await Promise.all([0, 1, 2].map((i) => api('POST', '/auth/register', { body: { ...form, username: `racer${i}`, email: `r${i}@example.com` } })))
    expect(rs.every((r) => r.status === 201)).toBe(true)
    expect((await sql`select count(*)::int as n from users where admin`)[0].n).toBe(1)
  })
})
