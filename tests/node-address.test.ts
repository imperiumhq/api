import { afterEach, beforeAll, beforeEach, expect, test } from 'bun:test'
import { daemonFor, useDaemon } from '../src/daemon/client'
import { fingerprintOf } from '../src/daemon/place'
import { forgetSecure, secureTiming } from '../src/daemon/secure'
import { seal } from '../src/lib/crypto'
import { sql } from '../src/lib/db'
import { resetLimits } from '../src/lib/ratelimit'
import { api, reset, signIn, user, world } from './helpers'
import { FakeNode, certificate, type Pair } from './node-kit'

const KEY = 'the-key-from-the-pairing-0123456789'
const PASSWORD = 'correct horse'
const usual = { ...secureTiming }
let one: Pair
let two: Pair
let home: FakeNode
let away: FakeNode
let was: ReturnType<typeof useDaemon>

beforeAll(() => {
  one = certificate()
  two = certificate()
})

beforeEach(async () => {
  was = useDaemon(undefined)
  forgetSecure()
  resetLimits()
  Object.assign(secureTiming, { settleMs: 60 * 60_000 })
  home = await new FakeNode(KEY, one).start()
  away = await new FakeNode(KEY, one).start()
})

afterEach(() => {
  useDaemon(was)
  Object.assign(secureTiming, usual)
  home.stop()
  away.stop()
})

async function linked(url: string, cert: string | null = null) {
  const w = await world()
  await sql`update nodes set api_url = ${url}, tls_cert = ${cert}, token_enc = ${await seal(KEY)}, last_seen_at = now() where id = ${w.node}`
  return { ...w, cookie: await signIn((await user({ admin: true, password: PASSWORD })).id) }
}

const saved = async (id: string) => (await sql`select api_url, tls_cert, token_enc from nodes where id = ${id}`)[0]
const move = (w: { node: string; cookie: string }, apiUrl: string | null, more: Record<string, unknown> = { password: PASSWORD }) => api('PATCH', `/admin/nodes/${w.node}`, { cookie: w.cookie, body: { apiUrl, ...more } })
const keysSeen = (n: FakeNode) => n.heard.filter((h) => h.key !== null)

test('a new address needs the password again', async () => {
  const w = await linked(home.url)
  expect((await move(w, away.url, {})).status).toBe(422)
  expect((await move(w, away.url, { password: 'nope nope' })).data.error.code).toBe('wrong_password')
  expect((await saved(w.node)).api_url).toBe(home.url)
  expect(away.heard).toHaveLength(0)
})

test('the same address and everything else save without it', async () => {
  const w = await linked(home.url)
  const r = await move(w, `${home.url}/`, { name: 'Renamed' })
  expect([r.status, r.data.name, r.data.apiUrl]).toEqual([200, 'Renamed', home.url])
})

test('a role or key that edits nodes can not move a connected one', async () => {
  const w = await linked(home.url)
  const [role] = await sql`insert into admin_roles (name, permissions) values ('Nodes', ${['admin.nodes.read', 'admin.nodes.edit']}) returning id`
  const staff = await user({ password: PASSWORD })
  await sql`update users set admin_role_id = ${role.id} where id = ${staff.id}`
  const cookie = await signIn(staff.id)
  expect((await move({ node: w.node, cookie }, away.url)).status).toBe(403)
  expect((await api('POST', '/admin/nodes/enrol-token', { cookie, body: { node: w.node } })).status).toBe(403)
  expect((await api('POST', '/admin/nodes/enrol-token', { cookie, body: {} })).status).toBe(201)
  expect((await api('PATCH', `/admin/nodes/${w.node}`, { cookie, body: { name: 'By staff' } })).status).toBe(200)
  expect((await saved(w.node)).api_url).toBe(home.url)
  expect(away.heard).toHaveLength(0)
})

test('an open node proves itself with its key and is encrypted from then on', async () => {
  const w = await linked(home.url)
  const r = await move(w, away.url)
  expect(r.status).toBe(200)
  const n = await saved(w.node)
  expect(n.api_url).toBe(`https://0.0.0.0:${away.port}`)
  expect(fingerprintOf(n.tls_cert)).toBe(fingerprintOf(one.cert))
  expect(keysSeen(away)).toHaveLength(0)
  await (await daemonFor(w.node)).call('GET', '/api/system')
  expect(away.openKeys()).toHaveLength(0)
})

test('a node on this machine and one behind its own https prove themselves the same way', async () => {
  for (const url of [`http://127.0.0.1:${home.port}`, 'https://node.example.com']) {
    const w = await linked(url)
    expect((await move(w, away.url)).status).toBe(200)
    expect((await saved(w.node)).tls_cert).not.toBeNull()
    expect(keysSeen(away)).toHaveLength(0)
    await reset()
  }
})

test('a stranger, an older daemon and silence get no key and change nothing', async () => {
  const w = await linked(home.url)
  for (const mode of ['forged', 'old', 'no_tls'] as const) {
    away.mode = mode
    expect((await move(w, away.url)).data.error.code).toBe('node_unproven')
  }
  expect((await move(w, 'http://127.0.0.1:1')).data.error.code).toBe('node_unproven')
  expect(keysSeen(away)).toHaveLength(0)
  expect(await saved(w.node)).toMatchObject({ api_url: home.url, tls_cert: null })
})

test('an encrypted node only moves to where its certificate is', async () => {
  const w = await linked(home.url.replace('http:', 'https:'), one.cert)
  await away.swap(two)
  expect((await move(w, away.url)).data.error.code).toBe('node_unproven')
  expect(keysSeen(away)).toHaveLength(0)
  await sql`update nodes set tls_offered = ${two.cert}, tls_offered_at = now() where id = ${w.node}`
  await away.swap(one)
  expect((await move(w, away.url)).status).toBe(200)
  expect((await sql`select tls_offered from nodes where id = ${w.node}`)[0].tls_offered).toBeNull()
  expect(await saved(w.node)).toMatchObject({ api_url: `https://0.0.0.0:${away.port}`, tls_cert: one.cert })
  expect(keysSeen(away)).toHaveLength(0)
})

test('taking the address away and giving it back asks for proof as well', async () => {
  const w = await linked(home.url)
  expect((await move(w, null, {})).status).toBe(422)
  expect((await move(w, null)).status).toBe(200)
  away.mode = 'forged'
  expect((await move(w, away.url)).data.error.code).toBe('node_unproven')
  expect((await saved(w.node)).api_url).toBeNull()
})
