import { Hono, type Context } from 'hono'
import { deleteCookie } from 'hono/cookie'
import type { AccountActivity, Me, MyLimits, Page, QuietHours } from '../../contract/types'
import { COOKIE, me } from '../lib/auth'
import { hash, open, seal, token } from '../lib/crypto'
import { sql, type Sql } from '../lib/db'
import { ApiError, bad, body, bool, conflict, forbidden, notFound, str } from '../lib/http'
import { acceptMine, claimInvite, declineMine, invitesFor, type Joined } from '../lib/invites'
import { mails, pages, send, siteLink } from '../lib/mail'
import { noticeKinds, staffKinds } from '../lib/notice-rules'
import { DISCORD_HOOK, hookOf, noticeSettings, saveHook, toDiscord, toEmail } from '../lib/notices'
import { registrationOptions, verifyRegistration } from '../lib/passkeys'
import { clientIp, limit, strike, strikes } from '../lib/ratelimit'
import { myAdminRole } from '../lib/roles'
import { keyInput, keysOf, makeKey } from '../lib/keys'
import { isStaff, limitsFor, mayCreate, usedBy } from '../lib/limits'
import { accountReach } from '../lib/scopes'
import { log } from '../lib/servers'
import { otpauthUrl, newSecret, recoveryCodes, verifyTotp } from '../lib/totp'

export const account = new Hono()

const staffNo = () => forbidden('You are signed in as someone else. Go back to your own account for this.')

account.use('/me/*', async (c, next) => {
  const a = c.get('auth')
  const reach = a ? accountReach(a, c.req.method, c.req.path.replace(/^\/api/, '').replace(/\/+$/, '')) : 'ok'
  if (reach === 'staff') throw staffNo()
  if (reach === 'key') throw forbidden('This API key cannot do that.')
  await next()
})

export const iso = (t: Date | string | null | undefined) => (t ? new Date(t).toISOString() : null)

export async function meView(userId: string): Promise<Me> {
  const [u] = await sql`
    select id::text, username, email, name, admin, totp_enabled_at is not null as two_factor, email_verified_at is not null as verified, appearance,
      password_hash is not null as has_password, created_at, avatar_url, locale, time_zone,
      (select new_email::text from email_tokens t where t.user_id = users.id and t.purpose = 'change' and t.expires_at > now() limit 1) as pending_email
    from users where id = ${userId}`
  if (!u) throw notFound('Account')
  return {
    id: u.id,
    username: u.username,
    email: u.email,
    name: u.name,
    admin: u.admin,
    twoFactor: u.two_factor,
    emailVerified: u.verified,
    appearance: u.appearance ?? {},
    hasPassword: u.has_password,
    createdAt: iso(u.created_at)!,
    avatar: u.avatar_url ?? null,
    locale: u.locale,
    timeZone: u.time_zone,
    pendingEmail: u.pending_email ?? null,
    adminRole: u.admin ? null : await myAdminRole(u.id),
    canCreate: await mayCreate(u.id),
    staff: null,
  }
}

export function timeZone(v: unknown, field = 'timeZone') {
  const s = str(v, field, { max: 64 })
  try {
    new Intl.DateTimeFormat('en', { timeZone: s })
  } catch {
    throw bad('Pick a time zone like Europe/Berlin or UTC.', field)
  }
  if (!/^[A-Za-z0-9_+\-/]+$/.test(s)) throw bad('Pick a time zone like Europe/Berlin or UTC.', field)
  return s
}

export function locale(v: unknown, field = 'locale') {
  const s = str(v, field, { max: 16 })
  if (!/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8}){0,2}$/.test(s)) throw bad('Pick a language like en or pt-BR.', field)
  try {
    return Intl.getCanonicalLocales(s)[0]!
  } catch {
    throw bad('Pick a language like en or pt-BR.', field)
  }
}

export function username(v: unknown, field = 'username') {
  const s = str(v, field, { min: 2, max: 32 })
  if (!/^[a-zA-Z0-9_.-]+$/.test(s)) throw bad('Usernames can only use letters, numbers, dots, dashes and underscores.', field)
  return s
}

export function email(v: unknown, field = 'email') {
  const s = str(v, field, { max: 254 }).toLowerCase()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) throw bad('Enter a valid email address.', field)
  return s
}

export function password(v: unknown, field = 'password') {
  if (typeof v !== 'string' || v === '') throw bad('Password is required.', field)
  if (v.length < 8) throw bad('Passwords need at least 8 characters.', field)
  if (v.length > 256) throw bad('Passwords can be at most 256 characters.', field)
  return v
}

