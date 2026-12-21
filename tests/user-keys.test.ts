import { expect, test } from 'bun:test'
import { hash } from '../src/lib/crypto'
import { sql } from '../src/lib/db'
import { api, signIn, user } from './helpers'

async function role(name: string, perms: string[]) {
  const [r] = await sql`insert into admin_roles (name, permissions) values (${name}, ${sql.array(perms, 'TEXT')}) returning id::text`
  const u = await user({ username: name.toLowerCase() })
  await sql`update users set admin_role_id = ${r.id} where id = ${u.id}`
  return { ...u, cookie: await signIn(u.id) }
}

async function person() {
  const u = await user({ username: 'sam' })
  const [pass] = await sql`insert into passkeys (user_id, name, credential_id, public_key) values (${u.id}, 'Laptop', ${new Uint8Array([1, 2])}, ${new Uint8Array([3])}) returning id::text`
  const [key] = await sql`insert into api_keys (user_id, name, prefix, secret_hash, scopes) values (${u.id}, 'Bot', 'imp_samsbot1', ${hash('secret')}, '{console.read}') returning id::text`
  const [ssh] = await sql`insert into ssh_keys (user_id, name, fingerprint, public_key) values (${u.id}, 'Desk', 'SHA256:abc', 'ssh-ed25519 AAAA') returning id::text`
  return { ...u, pass: pass.id as string, key: key.id as string, ssh: ssh.id as string }
}

test('lists keys without anything secret', async () => {
  const p = await person()
  const look = await role('Look', ['admin.users.read'])
  const r = await api('GET', `/admin/users/${p.id}/keys`, { cookie: look.cookie })
  expect(r.data.passkeys).toMatchObject([{ id: p.pass, name: 'Laptop', usedAt: null }])
  expect(r.data.apiKeys).toMatchObject([{ id: p.key, name: 'Bot', prefix: 'imp_samsbot1', application: false }])
  expect(r.data.sshKeys).toMatchObject([{ id: p.ssh, fingerprint: 'SHA256:abc' }])
  expect(JSON.stringify(r.data)).not.toContain(hash('secret'))
  expect(JSON.stringify(r.data)).not.toContain('AAAA')
})

test('removes each kind, writes it down and tells the person', async () => {
  const p = await person()
  const help = await role('Help', ['admin.users.access'])
  for (const path of [`passkeys/${p.pass}`, `api-keys/${p.key}`, `ssh-keys/${p.ssh}`]) {
    expect((await api('DELETE', `/admin/users/${p.id}/${path}`, { cookie: help.cookie })).status, path).toBe(204)
    expect((await api('DELETE', `/admin/users/${p.id}/${path}`, { cookie: help.cookie })).status, path).toBe(404)
  }
  const log = await sql`select action, target, before from audit_log order by id`
  expect(log.map((l: { action: string }) => l.action)).toEqual(['users.passkey_remove', 'users.api_key_remove', 'users.ssh_key_remove'])
  expect(log[2]).toMatchObject({ target: 'sam', before: { name: 'Desk', fingerprint: 'SHA256:abc' } })
  const told = await sql`select title, body, kind from notifications where user_id = ${p.id} order by id`
  expect(told).toHaveLength(3)
  expect(told[0]).toMatchObject({ kind: 'login', title: 'A passkey was removed' })
  expect(told[1].body).toContain('Bot')
})

test('looking does not allow removing, and staff keys belong to full admins', async () => {
  const p = await person()
  const look = await role('Look', ['admin.users.read'])
  const help = await role('Help', ['admin.users.access'])
  expect((await api('DELETE', `/admin/users/${p.id}/passkeys/${p.pass}`, { cookie: look.cookie })).status).toBe(403)
  expect((await api('GET', `/admin/users/${look.id}/keys`, { cookie: help.cookie })).status).toBe(403)
  const other = await user({ username: 'other' })
  expect((await api('DELETE', `/admin/users/${other.id}/passkeys/${p.pass}`, { cookie: help.cookie })).status).toBe(404)
  expect(await sql`select 1 from passkeys where id = ${p.pass}`).toHaveLength(1)
})
