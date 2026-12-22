import { beforeAll, expect, test } from 'bun:test'
import { createHash, createHmac } from 'node:crypto'
import { fingerprintOf } from '../src/daemon/place'
import { hash, open, seal, token } from '../src/lib/crypto'
import { sql } from '../src/lib/db'
import { newNonce, nodeKey, pairedMac } from '../src/lib/node-sign'
import { api, app, signIn, user, world } from './helpers'
import { certificate, type Pair } from './node-kit'

let pair: Pair
beforeAll(() => void (pair = certificate()))

const mac = (key: string, ...parts: string[]) => createHmac('sha256', key).update(parts.join('\n')).digest('hex')
const sha = (v: string) => createHash('sha256').update(v).digest('hex')

async function keyed(id: string, column: 'token_enc' | 'token_next_enc' = 'token_enc') {
  const key = token()
  await sql.unsafe(`update nodes set ${column} = $1 where id = $2`, [await seal(key), id])
  const [n] = await sql`select uuid::text from nodes where id = ${id}`
  return { key, node: n.uuid as string }
}

function signature(w: { key: string; node: string }, path: string, body: string, o: { at?: number; nonce?: string } = {}) {
  const nonce = o.nonce ?? newNonce()
  const at = o.at ?? Date.now()
  return { nonce, header: `Imperium-1 ${w.node}.${at}.${nonce}.${mac(w.key, 'imperium call v1', w.node, String(at), nonce, 'POST', path.replace(/^\/api/, ''), sha(body))}` }
}

const send = async (path: string, body: string, authorization: string) => {
  const res = await app.request(path, { method: 'POST', body, headers: { 'content-type': 'application/json', authorization } })
  const text = await res.text()
  return { status: res.status, text, mac: res.headers.get('x-imperium-mac') }
}

const STATE = '/api/daemon/state'
const EMPTY = '{"full":false,"servers":[]}'

test('a signed call is taken, and its answer is signed', async () => {
  const w = await keyed((await world()).node)
  const s = signature(w, STATE, EMPTY)
  const r = await send(STATE, EMPTY, s.header)
  expect(r.status).toBe(200)
  expect(r.mac).toBe(mac(w.key, 'imperium answer v1', s.nonce, '200', sha(r.text)))
  const missing = signature(w, '/api/daemon/nothing', '{}')
  const no = await send('/api/daemon/nothing', '{}', missing.header)
  expect(no.status).toBe(404)
  expect(no.mac).toBe(mac(w.key, 'imperium answer v1', missing.nonce, '404', sha(no.text)))
  const wrong = signature(w, '/api/daemon/sftp/auth', '{}')
  const denied = await send('/api/daemon/sftp/auth', '{}', wrong.header)
  expect(denied.status).toBe(403)
  expect(denied.mac).toBe(mac(w.key, 'imperium answer v1', wrong.nonce, '403', sha(denied.text)))
})

test('a call that was listened in on can not be sent again or changed', async () => {
  const w = await keyed((await world()).node)
  const s = signature(w, STATE, EMPTY)
  expect((await send(STATE, EMPTY, s.header)).status).toBe(200)
  const again = await send(STATE, EMPTY, s.header)
  expect(again.status).toBe(401)
  expect(again.mac).toBeNull()
  const fresh = () => signature(w, STATE, EMPTY).header
  expect((await send(STATE, '{"full":true,"servers":[]}', fresh())).status).toBe(401)
  expect((await send('/api/daemon/usage', EMPTY, fresh())).status).toBe(401)
  expect((await send(STATE, EMPTY, signature({ ...w, key: 'guessed' }, STATE, EMPTY).header)).status).toBe(401)
  expect((await send(STATE, EMPTY, signature({ ...w, node: crypto.randomUUID() }, STATE, EMPTY).header)).status).toBe(401)
})

test('a node with a wrong clock learns the time, but only when it has the key', async () => {
  const w = await keyed((await world()).node)
  const late = signature(w, STATE, EMPTY, { at: Date.now() - 86_400_000 })
  const r = await send(STATE, EMPTY, late.header)
  expect(r.status).toBe(401)
  const said = JSON.parse(r.text)
  expect(said.error.code).toBe('clock')
  expect(Math.abs(said.now - Date.now())).toBeLessThan(60_000)
  expect(r.mac).toBe(mac(w.key, 'imperium answer v1', late.nonce, '401', sha(r.text)))
  const stranger = await send(STATE, EMPTY, signature({ ...w, key: 'guessed' }, STATE, EMPTY, { at: 1 }).header)
  expect(stranger.mac).toBeNull()
  expect((await send(STATE, EMPTY, signature(w, STATE, EMPTY, { at: said.now }).header)).status).toBe(200)
})