export function browser(c: Context) {
  const user = me(c)
  const a = c.get('auth')
  if (a?.staff) throw staffNo()
  if (a?.via !== 'session' || !a.sessionId) throw forbidden('Do this from the panel while signed in, not with an API key.')
  return { user, sessionId: a.sessionId }
}

export async function signInWays(userId: string) {
  const [r] = await sql`
    select (password_hash is not null)::int
      + (select count(*) from passkeys where user_id = u.id)::int
      + (select count(*) from oauth_links where user_id = u.id)::int as ways
    from users u where u.id = ${userId}`
  return Number(r?.ways ?? 0)
}

const GUESSES = 10
const GUESS_MS = 15 * 60_000

export async function checkPassword(userId: string, given: unknown, field = 'password') {
  const [u] = await sql`select password_hash from users where id = ${userId}`
  if (!u?.password_hash) throw bad('Set a password for your account first.', field)
  if (typeof given !== 'string' || given === '') throw bad('Enter your current password.', field)
  const guess = `password:user:${userId}`
  if (strikes(guess, GUESS_MS) >= GUESSES) throw new ApiError(429, 'rate_limited', 'Too many wrong passwords. Wait a few minutes and try again.')
  if (await Bun.password.verify(given, u.password_hash)) return
  strike(guess, GUESS_MS)
  throw new ApiError(422, 'wrong_password', 'That password is not right.', field)
}

export async function checkCode(userId: string, given: unknown, field = 'code') {
  const [u] = await sql`select totp_secret, totp_last_step from users where id = ${userId} and totp_enabled_at is not null`
  if (!u?.totp_secret) throw bad('Two-factor sign-in is not on.', field)
  if (typeof given !== 'string' || given === '') throw bad('Enter a code from your authenticator app.', field)
  const guess = `code:user:${userId}`
  if (strikes(guess, GUESS_MS) >= GUESSES) throw new ApiError(429, 'rate_limited', 'Too many wrong codes. Wait a few minutes and try again.')
  const step = await verifyTotp(await open(new Uint8Array(u.totp_secret)), given, { after: Number(u.totp_last_step) })
  const used = step === null ? [] : await sql`update users set totp_last_step = ${step} where id = ${userId} and totp_last_step < ${step} returning id`
  if (used.length) return
  strike(guess, GUESS_MS)
  throw bad('That code is not right. Check the time on your device and try again.', field)
}

function paging(c: Context) {
  const raw = c.req.query('limit')
  const n = raw ? Number(raw) : 25
  const lim = Number.isInteger(n) && n > 0 ? Math.min(n, 100) : 25
  const cur = c.req.query('cursor')
  const cursor = cur && /^\d+$/.test(cur) ? cur : null
  return { limit: lim, cursor }
}

function page<T>(rows: T[], limit: number, id: (r: T) => string): Page<T> {
  const more = rows.length > limit
  const items = more ? rows.slice(0, limit) : rows
  return { items, next: more ? id(items[items.length - 1]!) : null }
}

const audit = (c: Context, userId: string, event: string, subject = '', properties: Record<string, unknown> = {}) =>
  log({ server: null, user: { id: userId } }, event, subject, properties, clientIp(c) ?? undefined)

account.get('/me', async (c) => c.json({ ...(await meView(me(c).id)), staff: c.get('auth')?.staff?.username ?? null }))

account.get('/me/limits', async (c) => {
  const u = me(c)
  const [limits, used, staff, canCreate] = await Promise.all([limitsFor(u.id), usedBy(u.id), isStaff(u.id), mayCreate(u.id)])
  return c.json({ canCreate, staff, limits, used } satisfies MyLimits)
})

account.patch('/me', async (c) => {
  const u = me(c)
  const b = await body(c)
  const changes: Record<string, string> = {}
  if (b.name !== undefined) changes.name = str(b.name, 'name', { max: 64, optional: true })
  if (b.username !== undefined) changes.username = username(b.username)
  if (changes.username && changes.username.toLowerCase() !== u.username.toLowerCase()) {
    const [taken] = await sql`select 1 from users where username = ${changes.username}::citext and id <> ${u.id}`
    if (taken) throw conflict('That username is taken.')
  }
  if (b.locale !== undefined) changes.locale = locale(b.locale)
  if (b.timeZone !== undefined) changes.timeZone = timeZone(b.timeZone)
  if (changes.name !== undefined) await sql`update users set name = ${changes.name}, updated_at = now() where id = ${u.id}`
  if (changes.locale !== undefined) await sql`update users set locale = ${changes.locale}, updated_at = now() where id = ${u.id}`
  if (changes.timeZone !== undefined) await sql`update users set time_zone = ${changes.timeZone}, updated_at = now() where id = ${u.id}`
  if (changes.username !== undefined) {
    try {
      await sql`update users set username = ${changes.username}, updated_at = now() where id = ${u.id}`
    } catch {
      throw conflict('That username is taken.')
    }
  }
  if (Object.keys(changes).length) await audit(c, u.id, 'account.updated', '', { fields: Object.keys(changes) })
  return c.json(await meView(u.id))
})

