import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { hash, seal } from '../src/lib/crypto'
import { sql } from '../src/lib/db'
import { outbox } from '../src/lib/mail'
import { challengeOf } from '../src/lib/oauth'
import { resetLimits } from '../src/lib/ratelimit'
import { codeAt, newSecret, stepAt, totp, unbase32, verifyTotp } from '../src/lib/totp'
import { api, signIn, user } from './helpers'

const realFetch = globalThis.fetch

beforeEach(() => {
  resetLimits()
  outbox.length = 0
})

afterEach(() => {
  globalThis.fetch = realFetch
})

const cookiesOf = (headers: Headers) => headers.getSetCookie()
const cookieValue = (headers: Headers, name: string) => {
  const line = cookiesOf(headers).find((l) => l.startsWith(`${name}=`))
  return line ? line.split(';')[0]! : undefined
}

async function login(loginName: string, password: string, headers: Record<string, string> = {}) {
  return api('POST', '/auth/login', { body: { login: loginName, password }, headers })
}

async function setRegistration(mode: string) {
  await sql`insert into panel_settings (key, value) values ('registration', ${mode}) on conflict (key) do update set value = excluded.value`
}

async function enableTotp(userId: string) {
  const secret = newSecret()
  await sql`update users set totp_secret = ${await seal(secret)}, totp_enabled_at = now() where id = ${userId}`
  return secret
}

describe('totp', () => {
  test('matches the RFC 6238 SHA1 test vectors', async () => {
    const key = new Uint8Array(new TextEncoder().encode('12345678901234567890')) as Uint8Array<ArrayBuffer>
    expect(await codeAt(key, Math.floor(59 / 30))).toBe('287082')
    expect(await codeAt(key, Math.floor(1111111109 / 30))).toBe('081804')
    expect(await codeAt(key, Math.floor(1234567890 / 30))).toBe('005924')
    expect(await codeAt(key, Math.floor(2000000000 / 30))).toBe('279037')
  })

  test('accepts one step either side and nothing further', async () => {
    const secret = newSecret()
    const now = Date.now()
    expect(await verifyTotp(secret, await totp(secret, now), { now })).toBe(stepAt(now))
    expect(await verifyTotp(secret, await totp(secret, now - 30_000), { now })).toBe(stepAt(now) - 1)
    expect(await verifyTotp(secret, await totp(secret, now + 30_000), { now })).toBe(stepAt(now) + 1)
    expect(await verifyTotp(secret, await totp(secret, now - 90_000), { now })).toBeNull()
    expect(await verifyTotp(secret, 'abcdef', { now })).toBeNull()
  })

  test('refuses steps already used', async () => {
    const secret = newSecret()
    const now = Date.now()
    expect(await verifyTotp(secret, await totp(secret, now), { now, after: stepAt(now) })).toBeNull()
  })

  test('base32 secrets decode to 20 bytes', () => {
    expect(unbase32(newSecret()).length).toBe(20)
  })
})