test('a node that has its next key already is known, and the old key ends', async () => {
  const id = (await world()).node
  const old = await keyed(id)
  const next = await keyed(id, 'token_next_enc')
  expect((await send(STATE, EMPTY, signature(old, STATE, EMPTY).header)).status).toBe(200)
  expect((await send(STATE, EMPTY, signature(next, STATE, EMPTY).header)).status).toBe(200)
  const [n] = await sql`select token_enc, token_next_enc, key_changed_at from nodes where id = ${id}`
  expect(await open(new Uint8Array(n.token_enc))).toBe(next.key)
  expect(n.token_next_enc).toBeNull()
  expect(n.key_changed_at).not.toBeNull()
  expect((await send(STATE, EMPTY, signature(old, STATE, EMPTY).header)).status).toBe(401)
})

const PAIR = '/api/daemon/pair'

async function made(cookie: string, node?: string) {
  const r = await app.request('/api/admin/nodes/enrol-token', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(node ? { node } : {}) })
  return ((await r.json()) as { token: string }).token
}

const pairing = (given: string, body: string, key = given) => `Imperium-Pair ${sha(given)}.${mac(key, 'imperium pair v1', sha(body))}`
const wish = (nonce: string, more: Record<string, unknown> = {}) => JSON.stringify({ nonce, apiUrl: 'https://198.51.100.7:8080', certificate: pair.cert, name: 'far-1', version: '1.0.0', memoryMiB: 1024, diskMiB: 2048, cpuThreads: 4, ...more })

test('pairing keeps the certificate, and the key is worked out on both sides', async () => {
  const cookie = await signIn((await user({ admin: true })).id)
  const given = await made(cookie)
  expect(given).toStartWith('imp2_')
  const nonce = newNonce()
  const body = wish(nonce)
  const r = await send(PAIR, body, pairing(given, body))
  expect(r.status).toBe(201)
  expect(r.mac).toBe(pairedMac(given, nonce, r.text))
  const said = JSON.parse(r.text) as { nodeUuid: string; nonce: string }
  const key = nodeKey(given, nonce, said.nonce)
  expect(r.text).not.toContain(key)
  expect(body + pairing(given, body)).not.toContain(given)
  const [n] = await sql`select uuid::text, name, api_url, tls_cert, token_enc, encrypted_at, key_changed_at from nodes`
  expect(n).toMatchObject({ uuid: said.nodeUuid, name: 'far-1', api_url: 'https://198.51.100.7:8080', key_changed_at: null })
  expect(fingerprintOf(n.tls_cert)).toBe(fingerprintOf(pair.cert))
  expect(await open(new Uint8Array(n.token_enc))).toBe(key)
  expect((await send(STATE, EMPTY, signature({ key, node: said.nodeUuid }, STATE, EMPTY).header)).status).toBe(200)
  const [t] = await sql`select token_enc from node_enrol_tokens`
  expect(t.token_enc).toBeNull()
})

test('a pairing can not be replayed, changed or made up', async () => {
  const cookie = await signIn((await user({ admin: true })).id)
  const given = await made(cookie)
  const body = wish(newNonce())
  const evil = wish(newNonce(), { apiUrl: 'https://203.0.113.66:8080', certificate: certificate().cert })
  expect((await send(PAIR, evil, pairing(given, body))).status).toBe(401)
  expect((await send(PAIR, evil, pairing(given, evil, 'guessed'))).status).toBe(401)
  expect((await send(PAIR, body, '')).status).toBe(401)
  expect((await send(PAIR, body, `Bearer ${sha(given)}`)).status).toBe(401)
  expect(await sql`select 1 from nodes`).toHaveLength(0)
  const header = pairing(given, body)
  expect((await send(PAIR, body, header)).status).toBe(201)
  const again = await send(PAIR, body, header)
  expect(again.status).toBe(401)
  expect(again.mac).toBeNull()
  expect(await sql`select 1 from nodes`).toHaveLength(1)
})

test('pairing refuses http addresses, broken certificates and old tokens', async () => {
  const cookie = await signIn((await user({ admin: true })).id)
  for (const more of [{ apiUrl: 'http://198.51.100.7:8080' }, { apiUrl: 'javascript:alert(1)' }, { certificate: 'nonsense' }, { certificate: undefined }, { nonce: 'short' }]) {
    const given = await made(cookie)
    const body = wish(newNonce(), more)
    expect((await send(PAIR, body, pairing(given, body))).status).toBe(422)
  }
  const late = token()
  await sql`insert into node_enrol_tokens (token_hash, token_enc, expires_at) values (${hash(late)}, ${await seal(late)}, now() - interval '1 minute')`
  const body = wish(newNonce())
  expect((await send(PAIR, body, pairing(late, body))).status).toBe(401)
})

