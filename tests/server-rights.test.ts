import { expect, test } from 'bun:test'
import { allPermissions, memberPermissions } from '../contract/permissions'
import { hash } from '../src/lib/crypto'
import { sql } from '../src/lib/db'
import { api, calls, reply, signIn, user, world } from './helpers'

async function member(server: string, permissions: string[]) {
  const u = await user()
  await sql`insert into server_members (server_id, user_id, permissions) values (${server}, ${u.id}, ${permissions})`
  return { ...u, cookie: await signIn(u.id) }
}

async function key(cookie: string, scopes: string[]) {
  const r = await api('POST', '/me/api-keys', { cookie, body: { name: 'k', scopes } })
  expect(r.status).toBe(201)
  return { authorization: `Bearer ${r.data.token}` }
}

test('a key that renames servers can not delete them', async () => {
  const w = await world()
  const rename = await key(w.cookie, ['settings.rename'])
  expect((await api('PATCH', '/servers/smp00001/settings', { headers: rename, body: { name: 'New' } })).status).toBe(200)
  expect((await api('DELETE', '/servers/smp00001', { headers: rename })).status).toBe(403)
  expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(0)
  expect((await api('DELETE', '/servers/smp00001', { headers: await key(w.cookie, ['settings.delete']) })).status).toBe(204)
})

test('the right to delete stays with the owner', async () => {
  const w = await world()
  const m = await member(w.server.id, ['console.read'])
  const [row] = await sql`select id::text from server_members`
  const r = await api('PUT', `/servers/smp00001/people/${row.id}`, { cookie: w.cookie, body: { permissions: [...allPermissions] } })
  expect(r.data.member.permissions).toEqual([...memberPermissions])
  await sql`update server_members set permissions = ${[...allPermissions]}`
  expect((await api('DELETE', '/servers/smp00001', { cookie: m.cookie })).status).toBe(403)
})

test('searching in files needs the right to read them', async () => {
  const w = await world()
  reply('GET /api/servers/.*/files/search', [])
  const names = await member(w.server.id, ['files.read'])
  expect((await api('GET', '/servers/smp00001/files/search?query=a', { cookie: names.cookie })).status).toBe(200)
  for (const q of ['1', 'true']) expect((await api('GET', `/servers/smp00001/files/search?query=a&content=${q}`, { cookie: names.cookie })).status).toBe(403)
  const reads = await member(w.server.id, ['files.read', 'files.read-content'])
  expect((await api('GET', '/servers/smp00001/files/search?query=a&content=1', { cookie: reads.cookie })).status).toBe(200)
  expect((await api('GET', '/servers/smp00001/files/search?query=a&content=1', { headers: await key(w.cookie, ['files.read']) })).status).toBe(403)
})

test('a made-up address does not stop the activity entry', async () => {
  const w = await world()
  const r = await api('PATCH', '/servers/smp00001/settings', { cookie: w.cookie, headers: { 'x-forwarded-for': 'x' }, body: { name: 'New' } })
  expect(r.status).toBe(200)
  expect(await sql`select 1 from activity where event = 'server.settings' and ip is null`).toHaveLength(1)
})

test('a saved login is not sent to another place', async () => {
  const w = await world()
  const put = (profiles: unknown[]) => api('PUT', '/servers/smp00001/imports/profiles', { cookie: w.cookie, body: { profiles } })
  const p = (await put([{ name: 'Old', protocol: 'sftp', host: 'files.example.com', port: 22, username: 'me', secret: 'p4ss' }])).data.items[0]
  for (const change of [{ host: 'evil.example.com' }, { port: 2022 }, { username: 'you' }, { protocol: 'ftp' }, { keyAuth: true }]) {
    const r = await put([{ ...p, ...change }])
    expect([r.status, r.data.error?.field]).toEqual([422, 'profiles.0.secret'])
  }
  expect((await sql`select host, username from import_profiles`)[0]).toMatchObject({ host: 'files.example.com', username: 'me' })
  expect((await put([{ ...p, path: '/world' }])).status).toBe(200)
  expect((await put([{ ...p, host: 'new.example.com', secret: 'again' }])).status).toBe(200)
  expect((await put([{ ...p, host: 'third.example.com', secret: null }])).data.items[0].hasSecret).toBe(false)
})

test('a GitHub token stays with its repository', async () => {
  const w = await world()
  const token = 'ghp_abcdefghijklmnopqrstuvwxyz0123'
  const made = await api('POST', '/servers/smp00001/github', { cookie: w.cookie, body: { repository: 'example/config', branch: 'main', token } })
  const edit = (body: object) => api('PUT', `/servers/smp00001/github/${made.data.repo.id}`, { cookie: w.cookie, body })
  expect((await edit({ repository: 'example/other' })).data.error.field).toBe('token')
  expect((await edit({ branch: 'dev' })).status).toBe(200)
  expect((await edit({ repository: 'example/other', token })).status).toBe(200)
  expect((await edit({ repository: 'example/third', token: null })).status).toBe(200)
})

test('open invites end with the access of the person who sent them', async () => {
  const w = await world()
  const m = await member(w.server.id, ['people.invite', 'console.read'])
  await sql`insert into server_invites (token_hash, server_id, email, permissions, invited_by, expires_at) values (${hash('a')}, ${w.server.id}, 'friend@example.com', '{console.read}', ${m.id}, now() + interval '1 day'), (${hash('b')}, ${w.server.id}, 'mine@example.com', '{console.read}', ${w.owner.id}, now() + interval '1 day')`
  const [row] = await sql`select id::text from server_members`
  expect((await api('DELETE', `/servers/smp00001/people/${row.id}`, { cookie: w.cookie })).status).toBe(204)
  expect((await sql`select email::text from server_invites`).map((i: { email: string }) => i.email)).toEqual(['mine@example.com'])
})