account.put('/me/password', async (c) => {
  const { user, sessionId } = browser(c)
  const b = await body(c)
  const next = password(b.password)
  const [row] = await sql`select password_hash from users where id = ${user.id}`
  if (row?.password_hash) await checkPassword(user.id, b.current, 'current')
  await sql.begin(async (tx) => {
    await tx`update users set password_hash = ${await Bun.password.hash(next)}, updated_at = now() where id = ${user.id}`
    await tx`delete from sessions where user_id = ${user.id} and id <> ${sessionId}`
    await tx`delete from email_tokens where user_id = ${user.id}`
  })
  await audit(c, user.id, 'account.password')
  return c.body(null, 204)
})

account.put('/me/email', async (c) => {
  const { user } = browser(c)
  const b = await body(c)
  const next = email(b.email)
  await checkPassword(user.id, b.password)
  if (next === user.email.toLowerCase()) throw bad('That is already your email address.', 'email')
  limit(`email-change:user:${user.id}`, 5, 60 * 60_000)
  const t = token()
  await sql.begin(async (tx) => {
    await tx`delete from email_tokens where user_id = ${user.id} and purpose = 'change'`
    await tx`insert into email_tokens (token_hash, user_id, purpose, new_email, expires_at) values (${hash(t)}, ${user.id}, 'change', ${next}, now() + interval '24 hours')`
  })
  const sent = await send(mails.emailChange(next, user.username, await siteLink(pages.verify(t))))
  if (!sent.sent) {
    await sql`delete from email_tokens where token_hash = ${hash(t)}`
    throw new ApiError(502, sent.code, 'The email to the new address could not be sent, so nothing was changed. Ask an admin to check the mail settings.')
  }
  await send(mails.emailChanging(user.email, next))
  await audit(c, user.id, 'account.email_requested', next)
  return c.json({ pending: next }, 202)
})

account.delete('/me/email-change', async (c) => {
  const { user } = browser(c)
  const gone = await sql`delete from email_tokens where user_id = ${user.id} and purpose = 'change' returning new_email::text`
  if (!gone.length) throw notFound('Pending email change')
  await audit(c, user.id, 'account.email_change_cancelled', gone[0].new_email)
  return c.body(null, 204)
})

