import { expect, test } from 'bun:test'
import { sql } from '../src/lib/db'
import { hideLogin, isSecret } from '../src/lib/hidden'
import { api, signIn, user, world } from './helpers'

test('values that open something are known by their name or their look', () => {
  for (const env of ['DATABASE_URL', 'MYSQL_CONNECTION_STRING', 'STEAM_ACC', 'GSLT', 'RCON_PASSWORD', 'API_TOKEN', 'LICENSE']) expect([env, isSecret(env, 'x')]).toEqual([env, true])
  for (const env of ['SERVER_JARFILE', 'MINECRAFT_VERSION', 'MAX_PLAYERS', 'SERVER_URL', 'AUTHOR']) expect([env, isSecret(env, 'https://example.com/a')]).toEqual([env, false])
  expect(isSecret('ANYTHING', 'mysql://u1:pw@db.example.com:3306/s1')).toBe(true)
  expect(hideLogin('mysql://u1:p%40w@db.example.com:3306/s1?charset=utf8mb4')).toBe('mysql://u1:***@db.example.com:3306/s1?charset=utf8mb4')
  expect(hideLogin('http://example.com:8080/a@b')).toBe('http://example.com:8080/a@b')
})

test('a linked database shows its password only to people who may see or change it', async () => {
  const w = await world()
  const url = 'mysql://u1:very-secret@db.example.com:3306/s1'
  const [v] = await sql`insert into template_variables (template_id, env, name, default_value, rules, user_editable, user_viewable) values (${w.template}, 'DB_LINK', 'Database', '', 'nullable|string', true, true) returning id::text`
  await sql`insert into server_variables (server_id, variable_id, value) values (${w.server.id}, ${v.id}, ${url})`
  const seen = async (permissions: string[]) => {
    const u = await user()
    await sql`insert into server_members (server_id, user_id, permissions) values (${w.server.id}, ${u.id}, ${sql.array(permissions, 'TEXT')})`
    const r = await api('GET', '/servers/smp00001/startup', { cookie: await signIn(u.id) })
    return r.data.variables.find((x: { env: string }) => x.env === 'DB_LINK').value
  }
  expect(await seen(['startup.read'])).toBe('mysql://u1:***@db.example.com:3306/s1')
  expect(await seen(['startup.read', 'startup.write'])).toBe(url)
  expect(await seen(['startup.read', 'databases.view-password'])).toBe(url)
})
