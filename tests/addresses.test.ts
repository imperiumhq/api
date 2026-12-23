import { expect, test } from 'bun:test'
import { HttpDaemon } from '../src/daemon/http'
import { plainPath } from '../src/lib/address'
import { sql } from '../src/lib/db'
import { panelCall } from '../src/plugins/panel'
import type { PluginRow } from '../src/plugins/registry'
import { calls, world } from './helpers'

test('dots, backslashes and line breaks are found however they are written', () => {
  for (const path of ['/a/b', '/a%20b', '/a..b/...', '/a%2Fb', '/100%', '/na%C3%AFve']) expect(plainPath(path), path).toBe(true)
  for (const path of ['/a/../b', '/./a', '/%2e%2E/a', '/%252e%252E/a', '/a%2f..%2fb', '/a\\b', '/a%5Cb', '/a\tb', '/a%0ab']) expect(plainPath(path), path).toBe(false)
})

test('a plugin can not turn an id into another address of the panel', async () => {
  const w = await world()
  const [u] = await sql`select uuid::text, email::text from users where id = ${w.owner.id}`
  const auth = { via: 'session' as const, user: { id: w.owner.id, uuid: u.uuid, username: 'owner', email: u.email, name: '', admin: false, suspended: false, adminRoleId: null } }
  const row = { id: 'acme.x', trusted: false, granted: ['players.read', 'players.manage', 'servers.backups', 'servers.read'], manifest: { kind: 'plugin', name: 'X' } } as unknown as PluginRow
  const server = w.server.short_id
  for (const id of ['..', '.', '%2e%2e', '%2E%2E', '..\\..']) {
    await expect(panelCall(row, 'players.get', { server, player: id }, auth), id).rejects.toMatchObject({ status: 422 })
    await expect(panelCall(row, 'players.action', { server, player: id, action: 'kick' }, auth), id).rejects.toMatchObject({ status: 422 })
    await expect(panelCall(row, 'servers.backups.get', { server, backup: id }, auth), id).rejects.toMatchObject({ status: 422 })
  }
  expect(calls).toHaveLength(0)
  expect(await panelCall(row, 'servers.get', { server }, auth)).toMatchObject({ id: server })
})

test('the key of a node only goes to that node and only to its api', async () => {
  const heard: string[] = []
  const node = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req) => (heard.push(new URL(req.url).pathname), Response.json({ ok: true })) })
  const other = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req) => (heard.push(`other ${new URL(req.url).pathname}`), Response.json({ ok: true })) })
  try {
    const d = new HttpDaemon({ id: '1', place: { url: `http://127.0.0.1:${node.port}`, cert: null }, key: 'k', next: null })
    for (const path of [`//127.0.0.1:${other.port}/api/x`, `http://127.0.0.1:${other.port}/api/x`, '/api/servers/a/schedules/../../b', '/api/servers/%2e%2e/%2e%2e/x', '/api/a\\..\\b', '/other']) await expect(d.call('GET', path), path).rejects.toMatchObject({ status: 502 })
    expect(heard).toEqual([])
    expect(await d.call<unknown>('GET', '/api/servers/a/backups/b%20c', undefined, { file: '../x' })).toEqual({ ok: true })
    expect(heard).toEqual(['/api/servers/a/backups/b%20c'])
  } finally {
    node.stop(true)
    other.stop(true)
  }
})