describe('login', () => {
  test('signs in by username or email and sets a session cookie', async () => {
    const u = await user({ username: 'alex', password: 'correct horse' })
    for (const name of ['alex', 'ALEX', 'alex@example.com', 'Alex@Example.com']) {
      const r = await login(name, 'correct horse', { 'user-agent': 'TestBrowser/1.0', 'x-forwarded-for': '203.0.113.9' })
      expect(r.status).toBe(200)
      expect(r.data.twoFactor).toBe(false)
      expect(r.data.user.username).toBe('alex')
      const line = cookiesOf(r.headers).find((l) => l.startsWith('imperium_session='))!
      expect(line).toContain('HttpOnly')
      expect(line).toContain('SameSite=Lax')
      expect(line).toContain('Path=/')
      expect(line).not.toContain('Secure')
      const me = await api('GET', '/me', { cookie: line.split(';')[0] })
      expect(me.status).toBe(200)
      expect(me.data.id).toBe(u.id)
    }
    const [s] = await sql`select host(ip) as ip, user_agent, expires_at from sessions where user_id = ${u.id} limit 1`
    expect(s.ip).toBe('203.0.113.9')
    expect(s.user_agent).toBe('TestBrowser/1.0')
    const days = (new Date(s.expires_at).getTime() - Date.now()) / 86400000
    expect(days).toBeGreaterThan(29)
    expect(days).toBeLessThan(31)
  })

  test('stores only a hash of the session token', async () => {
    await user({ username: 'alex', password: 'correct horse' })
    const r = await login('alex', 'correct horse')
    const raw = cookieValue(r.headers, 'imperium_session')!.split('=')[1]!
    const [row] = await sql`select id from sessions`
    expect(row.id).toBe(hash(raw))
    expect(row.id).not.toBe(raw)
  })

  test('gives the same answer for an unknown user and a wrong password', async () => {
    await user({ username: 'alex', password: 'correct horse' })
    const wrong = await login('alex', 'battery staple')
    const unknown = await login('nobody', 'battery staple')
    expect(wrong.status).toBe(401)
    expect(unknown.status).toBe(401)
    expect(wrong.data).toEqual(unknown.data)
    expect(cookieValue(wrong.headers, 'imperium_session')).toBeUndefined()
  })

  test('users without a password cannot sign in with one', async () => {
    await user({ username: 'nopass' })
    const r = await login('nopass', 'anything at all')
    expect(r.status).toBe(401)
  })

  test('needs both fields', async () => {
    expect((await api('POST', '/auth/login', { body: { password: 'x' } })).data.error.field).toBe('login')
    expect((await api('POST', '/auth/login', { body: { login: 'alex' } })).data.error.field).toBe('password')
  })

  test('suspended users cannot sign in', async () => {
    const u = await user({ username: 'banned', password: 'correct horse' })
    await sql`update users set suspended_at = now() where id = ${u.id}`
    const r = await login('banned', 'correct horse')
    expect(r.status).toBe(403)
    expect(r.data.error.code).toBe('suspended')
    expect((await sql`select count(*)::int as n from sessions`)[0].n).toBe(0)
  })

  test('logs failed and successful sign-ins to the account activity', async () => {
    const u = await user({ username: 'alex', password: 'correct horse' })
    await login('alex', 'nope nope')
    await login('alex', 'correct horse')
    const rows = await sql`select event, server_id from activity where actor_id = ${u.id} order by id`
    expect(rows.map((r: any) => r.event)).toEqual(['auth.login_failed', 'auth.login'])
    expect(rows.every((r: any) => r.server_id === null)).toBe(true)
  })

  test('rate limits per account', async () => {
    await user({ username: 'alex', password: 'correct horse' })
    for (let i = 0; i < 10; i++) expect((await login('alex', 'wrong', { 'x-forwarded-for': `198.51.100.${i}` })).status).toBe(401)
    const r = await login('alex', 'correct horse', { 'x-forwarded-for': '198.51.100.200' })
    expect(r.status).toBe(429)
    expect(r.data.error.code).toBe('rate_limited')
  })

  test('rate limits per IP', async () => {
    for (let i = 0; i < 30; i++) expect((await login(`someone${i}`, 'wrong', { 'x-forwarded-for': '198.51.100.7' })).status).toBe(401)
    expect((await login('someone-else', 'wrong', { 'x-forwarded-for': '198.51.100.7' })).status).toBe(429)
    expect((await login('someone-else', 'wrong', { 'x-forwarded-for': '198.51.100.8' })).status).toBe(401)
  })
})

