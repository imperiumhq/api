import { afterEach, beforeAll, beforeEach, expect, test } from 'bun:test'
import { daemonFor, useDaemon } from '../src/daemon/client'
import { fingerprintOf } from '../src/daemon/place'
import { changeKey, forgetSecure, prove, secureTiming, troubleOf } from '../src/daemon/secure'
import { open, seal } from '../src/lib/crypto'
import { sql } from '../src/lib/db'
import { syncNode } from '../src/lib/node-sync'
import { api, app, signIn, user, world } from './helpers'
import { FakeNode, certificate, type Pair } from './node-kit'

const KEY = 'the-key-from-the-pairing-0123456789'
const usual = { ...secureTiming }
let one: Pair
let two: Pair
let node: FakeNode
let was: ReturnType<typeof useDaemon>

beforeAll(() => {
  one = certificate()
  two = certificate()
})

beforeEach(async () => {
  was = useDaemon(undefined)
  forgetSecure()
  Object.assign(secureTiming, { settleMs: 0, lookMs: 0, strangeMs: 0, keyMs: 0 })
  node = await new FakeNode(KEY, one).start()
})

afterEach(() => {
  useDaemon(was)
  Object.assign(secureTiming, usual)
  node.stop()
})

async function linked(url = node.url, features: string[] = ['tls']) {
  const w = await world()
  await sql`update nodes set api_url = ${url}, token_enc = ${await seal(KEY)}, last_seen_at = now(), facts = ${{ features }} where id = ${w.node}`
  return w
}

const saved = async (id: string) => {
  const [n] = await sql`select api_url, tls_cert, token_enc, token_next_enc, encrypted_at, key_changed_at from nodes where id = ${id}`
  return { ...n, key: await open(new Uint8Array(n.token_enc)) }
}
const ask = async (id: string) => (await daemonFor(id)).call<{ version: string }>('GET', '/api/system')
const boss = async () => signIn((await user({ admin: true })).id)

test('an existing node moves to its certificate before the key is sent again', async () => {
  const w = await linked()
  expect((await ask(w.node)).version).toBe('1.0.0')
  const n = await saved(w.node)
  expect(n.api_url).toBe(`https://0.0.0.0:${node.port}`)
  expect(fingerprintOf(n.tls_cert)).toBe(fingerprintOf(one.cert))
  expect(n.encrypted_at).not.toBeNull()
  expect(node.openKeys()).toHaveLength(0)
  expect(await sql`select 1 from audit_log where action = 'nodes.encrypted'`).toHaveLength(1)
})

test('an older daemon goes on over http and is marked', async () => {
  node.mode = 'old'
  const w = await linked(node.url, [])
  await ask(w.node)
  expect((await saved(w.node)).tls_cert).toBeNull()
  expect(node.openKeys()).toHaveLength(1)
  const n = (await api('GET', '/admin/nodes', { cookie: await boss() })).data[0]
  expect(n.connection).toMatchObject({ state: 'open', why: 'old_daemon', fingerprint: null })
})

test('a node that was there before waits until this panel has settled', async () => {
  secureTiming.settleMs = 60 * 60_000
  const w = await linked()
  await ask(w.node)
  expect((await saved(w.node)).tls_cert).toBeNull()
  await sql`update nodes set paired_at = now() + interval '1 second' where id = ${w.node}`
  await ask(w.node)
  expect((await saved(w.node)).tls_cert).not.toBeNull()
})

test('someone who changes the answer gets neither the key nor a place', async () => {
  node.mode = 'forged'
  const w = await linked()
  await expect(ask(w.node)).rejects.toMatchObject({ code: 'node_certificate' })
  expect(node.heard.every((h) => h.key === null)).toBe(true)
  expect((await saved(w.node)).tls_cert).toBeNull()
  expect(await prove(node.url, KEY)).toBe('changed_answer')
})

test('a connection that only lets http through stays marked and does not break the node', async () => {
  node.mode = 'no_tls'
  const w = await linked()
  await ask(w.node)
  expect(troubleOf(w.node)).toBe('blocked')
  expect((await saved(w.node)).tls_cert).toBeNull()
})

test('once encrypted there is no way back to http', async () => {
  const w = await linked()
  await ask(w.node)
  node.heard.length = 0
  node.mode = 'no_tls'
  await expect(ask(w.node)).rejects.toMatchObject({ status: 503 })
  expect(node.openKeys()).toHaveLength(0)
  const cookie = await boss()
  await api('PATCH', `/admin/nodes/${w.node}`, { cookie, body: { apiUrl: node.url } })
  expect((await saved(w.node)).api_url).toStartWith('https://')
  await sql`update nodes set api_url = ${node.url} where id = ${w.node}`
  await expect(ask(w.node)).rejects.toMatchObject({ status: 503 })
  expect(node.openKeys()).toHaveLength(0)
})

test('another machine at the address gets nothing', async () => {
  const w = await linked()
  await ask(w.node)
  await node.swap(two)
  node.key = 'the-key-of-someone-else-0123456789'
  node.heard.length = 0
  await expect(ask(w.node)).rejects.toMatchObject({ code: 'node_certificate' })
  expect(node.heard.every((h) => h.key === null)).toBe(true)
  expect(fingerprintOf((await saved(w.node)).tls_cert)).toBe(fingerprintOf(one.cert))
  const n = (await api('GET', '/admin/nodes', { cookie: await boss() })).data[0]
  expect(n.connection).toMatchObject({ state: 'encrypted', why: 'certificate' })
})