account.put('/me/appearance', async (c) => {
  const u = me(c)
  let v: unknown
  try {
    v = await c.req.json()
  } catch {
    throw bad('Send the appearance settings as a JSON object.')
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw bad('Send the appearance settings as a JSON object.')
  if (JSON.stringify(v).length > 8192) throw bad('Appearance settings are too large.')
  await sql`update users set appearance = ${v}, updated_at = now() where id = ${u.id}`
  return c.json({ appearance: v })
})

account.post('/me/two-factor', async (c) => {
  const { user, sessionId } = browser(c)
  const b = await body(c)
  const [row] = await sql`select totp_enabled_at, totp_pending from users where id = ${user.id}`
  if (row?.totp_enabled_at) throw conflict('Two-factor sign-in is already on.')
  if (b.code === undefined || b.code === null || b.code === '') {
    const secret = newSecret()
    await sql`update users set totp_pending = ${await seal(secret)} where id = ${user.id}`
    return c.json({ secret, url: otpauthUrl(secret, user.email) })
  }
  if (!row?.totp_pending) throw bad('Start two-factor setup first.', 'code')
  const secret = await open(new Uint8Array(row.totp_pending))
  const step = await verifyTotp(secret, str(b.code, 'code', { max: 12 }))
  if (step === null) throw bad('That code is not right. Check the time on your device and try again.', 'code')
  const codes = recoveryCodes()
  await sql.begin(async (tx) => {
    await tx`update users set totp_secret = ${await seal(secret)}, totp_pending = null, totp_enabled_at = now(), totp_last_step = ${step} where id = ${user.id}`
    await tx`delete from recovery_codes where user_id = ${user.id}`
    for (const code of codes) await tx`insert into recovery_codes (user_id, code_hash) values (${user.id}, ${hash(code.replace('-', ''))})`
    await tx`update sessions set two_factor_ok = true where id = ${sessionId}`
    await tx`delete from sessions where user_id = ${user.id} and id <> ${sessionId}`
  })
  await audit(c, user.id, 'account.two_factor_enabled')
  return c.json({ recoveryCodes: codes })
})

account.delete('/me/two-factor', async (c) => {
  const { user } = browser(c)
  const b = await body(c)
  const [row] = await sql`select totp_enabled_at, password_hash from users where id = ${user.id}`
  if (!row?.totp_enabled_at) throw bad('Two-factor sign-in is not on.')
  if (row.password_hash) await checkPassword(user.id, b.password)
  else await checkCode(user.id, b.code)
  await sql.begin(async (tx) => {
    await tx`update users set totp_secret = null, totp_pending = null, totp_enabled_at = null where id = ${user.id}`
    await tx`delete from recovery_codes where user_id = ${user.id}`
  })
  await audit(c, user.id, 'account.two_factor_disabled')
  return c.body(null, 204)
})

async function recoveryState(userId: string) {
  const [r] = await sql`select totp_enabled_at is not null as on, (select count(*)::int from recovery_codes where user_id = ${userId} and used_at is null) as remaining from users where id = ${userId}`
  return { enabled: !!r?.on, remaining: Number(r?.remaining ?? 0) }
}

account.get('/me/recovery-codes', async (c) => c.json(await recoveryState(me(c).id)))

account.post('/me/recovery-codes', async (c) => {
  const { user } = browser(c)
  const b = await body(c)
  const [row] = await sql`select totp_enabled_at, password_hash from users where id = ${user.id}`
  if (!row?.totp_enabled_at) throw conflict('Turn on two-factor sign-in first.')
  if (row.password_hash && (typeof b.code !== 'string' || b.code === '')) await checkPassword(user.id, b.password)
  else await checkCode(user.id, b.code)
  const codes = recoveryCodes()
  await sql.begin(async (tx) => {
    await tx`delete from recovery_codes where user_id = ${user.id}`
    for (const code of codes) await tx`insert into recovery_codes (user_id, code_hash) values (${user.id}, ${hash(code.replace('-', ''))})`
  })
  await audit(c, user.id, 'account.recovery_codes_regenerated')
  return c.json({ recoveryCodes: codes, remaining: codes.length })
})

account.get('/me/passkeys', async (c) => {
  const u = me(c)
  const rows = await sql`select id::text, name, created_at, used_at from passkeys where user_id = ${u.id} order by created_at`
  return c.json(rows.map((r: any) => ({ id: r.id, name: r.name, createdAt: iso(r.created_at), usedAt: iso(r.used_at) })))
})

account.post('/me/passkeys', async (c) => {
  const { user, sessionId } = browser(c)
  const b = await body(c)
  const key = `register:${sessionId}`
  const existing = await sql`select credential_id, transports from passkeys where user_id = ${user.id}`
  if (b.response === undefined) {
    if (existing.length >= 20) throw bad('You can have at most 20 passkeys.')
    const [u] = await sql`select uuid::text from users where id = ${user.id}`
    return c.json(await registrationOptions(key, { id: user.id, uuid: u.uuid, username: user.username, name: user.name }, existing))
  }
  const name = str(b.name ?? 'Passkey', 'name', { max: 64 })
  const cred = await verifyRegistration(key, user.id, b.response)
  let row
  try {
    ;[row] = await sql`insert into passkeys (user_id, name, credential_id, public_key, sign_count, transports) values (${user.id}, ${name}, ${cred.credentialId}, ${cred.publicKey}, ${cred.counter}, ${cred.transports}) returning id::text, name, created_at, used_at`
  } catch {
    throw conflict('That passkey is already registered.')
  }
  await audit(c, user.id, 'account.passkey_added', name)
  return c.json({ id: row.id, name: row.name, createdAt: iso(row.created_at), usedAt: iso(row.used_at) }, 201)
})

account.patch('/me/passkeys/:key', async (c) => {
  const u = me(c)
  const id = c.req.param('key')
  if (!/^\d{1,18}$/.test(id)) throw notFound('Passkey')
  const b = await body(c)
  const name = str(b.name, 'name', { max: 64 })
  const [row] = await sql`update passkeys set name = ${name} where id = ${id} and user_id = ${u.id} returning id::text, name, created_at, used_at`
  if (!row) throw notFound('Passkey')
  await audit(c, u.id, 'account.passkey_renamed', name)
  return c.json({ id: row.id, name: row.name, createdAt: iso(row.created_at), usedAt: iso(row.used_at) })
})

account.delete('/me/passkeys/:key', async (c) => {
  const { user } = browser(c)
  const id = c.req.param('key')
  if (!/^\d+$/.test(id)) throw notFound('Passkey')
  const [row] = await sql`select name from passkeys where id = ${id} and user_id = ${user.id}`
  if (!row) throw notFound('Passkey')
  if ((await signInWays(user.id)) <= 1) throw conflict('This is your only way to sign in. Add a password or another sign-in method first.')
  await sql`delete from passkeys where id = ${id} and user_id = ${user.id}`
  await audit(c, user.id, 'account.passkey_removed', row.name)
  return c.body(null, 204)
})

account.get('/me/sessions', async (c) => {
  const u = me(c)
  const current = c.get('auth')?.sessionId
  const rows = await sql`select s.id, host(s.ip) as ip, s.user_agent, s.city, s.created_at, s.seen_at, s.expires_at, i.username::text as staff from sessions s left join users i on i.id = s.impersonator_id where s.user_id = ${u.id} and s.expires_at > now() and s.two_factor_ok order by s.seen_at desc`
  return c.json(rows.map((r: any) => ({ id: r.id, ip: r.staff ? null : r.ip, userAgent: r.user_agent, city: r.city, createdAt: iso(r.created_at), seenAt: iso(r.seen_at), expiresAt: iso(r.expires_at), current: r.id === current, staff: r.staff ?? null })))
})

account.delete('/me/sessions/:session', async (c) => {
  const u = me(c)
  const id = c.req.param('session')
  const [row] = await sql`delete from sessions where id = ${id} and user_id = ${u.id} returning id`
  if (!row) throw notFound('Session')
  if (id === c.get('auth')?.sessionId) deleteCookie(c, COOKIE, { path: '/' })
  await audit(c, u.id, 'account.session_revoked')
  return c.body(null, 204)
})

account.get('/me/api-keys', async (c) => c.json(await keysOf(me(c).id)))

account.post('/me/api-keys', async (c) => {
  const { user } = browser(c)
  const b = await body(c)
  const want = await keyInput(b, user)
  const made = await makeKey(user.id, want, false)
  await audit(c, user.id, 'account.api_key_created', want.name, { prefix: made.key.prefix, scopes: want.scopes })
  return c.json(made, 201)
})

account.delete('/me/api-keys/:key', async (c) => {
  const { user } = browser(c)
  const id = c.req.param('key')
  if (!/^\d{1,18}$/.test(id)) throw notFound('API key')
  const [row] = await sql`delete from api_keys where id = ${id} and user_id = ${user.id} and not application returning name, prefix`
  if (!row) throw notFound('API key')
  await audit(c, user.id, 'account.api_key_deleted', row.name, { prefix: row.prefix })
  return c.body(null, 204)
})

const sshTypes = new Map<string, number>([
  ['ssh-ed25519', 0],
  ['ssh-rsa', 2048],
  ['ecdsa-sha2-nistp256', 0],
  ['ecdsa-sha2-nistp384', 0],
  ['ecdsa-sha2-nistp521', 0],
])

function readStrings(blob: Buffer): Buffer[] {
  const parts: Buffer[] = []
  let at = 0
  while (at < blob.length) {
    if (at + 4 > blob.length) throw new Error('short')
    const len = blob.readUInt32BE(at)
    at += 4
    if (at + len > blob.length) throw new Error('short')
    parts.push(blob.subarray(at, at + len))
    at += len
  }
  return parts
}

export function parseSshKey(text: string) {
  const fields = text.trim().split(/\s+/)
  const invalid = () => bad('That does not look like an SSH public key. Paste the line from your .pub file.', 'publicKey')
  if (fields.length < 2) throw invalid()
  const [type, data] = fields as [string, string]
  if (!sshTypes.has(type)) throw bad('Use an ssh-ed25519, ssh-rsa or ecdsa public key.', 'publicKey')
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw invalid()
  const blob = Buffer.from(data, 'base64')
  let parts: Buffer[]
  try {
    parts = readStrings(blob)
  } catch {
    throw invalid()
  }
  if (parts[0]?.toString() !== type) throw invalid()
  if (type === 'ssh-ed25519' && (parts.length !== 2 || parts[1]!.length !== 32)) throw invalid()
  if (type === 'ssh-rsa') {
    if (parts.length !== 3) throw invalid()
    const n = parts[2]!
    const bits = (n.length - (n[0] === 0 ? 1 : 0)) * 8
    if (bits < sshTypes.get(type)!) throw bad('RSA keys need at least 2048 bits.', 'publicKey')
  }
  if (type.startsWith('ecdsa-')) {
    if (parts.length !== 3 || parts[1]!.toString() !== type.slice('ecdsa-sha2-'.length) || parts[2]![0] !== 4) throw invalid()
  }
  const fingerprint = 'SHA256:' + new Bun.CryptoHasher('sha256').update(blob).digest('base64').replace(/=+$/, '')
  return { type, publicKey: `${type} ${data}`, fingerprint, comment: fields.slice(2).join(' ') }
}

const sshView = (r: any) => ({ id: r.id, name: r.name, fingerprint: r.fingerprint, publicKey: r.public_key, createdAt: iso(r.created_at), usedAt: iso(r.used_at) })

account.get('/me/ssh-keys', async (c) => {
  const u = me(c)
  const rows = await sql`select id::text, name, fingerprint, public_key, created_at, used_at from ssh_keys where user_id = ${u.id} order by created_at`
  return c.json(rows.map(sshView))
})

account.post('/me/ssh-keys', async (c) => {
  const { user } = browser(c)
  const b = await body(c)
  const key = parseSshKey(str(b.publicKey, 'publicKey', { max: 16384 }))
  const name = str(b.name ?? key.comment ?? '', 'name', { max: 64, optional: true }) || key.type
  const [dupe] = await sql`select 1 from ssh_keys where user_id = ${user.id} and fingerprint = ${key.fingerprint}`
  if (dupe) throw conflict('You already added that key.')
  const [row] = await sql`insert into ssh_keys (user_id, name, fingerprint, public_key) values (${user.id}, ${name}, ${key.fingerprint}, ${key.publicKey}) returning id::text, name, fingerprint, public_key, created_at, used_at`
  await audit(c, user.id, 'account.ssh_key_added', name, { fingerprint: key.fingerprint })
  return c.json(sshView(row), 201)
})

account.delete('/me/ssh-keys/:key', async (c) => {
  const u = me(c)
  const id = c.req.param('key')
  if (!/^\d+$/.test(id)) throw notFound('SSH key')
  const [row] = await sql`delete from ssh_keys where id = ${id} and user_id = ${u.id} returning name, fingerprint`
  if (!row) throw notFound('SSH key')
  await audit(c, u.id, 'account.ssh_key_removed', row.name, { fingerprint: row.fingerprint })
  return c.body(null, 204)
})

const providers = ['discord', 'github', 'google'] as const

account.get('/me/connections', async (c) => {
  const u = me(c)
  const rows = await sql`select provider, handle, created_at from oauth_links where user_id = ${u.id} order by provider`
  return c.json(rows.map((r: any) => ({ provider: r.provider, handle: r.handle, createdAt: iso(r.created_at) })))
})

account.delete('/me/connections/:provider', async (c) => {
  const { user } = browser(c)
  const provider = c.req.param('provider')
  if (!(providers as readonly string[]).includes(provider)) throw notFound('Connection')
  const [row] = await sql`select id from oauth_links where user_id = ${user.id} and provider = ${provider}`
  if (!row) throw notFound('Connection')
  if ((await signInWays(user.id)) <= 1) throw conflict('This is your only way to sign in. Set a password or add a passkey first.')
  await sql`delete from oauth_links where id = ${row.id}`
  await audit(c, user.id, 'account.connection_removed', provider)
  return c.body(null, 204)
})

account.get('/me/notifications', async (c) => {
  const u = me(c)
  const { limit, cursor } = paging(c)
  const rows = await sql`
    select n.id::text, n.kind, n.title, n.body, n.read_at, n.created_at, s.short_id
    from notifications n left join servers s on s.id = n.server_id
    where n.user_id = ${u.id} and (${cursor}::bigint is null or n.id < ${cursor}::bigint)
      and not exists (select 1 from notification_prefs p where p.user_id = n.user_id and p.event = n.kind and not p.push)
    order by n.id desc limit ${limit + 1}`
  const [{ unread }] = await sql`select count(*)::int as unread from notifications n where user_id = ${u.id} and read_at is null and not exists (select 1 from notification_prefs p where p.user_id = n.user_id and p.event = n.kind and not p.push)`
  const items = rows.map((r: any) => ({ id: r.id, kind: r.kind, title: r.title, body: r.body, server: r.short_id ?? null, read: r.read_at !== null, createdAt: iso(r.created_at) }))
  return c.json({ ...page(items, limit, (r: any) => r.id), unread })
})

account.post('/me/notifications/read', async (c) => {
  const u = me(c)
  const b = await body(c)
  if (b.ids === undefined || b.ids === null) {
    await sql`update notifications set read_at = now() where user_id = ${u.id} and read_at is null`
  } else {
    if (!Array.isArray(b.ids) || b.ids.length > 500 || !b.ids.every((i) => typeof i === 'string' && /^\d+$/.test(i))) throw bad('ids must be a list of notification ids.', 'ids')
    if (b.ids.length) await sql`update notifications set read_at = now() where user_id = ${u.id} and read_at is null and id = any(${b.ids as string[]}::bigint[])`
  }
  return c.body(null, 204)
})

account.delete('/me/notifications/:notification', async (c) => {
  const u = me(c)
  const id = c.req.param('notification')
  if (!/^\d{1,18}$/.test(id)) throw notFound('Notification')
  const [row] = await sql`delete from notifications where id = ${id} and user_id = ${u.id} returning id`
  if (!row) throw notFound('Notification')
  return c.body(null, 204)
})

const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/

function quietHours(v: unknown): QuietHours | null {
  if (v === null) return null
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw bad('quietHours must have from, to and tz, or be null.', 'quietHours')
  const o = v as Record<string, unknown>
  const from = str(o.from, 'quietHours.from', { max: 5 })
  const to = str(o.to, 'quietHours.to', { max: 5 })
  if (!CLOCK.test(from)) throw bad('Use a time like 22:00.', 'quietHours.from')
  if (!CLOCK.test(to)) throw bad('Use a time like 07:30.', 'quietHours.to')
  if (from === to) throw bad('Quiet hours need to start and end at different times.', 'quietHours.to')
  return { from, to, tz: timeZone(o.tz, 'quietHours.tz') }
}

account.get('/me/notification-prefs', async (c) => c.json(await noticeSettings(me(c).id)))

account.put('/me/notification-prefs', async (c) => {
  const { user: u } = browser(c)
  const b = await body(c)
  if (b.prefs !== undefined && !Array.isArray(b.prefs)) throw bad('prefs must be a list.', 'prefs')
  const known = new Set<string>([...noticeKinds, ...staffKinds])
  const prefs = ((b.prefs ?? []) as unknown[]).map((p) => {
    const v = (p && typeof p === 'object' ? p : {}) as Record<string, unknown>
    if (typeof v.event !== 'string' || !known.has(v.event)) throw bad(`${String(v.event)} is not a notification type.`, 'prefs')
    return { event: v.event, email: bool(v.email, 'email'), push: bool(v.push, 'push'), discord: bool(v.discord, 'discord') }
  })
  let webhook: string | null | undefined
  if (b.webhookUrl !== undefined) {
    webhook = b.webhookUrl === null || b.webhookUrl === '' ? null : str(b.webhookUrl, 'webhookUrl', { max: 300 })
    if (webhook !== null && !DISCORD_HOOK.test(webhook)) throw bad('Paste a Discord webhook link. It starts with https://discord.com/api/webhooks/.', 'webhookUrl')
  }
  const quiet = b.quietHours === undefined ? undefined : quietHours(b.quietHours)
  await sql.begin(async (tx) => {
    for (const p of prefs)
      await tx`insert into notification_prefs (user_id, event, email, push, discord) values (${u.id}, ${p.event}, ${p.email}, ${p.push}, ${p.discord})
        on conflict (user_id, event) do update set email = excluded.email, push = excluded.push, discord = excluded.discord`
    if (webhook !== undefined) await saveHook(u.id, webhook, tx as unknown as Sql)
    if (quiet !== undefined) await tx`update users set quiet_hours = ${quiet} where id = ${u.id}`
  })
  if (webhook !== undefined) await audit(c, u.id, webhook ? 'account.discord_added' : 'account.discord_removed')
  return c.json(await noticeSettings(u.id))
})

account.post('/me/notification-prefs/test', async (c) => {
  const { user: u } = browser(c)
  const channel = str((await body(c)).channel, 'channel', { max: 16 })
  if (channel !== 'email' && channel !== 'discord') throw bad('channel must be email or discord.', 'channel')
  limit(`notice-test:${u.id}`, 5, 10 * 60_000)
  const s = await noticeSettings(u.id)
  if (channel === 'email' && !s.email.ready) throw conflict(s.email.reason === 'off' ? 'This panel can not send email yet. An admin has to set that up.' : 'Confirm your email address first.')
  if (channel === 'discord' && !s.discord.set) throw conflict('Save a Discord webhook link first.')
  const items = [{ title: 'This is a test', body: 'Notifications reach you here.', link: await siteLink('/account/notifications') }]
  const [row] = await sql`select email::text, notify_webhook_url, notify_webhook_enc from users where id = ${u.id}`
  const url = channel === 'discord' ? await hookOf(row as never) : null
  const r = channel === 'email' ? await toEmail(row!.email, items) : url ? await toDiscord(url, items) : null
  if (!r) throw conflict('Save the Discord webhook link again.')
  if (channel === 'discord') await sql`update users set notify_webhook_error = ${r.ok ? null : r.gone ? r.error : null} where id = ${u.id}`
  if (!r.ok) throw new ApiError(502, 'not_delivered', channel === 'email' ? 'The email could not be sent. Ask an admin to check the mail settings.' : r.error)
  return c.json({ sent: true })
})

account.get('/me/activity', async (c) => {
  const u = me(c)
  const { limit, cursor } = paging(c)
  const rows = await sql`
    select a.id::text, a.event, a.subject, a.properties, host(a.ip) as ip, a.created_at, a.actor_kind, u.username, s.short_id as server_id, s.name as server_name
    from activity a left join users u on u.id = a.actor_id left join servers s on s.id = a.server_id
    where a.actor_id = ${u.id} and (${cursor}::bigint is null or a.id < ${cursor}::bigint)
    order by a.id desc limit ${limit + 1}`
  const items: AccountActivity[] = rows.map((r: any) => ({ id: r.id, event: r.event, subject: r.subject, actor: { kind: r.actor_kind, name: r.username ?? '' }, properties: r.properties ?? {}, ip: r.ip, at: iso(r.created_at)!, server: r.server_id ?? null, serverName: r.server_name ?? null }))
  return c.json(page(items, limit, (r) => r.id))
})

account.get('/me/folders', async (c) => {
  const u = me(c)
  const rows = await sql`select id::text, name, sort from folders where user_id = ${u.id} order by sort, id`
  return c.json(rows.map((r: any) => ({ id: r.id, name: r.name, sort: r.sort })))
})

account.put('/me/folders', async (c) => {
  const u = me(c)
  const b = await body(c)
  if (!Array.isArray(b.folders)) throw bad('folders must be a list.', 'folders')
  if (b.folders.length > 100) throw bad('You can have at most 100 folders.', 'folders')
  const seen = new Set<string>()
  const list = (b.folders as unknown[]).map((f) => {
    const v = (f && typeof f === 'object' ? f : {}) as Record<string, unknown>
    const name = str(v.name, 'name', { max: 64 })
    if (seen.has(name.toLowerCase())) throw bad(`There are two folders called ${name}.`, 'folders')
    seen.add(name.toLowerCase())
    const id = v.id === undefined || v.id === null ? null : String(v.id)
    if (id !== null && !/^\d+$/.test(id)) throw bad('Folder ids must be ids from the folder list.', 'folders')
    return { id, name }
  })
  const owned = new Set((await sql`select id::text from folders where user_id = ${u.id}`).map((r: any) => r.id as string))
  for (const f of list) if (f.id !== null && !owned.has(f.id)) throw bad('Folder ids must be ids from the folder list.', 'folders')
  const keep = list.filter((f) => f.id !== null).map((f) => f.id as string)
  await sql.begin(async (tx) => {
    await tx`delete from folders where user_id = ${u.id} and not (id = any(${keep}::bigint[]))`
    await tx`update folders set name = '~moving~' || id::text where user_id = ${u.id}`
    for (const [i, f] of list.entries()) if (f.id !== null) await tx`update folders set name = ${f.name}, sort = ${i} where id = ${f.id} and user_id = ${u.id}`
    for (const [i, f] of list.entries()) if (f.id === null) await tx`insert into folders (user_id, name, sort) values (${u.id}, ${f.name}, ${i})`
  })
  const rows = await sql`select id::text, name, sort from folders where user_id = ${u.id} order by sort, id`
  return c.json(rows.map((r: any) => ({ id: r.id, name: r.name, sort: r.sort })))
})

const joinedView = (j: Joined) => ({ server: { id: j.shortId, name: j.name }, permissions: j.permissions, added: j.added })

account.get('/me/invites', async (c) => c.json(await invitesFor(me(c).id)))

account.post('/me/invites/:invite/accept', async (c) => {
  const u = browser(c).user
  const id = c.req.param('invite')
  if (!/^\d{1,18}$/.test(id)) throw notFound('Invite')
  const joined = await sql.begin((tx) => acceptMine(tx, id, u))
  await log({ server: null, user: { id: u.id } }, 'account.invite_accepted', joined.shortId, { server: joined.shortId }, clientIp(c) ?? undefined)
  return c.json(joinedView(joined))
})

account.delete('/me/invites/:invite', async (c) => {
  const u = browser(c).user
  const id = c.req.param('invite')
  if (!/^\d{1,18}$/.test(id)) throw notFound('Invite')
  const gone = await declineMine(sql, id, u.id)
  await log({ server: null, user: { id: u.id } }, 'account.invite_declined', gone.short_id, { server: gone.short_id }, clientIp(c) ?? undefined)
  return c.body(null, 204)
})

account.post('/invites/accept', async (c) => {
  const u = browser(c).user
  limit(`invite:user:${u.id}`, 20, 60 * 60_000)
  const b = await body(c)
  const t = str(b.token, 'token', { max: 256 })
  const joined = await sql.begin((tx) => claimInvite(tx, t, u))
  await log({ server: null, user: { id: u.id } }, 'account.invite_accepted', joined.shortId, { server: joined.shortId }, clientIp(c) ?? undefined)
  return c.json(joinedView(joined))
})