describe('two-factor sign-in', () => {
  test('holds the session until a code is given', async () => {
    const u = await user({ username: 'alex', password: 'correct horse' })
    const secret = await enableTotp(u.id)
    const r = await login('alex', 'correct horse')
    expect(r.data).toEqual({ twoFactor: true })
    const cookie = cookieValue(r.headers, 'imperium_session')!
    expect((await api('GET', '/me', { cookie })).status).toBe(401)
    const [s] = await sql`select two_factor_ok, expires_at from sessions`
    expect(s.two_factor_ok).toBe(false)
    expect(new Date(s.expires_at).getTime() - Date.now()).toBeLessThan(11 * 60_000)

    const bad = await api('POST', '/auth/two-factor', { cookie, body: { code: '000000' === (await totp(secret)) ? '111111' : '000000' } })
    expect(bad.status).toBe(422)

    const ok = await api('POST', '/auth/two-factor', { cookie, body: { code: await totp(secret) } })
    expect(ok.status).toBe(200)
    expect(ok.data.user.twoFactor).toBe(true)
    expect((await api('GET', '/me', { cookie })).status).toBe(200)
    const [after] = await sql`select two_factor_ok, expires_at from sessions`
    expect(after.two_factor_ok).toBe(true)
    expect(new Date(after.expires_at).getTime() - Date.now()).toBeGreaterThan(29 * 86400000)
  })

  test('a code cannot be used twice', async () => {
    const u = await user({ username: 'alex', password: 'correct horse' })
    const secret = await enableTotp(u.id)
    const code = await totp(secret)
    const first = cookieValue((await login('alex', 'correct horse')).headers, 'imperium_session')!
    expect((await api('POST', '/auth/two-factor', { cookie: first, body: { code } })).status).toBe(200)
    const second = cookieValue((await login('alex', 'correct horse')).headers, 'imperium_session')!
    expect((await api('POST', '/auth/two-factor', { cookie: second, body: { code } })).status).toBe(422)
  })

  test('takes a recovery code once', async () => {
    const u = await user({ username: 'alex', password: 'correct horse' })
    await enableTotp(u.id)
    await sql`insert into recovery_codes (user_id, code_hash) values (${u.id}, ${hash('abcdefghij')})`
    const first = cookieValue((await login('alex', 'correct horse')).headers, 'imperium_session')!
    const ok = await api('POST', '/auth/two-factor', { cookie: first, body: { code: 'ABCDE-FGHIJ' } })
    expect(ok.status).toBe(200)
    const [rc] = await sql`select used_at from recovery_codes`
    expect(rc.used_at).not.toBeNull()
    const second = cookieValue((await login('alex', 'correct horse')).headers, 'imperium_session')!
    expect((await api('POST', '/auth/two-factor', { cookie: second, body: { code: 'abcde-fghij' } })).status).toBe(422)
  })

  test('needs a pending sign-in', async () => {
    expect((await api('POST', '/auth/two-factor', { body: { code: '123456' } })).status).toBe(401)
    const u = await user({ username: 'alex', password: 'correct horse' })
    const cookie = await signIn(u.id)
    expect((await api('POST', '/auth/two-factor', { cookie, body: { code: '123456' } })).status).toBe(401)
  })

  test('is rate limited per account', async () => {
    const u = await user({ username: 'alex', password: 'correct horse' })
    await enableTotp(u.id)
    const cookie = cookieValue((await login('alex', 'correct horse')).headers, 'imperium_session')!
    for (let i = 0; i < 10; i++) expect((await api('POST', '/auth/two-factor', { cookie, body: { code: 'zzzzz-zzzzz' }, headers: { 'x-forwarded-for': `192.0.2.${i}` } })).status).toBe(422)
    expect((await api('POST', '/auth/two-factor', { cookie, body: { code: 'zzzzz-zzzzz' }, headers: { 'x-forwarded-for': '192.0.2.99' } })).status).toBe(429)
  })
})

describe('logout', () => {
  test('ends the session', async () => {
    const u = await user()
    const cookie = await signIn(u.id)
    const r = await api('POST', '/auth/logout', { cookie })
    expect(r.status).toBe(204)
    expect(cookiesOf(r.headers).some((l) => l.startsWith('imperium_session=;') || l.includes('Max-Age=0'))).toBe(true)
    expect((await api('GET', '/me', { cookie })).status).toBe(401)
    expect((await sql`select count(*)::int as n from sessions`)[0].n).toBe(0)
  })

  test('needs a signed-in user', async () => {
    expect((await api('POST', '/auth/logout')).status).toBe(401)
  })
})