test('the same node with a new certificate proves itself, and admins hear of it', async () => {
  const w = await linked()
  await boss()
  await ask(w.node)
  await node.swap(two)
  expect((await ask(w.node)).version).toBe('1.0.0')
  expect(fingerprintOf((await saved(w.node)).tls_cert)).toBe(fingerprintOf(two.cert))
  expect(node.openKeys()).toHaveLength(0)
  expect(await sql`select 1 from audit_log where action = 'nodes.certificate_changed'`).toHaveLength(1)
  expect(await sql`select 1 from notifications where title like '%new certificate'`).toHaveLength(1)
})

test('the key that once went over http is replaced over tls', async () => {
  const w = await linked()
  await syncNode(sql, w.node)
  const n = await saved(w.node)
  expect(n.key).not.toBe(KEY)
  expect(n.key).toBe(node.key)
  expect(n.token_next_enc).toBeNull()
  expect(node.heard.filter((h) => h.path === '/api/system/secure')).toEqual([expect.objectContaining({ tls: true, key: KEY })])
  await syncNode(sql, w.node)
  expect((await saved(w.node)).key).toBe(n.key)
})

test('a lost answer while the key changes does not lose the node', async () => {
  const w = await linked()
  const before = await daemonFor(w.node)
  node.loseAnswer = true
  await expect(changeKey(w.node, true)).rejects.toMatchObject({ status: 502 })
  expect((await saved(w.node)).token_next_enc).not.toBeNull()
  expect((await ask(w.node)).version).toBe('1.0.0')
  const n = await saved(w.node)
  expect([n.key, n.token_next_enc]).toEqual([node.key, null])
  expect(await before.call<{ version: string }>('GET', '/api/system')).toMatchObject({ version: '1.0.0' })
})

test('the key stays while a server moves and is never sent without encryption', async () => {
  const w = await linked()
  await ask(w.node)
  const [m] = await sql`insert into server_transfers (server_id, from_node, to_node) values (${w.server.id}, ${w.node}, ${w.node}) returning id`
  expect(await changeKey(w.node)).toBe(false)
  await expect(changeKey(w.node, true)).rejects.toMatchObject({ status: 409 })
  await sql`update server_transfers set finished_at = now() where id = ${m.id}`
  expect(await changeKey(w.node, true)).toBe(true)
  await sql`update nodes set tls_cert = null, api_url = 'http://203.0.113.9:8080', token_next_enc = null where id = ${w.node}`
  await expect(changeKey(w.node, true)).rejects.toMatchObject({ code: 'not_encrypted' })
})

test('a node on this machine is called as before', async () => {
  const w = await linked(`http://127.0.0.1:${node.port}`)
  await ask(w.node)
  expect(node.heard).toEqual([expect.objectContaining({ tls: false, path: '/api/system' })])
  const n = (await api('GET', '/admin/nodes', { cookie: await boss() })).data[0]
  expect(n.connection).toMatchObject({ state: 'local', why: null })
  expect(n.insecure).toBe(false)
})

test('files go through the panel over tls as well', async () => {
  const w = await linked()
  await ask(w.node)
  useDaemon(() => ({ call: async () => ({ token: 'imp1.a.b', expires_at: 2_000_000_000 }) as never, raw: async () => '' }))
  const r = await api('GET', '/servers/smp00001/files/download-url?file=/world.zip', { cookie: w.cookie })
  const url = new URL(r.data.url)
  const file = await app.request(`${url.pathname}${url.search}`)
  expect(await file.text()).toBe('level data')
  expect(node.heard.at(-1)).toMatchObject({ tls: true, path: '/download/file' })
})

test('a new node only moves to servers from a daemon that can encrypt', async () => {
  const w = await linked(node.url, [])
  const [far] = await sql`insert into nodes (name, fqdn, memory_mib, disk_mib, api_url, token_enc, tls_cert) values ('far', 'far.example.com', 65536, 1048576, 'https://198.51.100.7:8080', ${await seal(KEY)}, ${one.cert}) returning id::text`
  await sql`insert into allocations (node_id, ip, port) values (${far.id}, '198.51.100.7', 25565)`
  const cookie = await boss()
  const old = await api('POST', '/admin/servers/smp00001/transfer', { cookie, body: { node: far.id } })
  expect([old.status, old.data.error.message]).toEqual([409, expect.stringContaining('too old')])
  await sql`update nodes set facts = ${{ features: ['tls'] }} where id = ${w.node}`
  const sent: { path: string; body: any }[] = []
  useDaemon(() => ({
    call: async (_m, path, body) => {
      sent.push({ path, body })
      return { token: 't' } as never
    },
    raw: async () => '',
  }))
  expect((await api('POST', '/admin/servers/smp00001/transfer', { cookie, body: { node: far.id } })).status).toBe(202)
  expect(sent.find((s) => s.path.endsWith('/transfer'))!.body).toMatchObject({ url: 'https://198.51.100.7:8080', fingerprint: fingerprintOf(one.cert) })
})
