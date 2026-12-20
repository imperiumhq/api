import { Hono, type Context } from 'hono'
import { deleteCookie } from 'hono/cookie'
import { allPermissions } from '../../contract/permissions'
import type { AccountActivity, Me, Page } from '../../contract/types'
import { COOKIE, me } from '../lib/auth'
import { hash, open, seal, token } from '../lib/crypto'
import { sql } from '../lib/db'
import { ApiError, bad, body, bool, conflict, forbidden, notFound, str } from '../lib/http'
import { claimInvite } from '../lib/invites'
import { linkMail, panelLink, send } from '../lib/mail'
import { registrationOptions, verifyRegistration } from '../lib/passkeys'
import { clientIp, limit } from '../lib/ratelimit'
import { myAdminRole } from '../lib/roles'
import { log } from '../lib/servers'
import { otpauthUrl, newSecret, recoveryCodes, verifyTotp } from '../lib/totp'

export const account = new Hono()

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

async function checkPassword(userId: string, given: unknown, field = 'password') {
  const [u] = await sql`select password_hash from users where id = ${userId}`
  if (!u?.password_hash) throw bad('Set a password for your account first.', field)
  if (typeof given !== 'string' || given === '') throw bad('Enter your current password.', field)
  if (!(await Bun.password.verify(given, u.password_hash))) throw new ApiError(422, 'wrong_password', 'That password is not right.', field)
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

account.get('/me', async (c) => c.json(await meView(me(c).id)))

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
    await tx`delete from email_tokens where user_id = ${user.id} and purpose = 'reset'`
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
  const [taken] = await sql`select 1 from users where email = ${next}::citext`
  if (taken) throw conflict('Another account already uses that email address.')
  const t = token()
  await sql.begin(async (tx) => {
    await tx`delete from email_tokens where user_id = ${user.id} and purpose = 'change'`
    await tx`insert into email_tokens (token_hash, user_id, purpose, new_email, expires_at) values (${hash(t)}, ${user.id}, 'change', ${next}, now() + interval '24 hours')`
  })
  await send(linkMail(next, 'Confirm your new email address', `Someone asked to use this address for the Imperium account ${user.username}. If that was you, confirm it within 24 hours.`, 'Confirm email address', panelLink(`/verify-email?token=${t}`), 'If it was not you, ignore this email.'))
  await send({ to: user.email, subject: 'Your email address is changing', text: `A change of email address to ${next} was requested for your Imperium account. If that was not you, change your password now.` })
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
  const [row] = await sql`select totp_enabled_at, totp_secret, totp_last_step, password_hash from users where id = ${user.id}`
  if (!row?.totp_enabled_at) throw bad('Two-factor sign-in is not on.')
  if (row.password_hash) await checkPassword(user.id, b.password)
  else {
    const step = row.totp_secret ? await verifyTotp(await open(new Uint8Array(row.totp_secret)), typeof b.code === 'string' ? b.code : '', { after: Number(row.totp_last_step) }) : null
    if (step === null) throw bad('Enter a code from your authenticator app.', 'code')
  }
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
  const [row] = await sql`select totp_enabled_at, totp_secret, totp_last_step, password_hash from users where id = ${user.id}`
  if (!row?.totp_enabled_at) throw conflict('Turn on two-factor sign-in first.')
  let step: number | null = null
  if (typeof b.code === 'string' && b.code !== '') {
    step = row.totp_secret ? await verifyTotp(await open(new Uint8Array(row.totp_secret)), b.code, { after: Number(row.totp_last_step) }) : null
    if (step === null) throw bad('That code is not right. Check the time on your device and try again.', 'code')
  } else if (row.password_hash) await checkPassword(user.id, b.password)
  else throw bad('Enter a code from your authenticator app.', 'code')
  const codes = recoveryCodes()
  await sql.begin(async (tx) => {
    if (step !== null) await tx`update users set totp_last_step = ${step} where id = ${user.id}`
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
  const rows = await sql`select id, host(ip) as ip, user_agent, city, created_at, seen_at, expires_at from sessions where user_id = ${u.id} and expires_at > now() and two_factor_ok order by seen_at desc`
  return c.json(rows.map((r: any) => ({ id: r.id, ip: r.ip, userAgent: r.user_agent, city: r.city, createdAt: iso(r.created_at), seenAt: iso(r.seen_at), expiresAt: iso(r.expires_at), current: r.id === current })))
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

const keyView = (r: any) => ({ id: r.id, name: r.name, prefix: r.prefix, scopes: r.scopes, createdAt: iso(r.created_at), usedAt: iso(r.used_at), expiresAt: iso(r.expires_at) })

account.get('/me/api-keys', async (c) => {
  const u = me(c)
  const rows = await sql`select id::text, name, prefix, scopes, created_at, used_at, expires_at from api_keys where user_id = ${u.id} and not application order by created_at desc`
  return c.json(rows.map(keyView))
})

const prefixChars = 'abcdefghijklmnopqrstuvwxyz0123456789'
const newPrefix = () => 'imp_' + Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => prefixChars[b % prefixChars.length]).join('')

account.post('/me/api-keys', async (c) => {
  const { user } = browser(c)
  const b = await body(c)
  const name = str(b.name, 'name', { max: 64 })
  if (!Array.isArray(b.scopes) || !b.scopes.length) throw bad('Pick at least one scope, or * for everything.', 'scopes')
  const valid = new Set<string>(['*', ...allPermissions])
  const scopes = [...new Set(b.scopes as unknown[])].map((s) => {
    if (typeof s !== 'string' || !valid.has(s)) throw bad(`${String(s)} is not a permission.`, 'scopes')
    return s
  })
  let expires: Date | null = null
  if (b.expiresAt !== undefined && b.expiresAt !== null && b.expiresAt !== '') {
    expires = new Date(str(b.expiresAt, 'expiresAt'))
    if (Number.isNaN(expires.getTime())) throw bad('expiresAt must be a date.', 'expiresAt')
    if (expires.getTime() <= Date.now()) throw bad('Pick an expiry date in the future.', 'expiresAt')
  }
  const [{ n }] = await sql`select count(*)::int as n from api_keys where user_id = ${user.id}`
  if (n >= 25) throw bad('You can have at most 25 API keys. Delete one first.')
  const secret = token()
  let row
  for (let attempt = 0; !row; attempt++) {
    try {
      ;[row] = await sql`insert into api_keys (user_id, name, prefix, secret_hash, scopes, expires_at) values (${user.id}, ${name}, ${newPrefix()}, ${hash(secret)}, ${scopes}, ${expires}) returning id::text, name, prefix, scopes, created_at, used_at, expires_at`
    } catch (err) {
      if (attempt >= 4) throw err
    }
  }
  await audit(c, user.id, 'account.api_key_created', name, { prefix: row.prefix, scopes })
  return c.json({ key: keyView(row), token: `${row.prefix}.${secret}` }, 201)
})

account.delete('/me/api-keys/:key', async (c) => {
  const u = me(c)
  const id = c.req.param('key')
  if (!/^\d+$/.test(id)) throw notFound('API key')
  const [row] = await sql`delete from api_keys where id = ${id} and user_id = ${u.id} returning name, prefix`
  if (!row) throw notFound('API key')
  await audit(c, u.id, 'account.api_key_deleted', row.name, { prefix: row.prefix })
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
    order by n.id desc limit ${limit + 1}`
  const [{ unread }] = await sql`select count(*)::int as unread from notifications where user_id = ${u.id} and read_at is null`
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

export const notificationEvents = ['backup', 'crash', 'invite', 'update', 'login', 'node'] as const

const WEBHOOK = /^https:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/api\/webhooks\/\d{5,25}\/[A-Za-z0-9_-]{20,128}$/
const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/

type QuietHours = { from: string; to: string; tz: string }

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

async function prefsView(userId: string) {
  const rows = await sql`select event, email, push, discord from notification_prefs where user_id = ${userId}`
  const saved = new Map(rows.map((r: any) => [r.event, r]))
  const [u] = await sql`select notify_webhook_url, quiet_hours, weekly_summary from users where id = ${userId}`
  return {
    prefs: notificationEvents.map((event) => {
      const r: any = saved.get(event)
      return { event, email: r?.email ?? true, push: r?.push ?? true, discord: r?.discord ?? false }
    }),
    webhookUrl: u?.notify_webhook_url ?? null,
    quietHours: (u?.quiet_hours as QuietHours | null) ?? null,
    weeklySummary: !!u?.weekly_summary,
  }
}

account.get('/me/notification-prefs', async (c) => c.json(await prefsView(me(c).id)))

account.put('/me/notification-prefs', async (c) => {
  const u = me(c)
  const b = await body(c)
  if (b.prefs !== undefined && !Array.isArray(b.prefs)) throw bad('prefs must be a list.', 'prefs')
  const known = new Set<string>(notificationEvents)
  const prefs = ((b.prefs ?? []) as unknown[]).map((p) => {
    const v = (p && typeof p === 'object' ? p : {}) as Record<string, unknown>
    if (typeof v.event !== 'string' || !known.has(v.event)) throw bad(`${String(v.event)} is not a notification type.`, 'prefs')
    return { event: v.event, email: bool(v.email, 'email'), push: bool(v.push, 'push'), discord: bool(v.discord, 'discord') }
  })
  let webhook: string | null | undefined
  if (b.webhookUrl !== undefined) {
    webhook = b.webhookUrl === null || b.webhookUrl === '' ? null : str(b.webhookUrl, 'webhookUrl', { max: 300 })
    if (webhook !== null && !WEBHOOK.test(webhook)) throw bad('Paste a Discord webhook link. It starts with https://discord.com/api/webhooks/.', 'webhookUrl')
  }
  const quiet = b.quietHours === undefined ? undefined : quietHours(b.quietHours)
  const weekly = b.weeklySummary === undefined ? undefined : bool(b.weeklySummary, 'weeklySummary')
  await sql.begin(async (tx) => {
    for (const p of prefs)
      await tx`insert into notification_prefs (user_id, event, email, push, discord) values (${u.id}, ${p.event}, ${p.email}, ${p.push}, ${p.discord})
        on conflict (user_id, event) do update set email = excluded.email, push = excluded.push, discord = excluded.discord`
    if (webhook !== undefined) await tx`update users set notify_webhook_url = ${webhook} where id = ${u.id}`
    if (quiet !== undefined) await tx`update users set quiet_hours = ${quiet} where id = ${u.id}`
    if (weekly !== undefined) await tx`update users set weekly_summary = ${weekly} where id = ${u.id}`
  })
  return c.json(await prefsView(u.id))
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
    const name = str(v.name, 'name', { max: 48 })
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

account.post('/invites/accept', async (c) => {
  const u = me(c)
  limit(`invite:user:${u.id}`, 20, 60 * 60_000)
  const b = await body(c)
  const t = str(b.token, 'token', { max: 256 })
  const joined = await sql.begin((tx) => claimInvite(tx, t, u))
  await log({ server: null, user: { id: u.id } }, 'account.invite_accepted', joined.shortId, { server: joined.shortId }, clientIp(c) ?? undefined)
  return c.json({ server: { id: joined.shortId, name: joined.name }, permissions: joined.permissions, added: joined.added })
})