describe('register', () => {
  const form = { username: 'newbie', email: 'Newbie@Example.com', password: 'a long password' }

  test('is off by default', async () => {
    await user({ username: 'someone' })
    const r = await api('POST', '/auth/register', { body: form })
    expect(r.status).toBe(403)
  })

  test('creates an account, signs in and sends a verify email when open', async () => {
    await setRegistration('open')
    const r = await api('POST', '/auth/register', { body: form })
    expect(r.status).toBe(201)
    expect(r.data.user.username).toBe('newbie')
    expect(r.data.user.email).toBe('newbie@example.com')
    expect(r.data.user.emailVerified).toBe(false)
    const cookie = cookieValue(r.headers, 'imperium_session')!
    expect((await api('GET', '/me', { cookie })).data.username).toBe('newbie')
    expect(outbox.length).toBe(1)
    expect(outbox[0]!.to).toBe('newbie@example.com')
    const t = outbox[0]!.text.match(/token=([A-Za-z0-9_-]+)/)![1]!
    const v = await api('POST', '/auth/verify-email', { body: { token: t } })
    expect(v.status).toBe(200)
    expect(v.data.emailVerified).toBe(true)
    expect((await api('POST', '/auth/verify-email', { body: { token: t } })).status).toBe(422)
    const [row] = await sql`select password_hash from users where username = 'newbie'`
    expect(row.password_hash).not.toContain('a long password')
    expect(await Bun.password.verify('a long password', row.password_hash)).toBe(true)
  })

  test('rejects taken names and bad input', async () => {
    await setRegistration('open')
    await user({ username: 'newbie' })
    expect((await api('POST', '/auth/register', { body: form })).status).toBe(409)
    expect((await api('POST', '/auth/register', { body: { ...form, username: 'other', email: 'newbie@example.com' } })).status).toBe(409)
    expect((await api('POST', '/auth/register', { body: { ...form, username: 'bad name!' } })).data.error.field).toBe('username')
    expect((await api('POST', '/auth/register', { body: { ...form, username: 'fresh', email: 'not-an-email' } })).data.error.field).toBe('email')
    expect((await api('POST', '/auth/register', { body: { ...form, username: 'fresh2', email: 'f2@example.com', password: 'short' } })).data.error.field).toBe('password')
  })

  test('needs a matching invite in invite mode', async () => {
    await setRegistration('invite')
    const owner = await user({ username: 'owner' })
    expect((await api('POST', '/auth/register', { body: form })).status).toBe(422)
    const [loc] = await sql`insert into locations (short, name) values ('fsn', 'Falkenstein') returning id`
    const [node] = await sql`insert into nodes (location_id, name, fqdn, memory_mib, disk_mib) values (${loc.id}, 'n1', 'n1.example.com', 1024, 1024) returning id`
    const [tpl] = await sql`insert into templates (game, software, name, startup, images) values ('minecraft', 'paper', 'Paper', 'java', ${[{ label: 'a', image: 'b' }]}) returning id`
    const [alloc] = await sql`insert into allocations (node_id, ip, port) values (${node.id}, '10.0.0.1', 25565) returning id`
    const [srv] = await sql`insert into servers (owner_id, node_id, template_id, allocation_id, name, game, software, version, memory_mib, disk_mib, startup, image, short_id) values (${owner.id}, ${node.id}, ${tpl.id}, ${alloc.id}, 'S', 'minecraft', 'paper', '1', 1, 1, 'java', 'img', 'abc12345') returning id`
    await sql`insert into server_invites (token_hash, server_id, email, expires_at) values (${hash('invite-token')}, ${srv.id}, 'newbie@example.com', now() + interval '1 day')`
    expect((await api('POST', '/auth/register', { body: { ...form, invite: 'wrong' } })).status).toBe(422)
    expect((await api('POST', '/auth/register', { body: { ...form, email: 'someone@example.com', invite: 'invite-token' } })).status).toBe(422)
    expect((await api('POST', '/auth/register', { body: { ...form, invite: 'invite-token' } })).status).toBe(201)
  })

  test('is rate limited per IP', async () => {
    await setRegistration('open')
    for (let i = 0; i < 5; i++) expect((await api('POST', '/auth/register', { body: { ...form, username: `u${i}x`, email: `u${i}@example.com` }, headers: { 'x-forwarded-for': '192.0.2.50' } })).status).toBe(201)
    expect((await api('POST', '/auth/register', { body: { ...form, username: 'u9x', email: 'u9@example.com' }, headers: { 'x-forwarded-for': '192.0.2.50' } })).status).toBe(429)
  })
})

describe('forgot and reset', () => {
  test('answers the same whatever the email', async () => {
    await user({ username: 'alex', password: 'old password' })
    const known = await api('POST', '/auth/forgot', { body: { email: 'alex@example.com' } })
    const unknown = await api('POST', '/auth/forgot', { body: { email: 'ghost@example.com' } })
    expect(known.status).toBe(unknown.status)
    expect(known.data).toEqual(unknown.data)
    expect(outbox.length).toBe(1)
    expect(outbox[0]!.to).toBe('alex@example.com')
  })

  test('resets the password with the emailed token and signs out everywhere', async () => {
    const u = await user({ username: 'alex', password: 'old password' })
    const cookie = await signIn(u.id)
    await api('POST', '/auth/forgot', { body: { email: 'ALEX@example.com' } })
    const t = outbox[0]!.text.match(/token=([A-Za-z0-9_-]+)/)![1]!
    const [stored] = await sql`select token_hash from email_tokens where purpose = 'reset'`
    expect(stored.token_hash).toBe(hash(t))
    expect((await api('POST', '/auth/reset', { body: { token: t, password: 'short' } })).status).toBe(422)
    expect((await api('POST', '/auth/reset', { body: { token: t, password: 'brand new password' } })).status).toBe(204)
    expect((await api('GET', '/me', { cookie })).status).toBe(401)
    expect((await login('alex', 'old password')).status).toBe(401)
    expect((await login('alex', 'brand new password')).status).toBe(200)
    expect((await api('POST', '/auth/reset', { body: { token: t, password: 'another password' } })).status).toBe(422)
  })

  test('expired tokens do not work', async () => {
    const u = await user({ username: 'alex', password: 'old password' })
    await sql`insert into email_tokens (token_hash, user_id, purpose, expires_at) values (${hash('stale')}, ${u.id}, 'reset', now() - interval '1 minute')`
    expect((await api('POST', '/auth/reset', { body: { token: 'stale', password: 'brand new password' } })).status).toBe(422)
  })

  test('is rate limited per email', async () => {
    await user({ username: 'alex' })
    for (let i = 0; i < 3; i++) expect((await api('POST', '/auth/forgot', { body: { email: 'alex@example.com' }, headers: { 'x-forwarded-for': `192.0.2.${i}` } })).status).toBe(202)
    expect((await api('POST', '/auth/forgot', { body: { email: 'alex@example.com' }, headers: { 'x-forwarded-for': '192.0.2.9' } })).status).toBe(429)
  })
})

