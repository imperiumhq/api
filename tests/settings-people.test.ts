import { describe, expect, test } from 'bun:test'
import { hash } from '../src/lib/crypto'
import { sql } from '../src/lib/db'
import { outbox } from '../src/lib/mail'
import { api, signIn, user, world } from './helpers'

async function member(serverId: string, permissions: string[]) {
  const u = await user()
  const [m] = await sql`insert into server_members (server_id, user_id, permissions) values (${serverId}, ${u.id}, ${permissions}) returning id::text`
  return { ...u, member: m.id as string, cookie: await signIn(u.id) }
}

describe('people', () => {
  test('lists the owner, members and pending invites', async () => {
    const w = await world()
    const m = await member(w.server.id, ['console.read'])
    await sql`insert into server_invites (token_hash, server_id, email, permissions, expires_at) values ('a', ${w.server.id}, 'new@example.com', ${['console.read']}, now() + interval '1 day'), ('b', ${w.server.id}, 'old@example.com', ${['console.read']}, now() - interval '1 day')`
    const r = await api('GET', '/servers/smp00001/people', { cookie: w.cookie })
    expect(r.status).toBe(200)
    expect(r.data.owner.username).toBe('owner')
    expect(r.data.members).toEqual([{ id: m.member, user: { id: m.id, username: m.username, email: `${m.username}@example.com` }, permissions: ['console.read'], createdAt: expect.any(String) }])
    expect(r.data.invites.map((i: any) => i.email)).toEqual(['new@example.com'])
  })

  test('the answer is the same whether the address has an account or not', async () => {
    const w = await world()
    await user({ username: 'mara' })
    const ask = (email: string) => api('POST', '/servers/smp00001/people', { cookie: w.cookie, body: { email, permissions: ['console.read'] } })
    const same = (r: { status: number; data: any }) => ({ status: r.status, keys: Object.keys(r.data), invite: { ...r.data.invite, email: '', expiresAt: '' }, mailed: r.data.mailed })
    outbox.length = 0
    const known = await ask('MARA@example.com')
    const unknown = await ask('nobody@example.com')
    expect(known.status).toBe(201)
    expect(same(known)).toEqual(same(unknown))
    expect(outbox.map((m) => m.subject)).toEqual([outbox[0]!.subject, outbox[0]!.subject])
    expect(await sql`select 1 from server_members`).toHaveLength(0)
    const list = (await api('GET', '/servers/smp00001/people', { cookie: w.cookie })).data
    expect(list.members).toEqual([])
    expect(list.invites.map((i: any) => i.email).sort()).toEqual(['mara@example.com', 'nobody@example.com'])
    const log = await sql`select event from activity where server_id = ${w.server.id}`
    expect(log.map((l: any) => l.event)).toEqual(['people.invite', 'people.invite'])
    expect((await ask('owner@example.com')).status).toBe(409)
  })

  test('an account finds its invite, accepts it and then has access', async () => {
    const w = await world()
    const mara = await user({ username: 'mara' })
    const cookie = await signIn(mara.id)
    for (let i = 0; i < 2; i++) await api('POST', '/servers/smp00001/people', { cookie: w.cookie, body: { email: 'mara@example.com', permissions: ['console.read'] } })
    expect([...(await sql`select title from notifications where user_id = ${mara.id}`)]).toMatchObject([{ title: 'You are invited to Survival SMP' }])
    const mine = await api('GET', '/me/invites', { cookie })
    expect(mine.data).toMatchObject([{ server: 'Survival SMP', by: 'owner', permissions: ['console.read'] }])
    const other = await signIn((await user({ username: 'other' })).id)
    expect((await api('GET', '/me/invites', { cookie: other })).data).toEqual([])
    expect((await api('POST', `/me/invites/${mine.data[0].id}/accept`, { cookie: other })).status).toBe(404)
    expect((await api('GET', '/servers/smp00001', { cookie })).status).toBe(404)
    expect((await api('POST', `/me/invites/${mine.data[0].id}/accept`, { cookie })).data).toMatchObject({ server: { id: 'smp00001' }, added: true })
    expect((await api('GET', '/servers/smp00001', { cookie })).status).toBe(200)
    expect((await api('POST', `/me/invites/${mine.data[0].id}/accept`, { cookie })).status).toBe(404)
    expect((await api('POST', '/servers/smp00001/people', { cookie: w.cookie, body: { email: 'mara@example.com', permissions: ['console.read'] } })).status).toBe(409)
  })

  test('an invite can be declined, and an unconfirmed address does not see it', async () => {
    const w = await world()
    const mara = await user({ username: 'mara' })
    const cookie = await signIn(mara.id)
    await api('POST', '/servers/smp00001/people', { cookie: w.cookie, body: { email: 'mara@example.com', permissions: ['console.read'] } })
    const [i] = (await api('GET', '/me/invites', { cookie })).data
    await sql`update users set email_verified_at = null where id = ${mara.id}`
    expect((await api('GET', '/me/invites', { cookie })).data).toEqual([])
    expect((await api('POST', `/me/invites/${i.id}/accept`, { cookie })).status).toBe(404)
    await sql`update users set email_verified_at = now() where id = ${mara.id}`
    expect((await api('DELETE', `/me/invites/${i.id}`, { cookie })).status).toBe(204)
    expect(await sql`select 1 from server_invites`).toHaveLength(0)
  })

  test('inviting a new email stores a hashed token and mails the link', async () => {
    const w = await world()
    outbox.length = 0
    const r = await api('POST', '/servers/smp00001/people', { cookie: w.cookie, body: { email: 'friend@example.com', permissions: ['files.read'] } })
    expect(r.status).toBe(201)
    expect(r.data.invite.email).toBe('friend@example.com')
    const mail = outbox.at(-1)!
    const t = mail.text.match(/invite=([A-Za-z0-9_-]+)/)![1]!
    const [inv] = await sql`select token_hash, expires_at from server_invites`
    expect(inv.token_hash).toBe(hash(t))
    expect(new Date(inv.expires_at).getTime()).toBeGreaterThan(Date.now() + 6 * 86400e3)
    await api('POST', '/servers/smp00001/people', { cookie: w.cookie, body: { email: 'friend@example.com', permissions: ['files.read', 'files.write'] } })
    expect((await sql`select 1 from server_invites`).length).toBe(1)
    expect((await api('DELETE', '/servers/smp00001/people/friend@example.com', { cookie: w.cookie })).status).toBe(204)
    expect((await sql`select 1 from server_invites`).length).toBe(0)
  })

  test('validates email and permission names', async () => {
    const w = await world()
    expect((await api('POST', '/servers/smp00001/people', { cookie: w.cookie, body: { email: 'nope', permissions: ['console.read'] } })).status).toBe(422)
    expect((await api('POST', '/servers/smp00001/people', { cookie: w.cookie, body: { email: 'a@example.com', permissions: ['root.everything'] } })).status).toBe(422)
    expect((await api('POST', '/servers/smp00001/people', { cookie: w.cookie, body: { email: 'a@example.com', permissions: [] } })).status).toBe(422)
    expect((await api('POST', '/servers/smp00001/people', { cookie: w.cookie, body: { email: 'a@example.com', permissions: 'console.read' } })).status).toBe(422)
  })

  test('a member can only give what they have', async () => {
    const w = await world()
    const m = await member(w.server.id, ['people.invite', 'console.read'])
    const r = await api('POST', '/servers/smp00001/people', { cookie: m.cookie, body: { email: 'x@example.com', permissions: ['console.read', 'files.delete'] } })
    expect(r.status).toBe(403)
    expect(r.data.error.message).toContain('files.delete')
    expect((await api('POST', '/servers/smp00001/people', { cookie: m.cookie, body: { email: 'x@example.com', permissions: ['console.read'] } })).status).toBe(201)
  })

  test('editing follows the subset rule, and nobody edits themselves or the owner', async () => {
    const w = await world()
    const editor = await member(w.server.id, ['people.edit', 'console.read', 'console.send'])
    const target = await member(w.server.id, ['console.read'])
    const boss = await member(w.server.id, ['console.read', 'files.delete'])
    const ok = await api('PUT', `/servers/smp00001/people/${target.member}`, { cookie: editor.cookie, body: { permissions: ['console.send', 'console.read'] } })
    expect(ok.status).toBe(200)
    expect(ok.data.member.permissions).toEqual(['console.read', 'console.send'])
    expect((await api('PUT', `/servers/smp00001/people/${target.member}`, { cookie: editor.cookie, body: { permissions: ['files.read'] } })).status).toBe(403)
    expect((await api('PUT', `/servers/smp00001/people/${boss.member}`, { cookie: editor.cookie, body: { permissions: ['console.read'] } })).status).toBe(403)
    expect((await api('PUT', `/servers/smp00001/people/${editor.member}`, { cookie: editor.cookie, body: { permissions: ['console.read', 'console.send', 'people.edit'] } })).status).toBe(403)
    expect((await api('PUT', `/servers/smp00001/people/${boss.member}`, { cookie: w.cookie, body: { permissions: ['console.read'] } })).status).toBe(200)
    const [ownerRow] = await sql`insert into server_members (server_id, user_id, permissions) values (${w.server.id}, ${w.owner.id}, ${['console.read']}) returning id::text`
    expect((await api('PUT', `/servers/smp00001/people/${ownerRow.id}`, { cookie: w.cookie, body: { permissions: ['console.read'] } })).status).toBe(403)
    expect((await api('PUT', '/servers/smp00001/people/999', { cookie: w.cookie, body: { permissions: ['console.read'] } })).status).toBe(404)
  })

  test('removing members', async () => {
    const w = await world()
    const remover = await member(w.server.id, ['people.remove', 'console.read'])
    const target = await member(w.server.id, ['console.read'])
    const boss = await member(w.server.id, ['files.delete'])
    expect((await api('DELETE', `/servers/smp00001/people/${boss.member}`, { cookie: remover.cookie })).status).toBe(403)
    expect((await api('DELETE', `/servers/smp00001/people/${target.member}`, { cookie: remover.cookie })).status).toBe(204)
    expect((await api('DELETE', `/servers/smp00001/people/${remover.member}`, { cookie: remover.cookie })).status).toBe(204)
    expect((await api('GET', '/servers/smp00001/people', { cookie: remover.cookie })).status).toBe(404)
  })

  test('permissions on each route', async () => {
    const w = await world()
    const m = await member(w.server.id, ['console.read'])
    expect((await api('GET', '/servers/smp00001/people', { cookie: m.cookie })).status).toBe(403)
    expect((await api('POST', '/servers/smp00001/people', { cookie: m.cookie, body: { email: 'a@example.com', permissions: ['console.read'] } })).status).toBe(403)
    expect((await api('PUT', `/servers/smp00001/people/${m.member}`, { cookie: m.cookie, body: { permissions: ['console.read'] } })).status).toBe(403)
    expect((await api('DELETE', `/servers/smp00001/people/${m.member}`, { cookie: m.cookie })).status).toBe(403)
    const s = await user()
    expect((await api('GET', '/servers/smp00001/people', { cookie: await signIn(s.id) })).status).toBe(404)
  })
})