test('installing a node again replaces its certificate, and an older installer starts without one', async () => {
  const w = await world()
  const cookie = await signIn((await user({ admin: true })).id)
  const before = await keyed(w.node)
  await sql`update nodes set tls_cert = ${certificate().cert}, key_changed_at = now() where id = ${w.node}`
  const given = await made(cookie, w.node)
  const body = wish(newNonce())
  expect((await send(PAIR, body, pairing(given, body))).status).toBe(201)
  let [n] = await sql`select tls_cert, key_changed_at from nodes where id = ${w.node}`
  expect(fingerprintOf(n.tls_cert)).toBe(fingerprintOf(pair.cert))
  expect(n.key_changed_at).toBeNull()
  expect((await send(STATE, EMPTY, signature(before, STATE, EMPTY).header)).status).toBe(401)
  const next = await made(cookie, w.node)
  const old = await app.request('/api/daemon/enrol', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: next, apiUrl: 'http://198.51.100.7:8080' }) })
  expect(old.status).toBe(201)
  ;[n] = await sql`select tls_cert, api_url from nodes where id = ${w.node}`
  expect(n).toEqual({ tls_cert: null, api_url: 'http://198.51.100.7:8080' })
})

const enrolling = (given: string, base = '') => app.request(`${base}/api/daemon/enrol`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: given, apiUrl: 'http://198.51.100.7:8080' }) })

test('admins hear of it when a connected node is connected again, and only then', async () => {
  const w = await world()
  const cookie = await signIn((await user({ admin: true })).id)
  const told = () => sql`select body from notifications where title like '%was connected again'`
  const pairOnce = async () => {
    const given = await made(cookie, w.node)
    const body = wish(newNonce())
    expect((await send(PAIR, body, pairing(given, body))).status).toBe(201)
  }
  await pairOnce()
  expect(await told()).toHaveLength(0)
  await pairOnce()
  const rows = await told()
  expect(rows).toHaveLength(1)
  expect(rows[0].body).toContain('198.51.100.7')
  expect((await enrolling(await made(cookie, w.node))).status).toBe(201)
  expect(await told()).toHaveLength(2)
})

test('a command for the encrypted way is not used readable over http', async () => {
  const cookie = await signIn((await user({ admin: true })).id)
  const given = await made(cookie)
  const r = await enrolling(given, 'http://203.0.113.9')
  expect(r.status).toBe(422)
  expect(await r.text()).toContain('only has http')
  expect(await sql`select 1 from nodes`).toHaveLength(0)
  const body = wish(newNonce())
  expect((await send(PAIR, body, pairing(given, body))).status).toBe(401)
  expect((await enrolling(await made(cookie), 'https://panel.example.com')).status).toBe(201)
  expect((await enrolling(await made(cookie), 'http://127.0.0.1:3080')).status).toBe(201)
  const old = token()
  await sql`insert into node_enrol_tokens (token_hash, expires_at) values (${hash(old)}, now() + interval '1 hour')`
  expect((await enrolling(old, 'http://203.0.113.9')).status).toBe(201)
})

test('an encrypted node does not send its key readable once the key is new', async () => {
  const id = (await world()).node
  const w = await keyed(id)
  const bearer = async (base: string) => (await app.request(`${base}${STATE}`, { method: 'POST', body: EMPTY, headers: { authorization: `Bearer ${w.node}.${w.key}` } })).status
  expect(await bearer('http://203.0.113.9')).toBe(200)
  await sql`update nodes set tls_cert = ${pair.cert} where id = ${id}`
  expect(await bearer('http://203.0.113.9')).toBe(200)
  await sql`update nodes set key_changed_at = now() where id = ${id}`
  expect(await bearer('http://203.0.113.9')).toBe(401)
  expect(await bearer('https://panel.example.com')).toBe(200)
  expect(await bearer('http://127.0.0.1:3080')).toBe(200)
})

test('a caller nobody knows is turned away before the body is read', async () => {
  const w = await keyed((await world()).node)
  let read = 0
  const flood = () =>
    new ReadableStream<Uint8Array>(
      {
        pull(ctl) {
          read++
          ctl.enqueue(new Uint8Array(65_536))
        },
      },
      { highWaterMark: 0 },
    )
  const post = async (path: string, authorization: string) => (await app.request(path, { method: 'POST', body: flood(), headers: { authorization } })).status
  const unknown = signature({ ...w, node: crypto.randomUUID() }, STATE, '')
  for (const header of ['', 'Bearer x', `Bearer ${w.node}.wrong`, unknown.header]) expect(await post(STATE, header)).toBe(401)
  for (const header of ['', 'Bearer x', pairing('imp2_guessed', '')]) expect(await post(PAIR, header)).toBe(401)
  expect(read).toBe(0)
  expect(await post(STATE, signature({ ...w, key: 'guessed' }, STATE, '').header)).toBe(413)
  expect(read).toBeLessThan(40)
  expect((await api('POST', '/daemon/enrol', { body: { token: 'x'.repeat(70_000) } })).status).toBe(413)
})