function cbor(v: unknown): Uint8Array {
  const head = (major: number, n: number) => {
    if (n < 24) return [(major << 5) | n]
    if (n < 256) return [(major << 5) | 24, n]
    if (n < 65536) return [(major << 5) | 25, n >> 8, n & 255]
    return [(major << 5) | 26, (n >>> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255]
  }
  const parts: number[] = []
  const walk = (x: unknown) => {
    if (typeof x === 'number') parts.push(...(x >= 0 ? head(0, x) : head(1, -1 - x)))
    else if (typeof x === 'string') {
      const b = new TextEncoder().encode(x)
      parts.push(...head(3, b.length), ...b)
    } else if (x instanceof Uint8Array) parts.push(...head(2, x.length), ...x)
    else if (x instanceof Map) {
      parts.push(...head(5, x.size))
      for (const [k, val] of x) {
        walk(k)
        walk(val)
      }
    } else if (x && typeof x === 'object') walk(new Map(Object.entries(x)))
  }
  walk(v)
  return new Uint8Array(parts)
}

const b64u = (b: Uint8Array) => Buffer.from(b).toString('base64url')
const sha256 = async (b: Uint8Array) => new Uint8Array(await crypto.subtle.digest('SHA-256', b as Uint8Array<ArrayBuffer>))
const concat = (...xs: Uint8Array[]) => {
  const out = new Uint8Array(xs.reduce((n, x) => n + x.length, 0))
  let at = 0
  for (const x of xs) {
    out.set(x, at)
    at += x.length
  }
  return out
}

function der(raw: Uint8Array) {
  const int = (b: Uint8Array) => {
    let i = 0
    while (i < b.length - 1 && b[i] === 0) i++
    let v = b.slice(i)
    if (v[0]! & 0x80) v = concat(new Uint8Array([0]), v)
    return concat(new Uint8Array([2, v.length]), v)
  }
  const body = concat(int(raw.slice(0, 32)), int(raw.slice(32)))
  return concat(new Uint8Array([0x30, body.length]), body)
}

async function authenticator() {
  const keys = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair
  const jwk = await crypto.subtle.exportKey('jwk', keys.publicKey)
  const credId = crypto.getRandomValues(new Uint8Array(16))
  const rpIdHash = await sha256(new TextEncoder().encode('localhost'))
  let counter = 0
  const counterBytes = () => new Uint8Array([(counter >>> 24) & 255, (counter >> 16) & 255, (counter >> 8) & 255, counter & 255])
  const clientData = (type: string, challenge: string, origin = 'http://localhost:5191') => new TextEncoder().encode(JSON.stringify({ type, challenge, origin, crossOrigin: false }))
  return {
    id: b64u(credId),
    register(options: { challenge: string }, origin?: string) {
      const cose = cbor(new Map<number, unknown>([[1, 2], [3, -7], [-1, 1], [-2, new Uint8Array(Buffer.from(jwk.x!, 'base64url'))], [-3, new Uint8Array(Buffer.from(jwk.y!, 'base64url'))]]))
      const authData = concat(rpIdHash, new Uint8Array([0x45]), counterBytes(), new Uint8Array(16), new Uint8Array([0, credId.length]), credId, cose)
      const attestationObject = cbor({ fmt: 'none', attStmt: new Map(), authData })
      return { id: b64u(credId), rawId: b64u(credId), type: 'public-key', response: { clientDataJSON: b64u(clientData('webauthn.create', options.challenge, origin)), attestationObject: b64u(attestationObject), transports: ['internal'] }, clientExtensionResults: {} }
    },
    async login(options: { challenge: string }) {
      counter++
      const authData = concat(rpIdHash, new Uint8Array([0x05]), counterBytes())
      const cd = clientData('webauthn.get', options.challenge)
      const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, concat(authData, await sha256(cd)) as Uint8Array<ArrayBuffer>))
      return { id: b64u(credId), rawId: b64u(credId), type: 'public-key', response: { clientDataJSON: b64u(cd), authenticatorData: b64u(authData), signature: b64u(der(sig)) }, clientExtensionResults: {} }
    },
  }
}

describe('passkeys', () => {
  test('register from the account, then sign in with it', async () => {
    const u = await user({ username: 'alex', password: 'correct horse' })
    await enableTotp(u.id)
    const cookie = await signIn(u.id)
    const device = await authenticator()

    const options = await api('POST', '/me/passkeys', { cookie, body: {} })
    expect(options.status).toBe(200)
    expect(options.data.rp.id).toBe('localhost')
    expect(options.data.user.name).toBe('alex')
    const added = await api('POST', '/me/passkeys', { cookie, body: { name: 'Laptop', response: device.register(options.data) } })
    expect(added.status).toBe(201)
    expect(added.data.name).toBe('Laptop')

    const replay = await api('POST', '/me/passkeys', { cookie, body: { name: 'Again', response: device.register(options.data) } })
    expect(replay.status).toBe(422)

    const again = await api('POST', '/me/passkeys', { cookie, body: {} })
    expect(again.data.excludeCredentials.map((c: { id: string }) => c.id)).toEqual([device.id])

    const start = await api('POST', '/auth/passkey/options', { body: {} })
    expect(start.status).toBe(200)
    const pk = cookieValue(start.headers, 'imperium_passkey')!
    const signed = await api('POST', '/auth/passkey', { cookie: pk, body: { response: await device.login(start.data) } })
    expect(signed.status).toBe(200)
    expect(signed.data.user.username).toBe('alex')
    const session = cookieValue(signed.headers, 'imperium_session')!
    expect((await api('GET', '/me', { cookie: session })).status).toBe(200)
    const [p] = await sql`select sign_count, used_at from passkeys`
    expect(Number(p.sign_count)).toBe(1)
    expect(p.used_at).not.toBeNull()

    const reuse = await api('POST', '/auth/passkey', { cookie: pk, body: { response: await device.login(start.data) } })
    expect(reuse.status).toBe(422)
  })

  test('rejects a registration from the wrong origin', async () => {
    const u = await user({ username: 'alex' })
    const cookie = await signIn(u.id)
    const device = await authenticator()
    const options = await api('POST', '/me/passkeys', { cookie, body: {} })
    const r = await api('POST', '/me/passkeys', { cookie, body: { name: 'Evil', response: device.register(options.data, 'https://evil.example') } })
    expect(r.status).toBe(422)
    expect((await sql`select count(*)::int as n from passkeys`)[0].n).toBe(0)
  })

  test('registration challenges belong to one session', async () => {
    const u = await user({ username: 'alex' })
    const a = await signIn(u.id)
    const b = await signIn(u.id)
    const device = await authenticator()
    const options = await api('POST', '/me/passkeys', { cookie: a, body: {} })
    expect((await api('POST', '/me/passkeys', { cookie: b, body: { name: 'X', response: device.register(options.data) } })).status).toBe(422)
  })

  test('an unknown passkey cannot sign in', async () => {
    const device = await authenticator()
    const start = await api('POST', '/auth/passkey/options', { body: {} })
    const pk = cookieValue(start.headers, 'imperium_passkey')!
    expect((await api('POST', '/auth/passkey', { cookie: pk, body: { response: await device.login(start.data) } })).status).toBe(422)
  })

  test('suspended users cannot sign in with a passkey', async () => {
    const u = await user({ username: 'alex' })
    const cookie = await signIn(u.id)
    const device = await authenticator()
    const options = await api('POST', '/me/passkeys', { cookie, body: {} })
    await api('POST', '/me/passkeys', { cookie, body: { name: 'Laptop', response: device.register(options.data) } })
    await sql`update users set suspended_at = now() where id = ${u.id}`
    const start = await api('POST', '/auth/passkey/options', { body: {} })
    const pk = cookieValue(start.headers, 'imperium_passkey')!
    expect((await api('POST', '/auth/passkey', { cookie: pk, body: { response: await device.login(start.data) } })).status).toBe(403)
  })

  test('needs the challenge cookie', async () => {
    expect((await api('POST', '/auth/passkey', { body: { response: {} } })).status).toBe(422)
  })
})

describe('oauth', () => {
  async function configure(provider = 'discord') {
    await sql`insert into panel_settings (key, value) values ('oauth', ${{ [provider]: { clientId: 'client-123', secret_enc: Buffer.from(await seal('very-secret')).toString('base64') } }})`
  }

  type Seen = { url: string; body: string }
  function fake(profile: Record<string, unknown>, opts: { tokenStatus?: number } = {}) {
    const seen: Seen[] = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input)
      seen.push({ url, body: init?.body ? String(init.body) : '' })
      if (url.includes('/token')) return new Response(JSON.stringify({ access_token: 'at-1' }), { status: opts.tokenStatus ?? 200, headers: { 'content-type': 'application/json' } })
      if (url.includes('/users/@me')) return Response.json(profile)
      return new Response('nope', { status: 404 })
    }) as typeof fetch
    return seen
  }

  async function begin(cookie?: string) {
    const r = await api('GET', '/auth/oauth/discord', { cookie })
    const state = new URL(r.headers.get('location')!).searchParams.get('state')!
    return { r, state, cookie: cookieValue(r.headers, 'imperium_oauth')! }
  }

  test('starts with a state cookie and redirects to the provider', async () => {
    await configure()
    const { r, state, cookie } = await begin()
    expect(r.status).toBe(302)
    const loc = new URL(r.headers.get('location')!)
    expect(loc.origin + loc.pathname).toBe('https://discord.com/oauth2/authorize')
    expect(loc.searchParams.get('client_id')).toBe('client-123')
    expect(loc.searchParams.get('redirect_uri')).toBe('http://localhost:5191/api/auth/oauth/discord/callback')
    expect(state.length).toBeGreaterThan(20)
    expect(cookie).not.toContain(state)
    expect(loc.searchParams.get('code_challenge_method')).toBe('S256')
    expect(loc.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(r.headers.get('location')).not.toContain('very-secret')
  })

  test('says so when a provider is not set up', async () => {
    const r = await api('GET', '/auth/oauth/github')
    expect(r.status).toBe(302)
    expect(r.headers.get('location')).toContain('error=oauth_unavailable')
    expect((await api('GET', '/auth/oauth/myspace')).status).toBe(404)
  })

  test('refuses a callback whose state does not match', async () => {
    await configure()
    const seen = fake({ id: '42', username: 'alexd' })
    const { cookie } = await begin()
    const r = await api('GET', '/auth/oauth/discord/callback?code=abc&state=forged', { cookie })
    expect(r.status).toBe(302)
    expect(r.headers.get('location')).toContain('error=oauth_state')
    const none = await api('GET', '/auth/oauth/discord/callback?code=abc&state=forged')
    expect(none.headers.get('location')).toContain('error=oauth_state')
    expect(seen.length).toBe(0)
  })

  test('links the provider to the signed-in user', async () => {
    await configure()
    const u = await user({ username: 'alex', password: 'correct horse' })
    const session = await signIn(u.id)
    const seen = fake({ id: '4242', username: 'alexd', email: 'a@d.com', verified: true })
    const { state, cookie, r: started } = await begin(session)
    const challenge = new URL(started.headers.get('location')!).searchParams.get('code_challenge')!
    const r = await api('GET', `/auth/oauth/discord/callback?code=the-code&state=${state}`, { cookie: `${session}; ${cookie}` })
    expect(r.status).toBe(302)
    expect(r.headers.get('location')).toBe('http://localhost:5191/#/account/connections?linked=discord')
    const [link] = await sql`select user_id::text, subject, handle from oauth_links`
    expect(link).toEqual({ user_id: u.id, subject: '4242', handle: 'alexd' })
    const tokenCall = seen.find((s) => s.url.includes('/token'))!
    const form = new URLSearchParams(tokenCall.body)
    expect(form.get('code')).toBe('the-code')
    expect(form.get('client_secret')).toBe('very-secret')
    expect(form.get('grant_type')).toBe('authorization_code')
    expect(challengeOf(form.get('code_verifier')!)).toBe(challenge)
    const list = await api('GET', '/me/connections', { cookie: session })
    expect(list.data).toEqual([expect.objectContaining({ provider: 'discord', handle: 'alexd' })])
  })

  test('signs in a user who linked before', async () => {
    await configure()
    const u = await user({ username: 'alex' })
    await sql`insert into oauth_links (user_id, provider, subject, handle) values (${u.id}, 'discord', '4242', 'old')`
    fake({ id: '4242', username: 'alexd' })
    const { state, cookie } = await begin()
    const r = await api('GET', `/auth/oauth/discord/callback?code=c&state=${state}`, { cookie })
    expect(r.headers.get('location')).toBe('http://localhost:5191/#/')
    const session = cookieValue(r.headers, 'imperium_session')!
    expect((await api('GET', '/me', { cookie: session })).data.id).toBe(u.id)
    expect((await sql`select handle from oauth_links`)[0].handle).toBe('alexd')
  })

  test('still asks for two-factor after a provider sign-in', async () => {
    await configure()
    const u = await user({ username: 'alex' })
    await enableTotp(u.id)
    await sql`insert into oauth_links (user_id, provider, subject) values (${u.id}, 'discord', '4242')`
    fake({ id: '4242', username: 'alexd' })
    const { state, cookie } = await begin()
    const r = await api('GET', `/auth/oauth/discord/callback?code=c&state=${state}`, { cookie })
    expect(r.headers.get('location')).toBe('http://localhost:5191/#/2fa')
    expect((await api('GET', '/me', { cookie: cookieValue(r.headers, 'imperium_session')! })).status).toBe(401)
  })

  test('will not link an account that belongs to someone else', async () => {
    await configure()
    const other = await user({ username: 'other' })
    await sql`insert into oauth_links (user_id, provider, subject) values (${other.id}, 'discord', '4242')`
    const u = await user({ username: 'alex' })
    const session = await signIn(u.id)
    fake({ id: '4242', username: 'alexd' })
    const { state, cookie } = await begin(session)
    const r = await api('GET', `/auth/oauth/discord/callback?code=c&state=${state}`, { cookie: `${session}; ${cookie}` })
    expect(r.headers.get('location')).toContain('error=oauth_taken')
    expect((await sql`select user_id::text from oauth_links`).map((r: any) => r.user_id)).toEqual([other.id])
  })

  test('a link started by one person can not end on another', async () => {
    await configure()
    const alex = await signIn((await user({ username: 'alex' })).id)
    const bea = await signIn((await user({ username: 'bea' })).id)
    const seen = fake({ id: '4242', username: 'alexd' })
    const { state, cookie } = await begin(alex)
    for (const who of [`${bea}; ${cookie}`, cookie]) expect((await api('GET', `/auth/oauth/discord/callback?code=c&state=${state}`, { cookie: who })).headers.get('location')).toContain('error=oauth_state')
    expect(seen).toHaveLength(0)
    const forced = await api('GET', '/auth/oauth/discord', { cookie: alex, headers: { 'sec-fetch-site': 'cross-site' } })
    expect(forced.headers.get('location')).toContain('error=oauth_state')
  })

  test('an address that has an account is never joined to it by itself', async () => {
    await configure()
    await setRegistration('open')
    await user({ username: 'stranger', password: 'correct horse' })
    await sql`insert into users (username, email) values ('guest', 'guest@example.com')`
    for (const [email, code] of [['Stranger@example.com', 'oauth_email_taken'], ['guest@example.com', 'oauth_invited']] as const) {
      fake({ id: '777', username: 'stranger', email, verified: true })
      const { state, cookie } = await begin()
      const r = await api('GET', `/auth/oauth/discord/callback?code=c&state=${state}`, { cookie })
      expect(r.headers.get('location')).toContain(`error=${code}`)
    }
    expect((await sql`select 1 from oauth_links`)).toHaveLength(0)
  })

  test('unknown accounts need open registration', async () => {
    await configure()
    fake({ id: '777', username: 'stranger', email: 'stranger@example.com', verified: true })
    let { state, cookie } = await begin()
    let r = await api('GET', `/auth/oauth/discord/callback?code=c&state=${state}`, { cookie })
    expect(r.headers.get('location')).toContain('error=oauth_not_linked')
    expect((await sql`select count(*)::int as n from users`)[0].n).toBe(0)

    await setRegistration('open')
    ;({ state, cookie } = await begin())
    r = await api('GET', `/auth/oauth/discord/callback?code=c&state=${state}`, { cookie })
    expect(r.headers.get('location')).toBe('http://localhost:5191/#/')
    const [u] = await sql`select username, email, email_verified_at, password_hash from users`
    expect(u.username).toBe('stranger')
    expect(u.email).toBe('stranger@example.com')
    expect(u.email_verified_at).not.toBeNull()
    expect(u.password_hash).toBeNull()
  })

  test('a failed token exchange goes back to sign-in', async () => {
    await configure()
    fake({ id: '1' }, { tokenStatus: 400 })
    const { state, cookie } = await begin()
    const r = await api('GET', `/auth/oauth/discord/callback?code=c&state=${state}`, { cookie })
    expect(r.headers.get('location')).toContain('error=oauth_failed')
  })

  test('reads client ids from the environment too', async () => {
    process.env.GITHUB_CLIENT_ID = 'env-id'
    process.env.GITHUB_CLIENT_SECRET = 'env-secret'
    try {
      const r = await api('GET', '/auth/oauth/github')
      expect(new URL(r.headers.get('location')!).searchParams.get('client_id')).toBe('env-id')
    } finally {
      delete process.env.GITHUB_CLIENT_ID
      delete process.env.GITHUB_CLIENT_SECRET
    }
  })
})
