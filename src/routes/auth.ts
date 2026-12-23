import { Hono, type Context } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { COOKIE, cookieSecure, fromHere, me } from '../lib/auth'
import { captchaFor, checkCaptcha } from '../lib/captcha'
import { hash, open, token } from '../lib/crypto'
import { sql } from '../lib/db'
import { noteDevice } from '../lib/devices'
import { ApiError, bad, body, bool, conflict, forbidden, notFound, str } from '../lib/http'
import { claimInvite } from '../lib/invites'
import { enterprise } from '../lib/license'
import { issue } from '../lib/account-mail'
import { later, mails, pages, send, siteLink } from '../lib/mail'
import { authorizeUrl, endTrip, isOauth, OAUTH_MINUTES, oauthConfig, oauthNames, redeem, startTrip, type OauthName, type Profile } from '../lib/oauth'
import { mailReady } from '../lib/settings'
import { authenticationOptions, verifyAuthentication } from '../lib/passkeys'
import { DEMO_USERNAME, isDemo } from '../demo/mode'
import { clientIp, limit } from '../lib/ratelimit'
import { log } from '../lib/servers'
import { comeBack, forgetReturn, lifetime, startSession } from '../lib/sessions'
import { claimLock, codeMatches, setupRow, unclaimed } from '../lib/setup'
import { normalizeRecovery, verifyTotp } from '../lib/totp'
import { email, meView, password, username } from './account'
import { emit } from '../plugins/events'

export const auth = new Hono()

const MINUTE = 60_000

const invalidLogin = () => new ApiError(401, 'invalid_login', 'That username or password is not right.')
const suspended = () => new ApiError(403, 'suspended', 'This account is suspended.')

let dummy: Promise<string> | undefined
const dummyHash = () => (dummy ??= Bun.password.hash(token()))

const audit = (c: Context, userId: string, event: string, subject = '', properties: Record<string, unknown> = {}) =>
  log({ server: null, user: { id: userId } }, event, subject, properties, clientIp(c) ?? undefined)

export const ssoRequired = (name: string) => new ApiError(403, 'sso_required', `Your organisation signs in through ${name}. Use that button instead.`)

export async function signedIn(c: Context, userId: string, method: string, remember = true) {
  const sso = await enterprise.loginBlocked(userId, method)
  if (sso) throw ssoRequired(sso)
  const [u] = await sql`select totp_enabled_at is not null as totp from users where id = ${userId}`
  const needs = Boolean(u?.totp) && method !== 'passkey'
  await startSession(c, userId, needs, remember)
  await audit(c, userId, needs ? 'auth.login_started' : 'auth.login', '', { method })
  if (!needs) await noteDevice(c, userId)
  return needs
}

auth.post('/auth/login', async (c) => {
  const b = await body(c)
  const login = str(b.login, 'login', { max: 254 }).toLowerCase()
  if (typeof b.password !== 'string' || b.password === '') throw bad('Password is required.', 'password')
  const remember = b.remember === undefined || b.remember === null ? true : bool(b.remember, 'remember')
  const ip = clientIp(c) ?? 'unknown'
  limit(`login:ip:${ip}`, 30, 15 * MINUTE)
  if (!isDemo() || login !== DEMO_USERNAME) limit(`login:account:${login}`, 10, 15 * MINUTE)
  await checkCaptcha(c, b.captcha, 'login')
  const [u] = await sql`select id::text, password_hash, suspended_at from users where username = ${login}::citext or email = ${login}::citext limit 1`
  const ok = u?.password_hash ? await Bun.password.verify(b.password, u.password_hash) : (await Bun.password.verify(b.password, await dummyHash()), false)
  if (!u || !ok) {
    if (u) await audit(c, u.id, 'auth.login_failed', '', { method: 'password' })
    throw invalidLogin()
  }
  if (u.suspended_at) throw suspended()
  const twoFactor = await signedIn(c, u.id, 'password', remember)
  return c.json(twoFactor ? { twoFactor: true } : { twoFactor: false, user: await meView(u.id) })
})

auth.post('/auth/two-factor', async (c) => {
  const cookie = getCookie(c, COOKIE)
  const expired = () => new ApiError(401, 'unauthenticated', 'Your sign-in expired. Sign in again.')
  if (!cookie) throw expired()
  const [s] = await sql`
    select s.id, s.remember, u.id::text as user_id, u.totp_secret, u.totp_last_step, u.suspended_at
    from sessions s join users u on u.id = s.user_id
    where s.id = ${hash(cookie)} and s.expires_at > now() and ${fromHere(c, cookie)} and not s.two_factor_ok and u.totp_enabled_at is not null`
  if (!s) throw expired()
  const ip = clientIp(c) ?? 'unknown'
  limit(`two-factor:ip:${ip}`, 30, 15 * MINUTE)
  limit(`two-factor:account:${s.user_id}`, 10, 15 * MINUTE)
  if (s.suspended_at) throw suspended()
  const b = await body(c)
  const code = str(b.code, 'code', { max: 32 })
  let method = 'totp'
  const step = /^\d{6}$/.test(code.replace(/\s/g, '')) ? await verifyTotp(await open(new Uint8Array(s.totp_secret)), code, { after: Number(s.totp_last_step) }) : null
  if (step !== null) {
    const [moved] = await sql`update users set totp_last_step = ${step} where id = ${s.user_id} and totp_last_step < ${step} returning id`
    if (!moved) throw bad('That code is not right.', 'code')
  } else {
    const [used] = await sql`update recovery_codes set used_at = now() where user_id = ${s.user_id} and code_hash = ${hash(normalizeRecovery(code))} and used_at is null returning id`
    if (!used) {
      await audit(c, s.user_id, 'auth.two_factor_failed')
      throw bad('That code is not right.', 'code')
    }
    method = 'recovery'
  }
  await sql`update sessions set two_factor_ok = true, expires_at = now() + ${lifetime(s.remember)}::interval where id = ${s.id}`
  await audit(c, s.user_id, 'auth.login', '', { method: `password+${method}` })
  await noteDevice(c, s.user_id)
  return c.json({ twoFactor: false, user: await meView(s.user_id) })
})

const PASSKEY_COOKIE = 'imperium_passkey'

auth.post('/auth/passkey/options', async (c) => {
  limit(`passkey:ip:${clientIp(c) ?? 'unknown'}`, 30, 15 * MINUTE)
  const t = token()
  const options = await authenticationOptions(`login:${hash(t)}`)
  setCookie(c, PASSKEY_COOKIE, t, { httpOnly: true, sameSite: 'Lax', secure: cookieSecure(c), path: '/api/auth/passkey', maxAge: 300 })
  return c.json(options)
})

auth.post('/auth/passkey', async (c) => {
  limit(`passkey:ip:${clientIp(c) ?? 'unknown'}`, 30, 15 * MINUTE)
  const t = getCookie(c, PASSKEY_COOKIE)
  if (!t) throw bad('That passkey request expired. Try again.')
  const b = await body(c)
  const { userId } = await verifyAuthentication(`login:${hash(t)}`, b.response)
  deleteCookie(c, PASSKEY_COOKIE, { path: '/api/auth/passkey' })
  const [u] = await sql`select suspended_at from users where id = ${userId}`
  if (u?.suspended_at) throw suspended()
  await signedIn(c, userId, 'passkey')
  return c.json({ twoFactor: false, user: await meView(userId) })
})

const OAUTH_COOKIE = 'imperium_oauth'

function oauthName(c: Context): OauthName {
  const name = c.req.param('provider') ?? ''
  if (!isOauth(name)) throw notFound('That sign-in method')
  return name
}

const linker = (c: Context) => {
  const a = c.get('auth')
  return a?.via === 'session' && !a.user.suspended ? a.user : undefined
}

const actingAs = (c: Context) => !!c.get('auth')?.staff

auth.get('/auth/oauth/:provider', async (c) => {
  const name = oauthName(c)
  if (actingAs(c)) return c.redirect(await siteLink('/account/connections?error=signed_in_as'))
  limit(`oauth:ip:${clientIp(c) ?? 'unknown'}`, 30, 15 * MINUTE)
  const cfg = await oauthConfig(name)
  const current = linker(c)
  if (!cfg) return c.redirect(await siteLink(`${current ? '/account/connections' : '/login'}?error=oauth_unavailable`))
  if (current && c.req.header('sec-fetch-site') === 'cross-site') return c.redirect(await siteLink('/account/connections?error=oauth_state'))
  const { trip, cookie } = await startTrip(name, current?.id ?? null)
  setCookie(c, OAUTH_COOKIE, cookie, { httpOnly: true, sameSite: 'Lax', secure: cookieSecure(c), path: '/api/auth/oauth', maxAge: OAUTH_MINUTES * 60 })
  return c.redirect(await authorizeUrl(cfg, trip))
})

export async function freeUsername(handle: string) {
  let base = handle.split('@')[0]!.replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 24)
  if (base.length < 2) base = 'player'
  for (let i = 0; i < 8; i++) {
    const candidate = i === 0 ? base : `${base}${Math.floor(1000 + Math.random() * 9000)}`
    const [taken] = await sql`select 1 from users where username = ${candidate}::citext`
    if (!taken) return candidate
  }
  return `${base.slice(0, 20)}${token(6).replace(/[^a-zA-Z0-9]/g, '').slice(0, 6)}`
}

auth.get('/auth/oauth/:provider/callback', async (c) => {
  const name = oauthName(c)
  if (actingAs(c)) {
    deleteCookie(c, OAUTH_COOKIE, { path: '/api/auth/oauth' })
    return c.redirect(await siteLink('/account/connections?error=signed_in_as'))
  }
  const viewer = linker(c)
  let linking = !!viewer
  const back = async (error: string) => c.redirect(await siteLink(linking ? `/account/connections?error=${error}` : `/login?error=${error}`))
  const saved = getCookie(c, OAUTH_COOKIE) ?? ''
  deleteCookie(c, OAUTH_COOKIE, { path: '/api/auth/oauth' })
  const trip = await endTrip(saved, name, c.req.query('state') ?? '')
  if (!trip) return back('oauth_state')
  if (trip.user && trip.user !== viewer?.id) return back('oauth_state')
  const current = trip.user ? viewer : undefined
  linking = !!current
  const code = c.req.query('code')
  if (c.req.query('error') || !code) return back('oauth_denied')
  const cfg = await oauthConfig(name)
  if (!cfg) return back('oauth_unavailable')
  let profile: Profile
  try {
    profile = await redeem(cfg, trip, code)
  } catch {
    return back('oauth_failed')
  }
  const handle = profile.handle.slice(0, 128)
  const [link] = await sql`select l.user_id::text, u.suspended_at from oauth_links l join users u on u.id = l.user_id where l.provider = ${name} and l.subject = ${profile.subject}`
  if (current) {
    if (link) return link.user_id === current.id ? c.redirect(await siteLink(`/account/connections?linked=${name}`)) : back('oauth_taken')
    const [has] = await sql`select 1 from oauth_links where user_id = ${current.id} and provider = ${name}`
    if (has) return back('oauth_already_linked')
    const made = await sql`insert into oauth_links (user_id, provider, subject, handle) values (${current.id}, ${name}, ${profile.subject}, ${handle}) on conflict do nothing returning id`
    if (!made.length) return back('oauth_taken')
    await audit(c, current.id, 'account.connection_added', name, { handle })
    return c.redirect(await siteLink(`/account/connections?linked=${name}`))
  }
  let userId: string
  if (link) {
    if (link.suspended_at) return back('suspended')
    userId = link.user_id
    await sql`update oauth_links set handle = ${handle} where provider = ${name} and subject = ${profile.subject}`
  } else {
    const mail = profile.email?.toLowerCase() ?? null
    const [known] = mail
      ? await sql`select (password_hash is null and email_verified_at is null and not exists (select 1 from oauth_links where user_id = u.id) and not exists (select 1 from passkeys where user_id = u.id)) as invited from users u where email = ${mail}::citext`
      : []
    if (known) return back(known.invited ? 'oauth_invited' : 'oauth_email_taken')
    if ((await registration()) !== 'open') return back('oauth_not_linked')
    if (!mail) return back('oauth_no_email')
    const uname = await freeUsername(profile.handle)
    const made = await sql.begin(async (tx) => {
      const [u] = await tx`insert into users (username, email, name, email_verified_at) values (${uname}, ${mail}, ${profile.handle.split('@')[0]!.slice(0, 64)}, now()) on conflict do nothing returning id::text`
      if (!u) return null
      await tx`insert into oauth_links (user_id, provider, subject, handle) values (${u.id}, ${name}, ${profile.subject}, ${handle})`
      await tx`delete from signups where email = ${mail}::citext`
      return u.id as string
    })
    if (!made) return back('oauth_failed')
    userId = made
    await audit(c, userId, 'account.registered', uname, { method: name })
    emit('user.created', { user: userId, username: uname })
  }
  let twoFactor: boolean
  try {
    twoFactor = await signedIn(c, userId, name)
  } catch (e) {
    if (e instanceof ApiError && e.code === 'sso_required') return back('sso_required')
    throw e
  }
  return c.redirect(await siteLink(twoFactor ? pages.twoFactor : '/'))
})

auth.get('/auth/methods', async (c) => {
  const oauth: OauthName[] = []
  for (const p of oauthNames) if (await oauthConfig(p)) oauth.push(p)
  return c.json({ password: true, passkey: true, oauth, sso: await enterprise.ssoMethods(), registration: await registration(), setup: !isDemo() && (await unclaimed()), captcha: await captchaFor() })
})

async function registration(): Promise<'open' | 'invite' | 'off'> {
  const [row] = await sql`select value from panel_settings where key = 'registration'`
  let v = row?.value
  if (v && typeof v === 'object') v = v.mode
  if (typeof v === 'string' && v.startsWith('"')) {
    try {
      v = JSON.parse(v)
    } catch {}
  }
  return v === 'open' || v === 'invite' ? v : 'off'
}

const closed = () => forbidden('Sign-ups are closed on this panel. Ask an admin for an account.')

type Signup = { username: string; email: string; name: string; passwordHash: string }

async function holdSignup(c: Context, s: Signup) {
  const [there] = await sql`select username::text from users where email = ${s.email}::citext`
  if (there) return void (await send(mails.haveAccount(s.email, there.username, await siteLink('/login'))))
  const t = token()
  await sql`insert into signups (token_hash, username, email, name, password_hash, expires_at) values (${hash(t)}, ${s.username}, ${s.email}, ${s.name}, ${s.passwordHash}, now() + interval '48 hours')`
  await send(mails.verify(s.email, s.username, await siteLink(pages.verify(t)), true))
}

async function confirmSignup(c: Context, t: string, given: unknown) {
  const [s] = await sql`select username::text, email::text, name, password_hash from signups where token_hash = ${hash(t)} and expires_at > now()`
  if (!s) return null
  if (given === undefined) return { needsPassword: true as const, username: s.username as string }
  limit(`signup:${hash(t)}`, 10, 60 * MINUTE)
  if (typeof given !== 'string' || !(await Bun.password.verify(given || ' ', s.password_hash))) throw new ApiError(422, 'wrong_password', 'That is not the password this account was made with. If you did not sign up, ignore the email.', 'password')
  const [clash] = await sql`select 1 from users where username = ${s.username}::citext`
  const uname = clash ? await freeUsername(s.username) : (s.username as string)
  const id = await sql.begin(async (tx) => {
    const gone = await tx`delete from signups where email = ${s.email}::citext returning 1`
    if (!gone.length) return null
    const [u] = await tx`insert into users (username, email, name, password_hash, email_verified_at) values (${uname}, ${s.email}, ${s.name}, ${s.password_hash}, now()) on conflict do nothing returning id::text`
    return (u?.id as string) ?? null
  })
  if (!id) throw conflict('That account already exists. Sign in instead.')
  emit('user.created', { user: id, username: uname })
  await audit(c, id, 'account.registered', uname, { method: 'password' })
  await signedIn(c, id, 'password')
  return { user: await meView(id) }
}

auth.post('/auth/register', async (c) => {
  const mode = await registration()
  if (mode === 'off') throw closed()
  limit(`register:ip:${clientIp(c) ?? 'unknown'}`, 5, 60 * MINUTE)
  const b = await body(c)
  const uname = username(b.username)
  const mail = email(b.email)
  const pw = password(b.password)
  const name = str(b.name, 'name', { max: 64, optional: true }) || uname
  limit(`register:account:${mail}`, 3, 60 * MINUTE)
  await checkCaptcha(c, b.captcha, 'signup')
  const invite = b.invite === undefined || b.invite === null || b.invite === '' ? (mode === 'invite' ? str(b.invite, 'invite') : null) : str(b.invite, 'invite', { max: 256 })
  if (invite) {
    const [ok] = await sql`select 1 from server_invites where token_hash = ${hash(invite)} and email = ${mail}::citext and accepted_at is null and expires_at > now()`
    if (!ok) throw bad('That invite is not valid for this email address, or it expired.', 'invite')
  }
  const pwHash = await Bun.password.hash(pw)
  const [named] = await sql`select 1 from users where username = ${uname}::citext`
  if (named) throw new ApiError(409, 'conflict', 'That username is taken.', 'username')
  if (!invite && (await mailReady())) {
    await later(() => holdSignup(c, { username: uname, email: mail, name, passwordHash: pwHash }))
    return c.json({ confirm: true, email: mail }, 202)
  }
  const [taken] = await sql`select 1 from users where email = ${mail}::citext`
  if (taken) throw conflict('An account with that email already exists. Try signing in or resetting your password.')
  const t = token()
  const made = await sql.begin(async (tx) => {
    const [u] = await tx`insert into users (username, email, name, password_hash, email_verified_at)
      values (${uname}, ${mail}, ${name}, ${pwHash}, ${invite ? new Date() : null})
      on conflict do nothing returning id::text`
    if (!u) throw conflict('That username or email is already in use.')
    const joined = invite ? await claimInvite(tx, invite, { id: u.id, username: uname, email: mail }, 'invite') : null
    if (!joined) await tx`insert into email_tokens (token_hash, user_id, purpose, expires_at) values (${hash(t)}, ${u.id}, 'verify', now() + interval '48 hours')`
    return { id: u.id as string, joined }
  })
  if (!made.joined) await send(mails.verify(mail, uname, await siteLink(pages.verify(t)), true))
  emit('user.created', { user: made.id, username: uname })
  await audit(c, made.id, 'account.registered', uname, { method: 'password', ...(made.joined ? { server: made.joined.shortId } : {}) })
  await startSession(c, made.id)
  return c.json({ twoFactor: false, user: await meView(made.id), ...(made.joined ? { server: { id: made.joined.shortId, name: made.joined.name } } : {}) }, 201)
})

const claimed = () => new ApiError(409, 'setup_closed', 'This panel already has an admin. Sign in instead.')
const wrongCode = () => new ApiError(422, 'setup_code_invalid', 'That setup code is wrong or expired. Make a new one with: bun scripts/imperium.ts setup-code', 'code')

auth.post('/auth/setup', async (c) => {
  const ip = clientIp(c)
  limit(`setup:ip:${ip ?? 'unknown'}`, 10, 15 * MINUTE)
  if (!(await unclaimed())) throw claimed()
  const b = await body(c)
  const code = str(b.code, 'code', { max: 64 })
  if (!codeMatches(code, await setupRow())) throw wrongCode()
  const uname = username(b.username)
  const mail = email(b.email)
  const pwHash = await Bun.password.hash(password(b.password))
  const id = await sql.begin(async (tx) => {
    await claimLock(tx)
    const row = await setupRow(tx, true)
    if (!(await unclaimed(tx))) throw claimed()
    if (!codeMatches(code, row)) throw wrongCode()
    const [u] = await tx`insert into users (username, email, name, password_hash, admin, email_verified_at)
      values (${uname}, ${mail}, ${uname}, ${pwHash}, true, now()) on conflict do nothing returning id::text`
    if (!u) throw conflict('That username or email is already in use.')
    await tx`insert into audit_log (actor_id, action, target, before, after, ip) values (${u.id}, 'users.first_admin', ${uname}, null, ${{ username: uname, email: mail, via: 'setup code' }}, ${ip})`
    return u.id as string
  })
  emit('user.created', { user: id, username: uname })
  await audit(c, id, 'account.registered', uname, { method: 'password', admin: true })
  await startSession(c, id)
  return c.json({ twoFactor: false, user: await meView(id) }, 201)
})

auth.post('/auth/forgot', async (c) => {
  const b = await body(c)
  const mail = email(b.email)
  limit(`forgot:ip:${clientIp(c) ?? 'unknown'}`, 10, 60 * MINUTE)
  limit(`forgot:account:${mail}`, 3, 60 * MINUTE)
  await checkCaptcha(c, b.captcha, 'forgot')
  await later(async () => {
    const [u] = await sql`select id::text, username, email from users where email = ${mail}::citext and suspended_at is null`
    if (!u) return
    const t = await issue(u.id, 'reset')
    await send(mails.reset(u.email, u.username, await siteLink(pages.reset(t))))
    await audit(c, u.id, 'auth.reset_requested')
  })
  return c.json({ ok: true, message: 'If that email belongs to an account, a reset link is on its way.' }, 202)
})

auth.post('/auth/reset', async (c) => {
  limit(`reset:ip:${clientIp(c) ?? 'unknown'}`, 20, 60 * MINUTE)
  const b = await body(c)
  const t = str(b.token, 'token', { max: 256 })
  const pw = password(b.password)
  const signOutOthers = b.signOutOthers === undefined || b.signOutOthers === null ? true : bool(b.signOutOthers, 'signOutOthers')
  const keep = c.get('auth')?.via === 'session' ? (c.get('auth')?.sessionId ?? null) : null
  const pwHash = await Bun.password.hash(pw)
  const userId = await sql.begin(async (tx) => {
    const [row] = await tx`delete from email_tokens where token_hash = ${hash(t)} and purpose = 'reset' returning user_id::text, expires_at > now() as fresh`
    if (!row?.fresh) return null
    await tx`update users set password_hash = ${pwHash}, email_verified_at = coalesce(email_verified_at, now()), updated_at = now() where id = ${row.user_id}`
    await tx`delete from email_tokens where user_id = ${row.user_id}`
    if (signOutOthers) await tx`delete from sessions where user_id = ${row.user_id} and id is distinct from ${keep}`
    return row.user_id as string
  })
  if (!userId) throw bad('That reset link is not valid any more. Ask for a new one.', 'token')
  await audit(c, userId, 'auth.password_reset', '', { signOutOthers })
  return c.body(null, 204)
})

auth.post('/auth/invite', async (c) => {
  limit(`invite:ip:${clientIp(c) ?? 'unknown'}`, 30, 60 * MINUTE)
  const t = str((await body(c)).token, 'token', { max: 256 })
  const [u] = await sql`
    select u.username::text, u.email::text, u.name from email_tokens e join users u on u.id = e.user_id
    where e.token_hash = ${hash(t)} and e.purpose = 'invite' and e.expires_at > now() and u.suspended_at is null`
  if (!u) throw bad('That invite is not valid any more. Ask an admin to send it again.', 'token')
  return c.json({ username: u.username, email: u.email, name: u.name === u.username ? '' : u.name })
})

auth.post('/auth/invite/accept', async (c) => {
  limit(`invite:ip:${clientIp(c) ?? 'unknown'}`, 30, 60 * MINUTE)
  const b = await body(c)
  const t = str(b.token, 'token', { max: 256 })
  const uname = b.username === undefined ? null : username(b.username)
  const name = b.name === undefined ? null : str(b.name, 'name', { max: 64, optional: true })
  const pwHash = await Bun.password.hash(password(b.password))
  const u = await sql.begin(async (tx) => {
    const [row] = await tx`delete from email_tokens where token_hash = ${hash(t)} and purpose = 'invite' returning user_id::text, expires_at > now() as fresh`
    if (!row?.fresh) return null
    if (uname) {
      const [taken] = await tx`select 1 from users where username = ${uname}::citext and id <> ${row.user_id}`
      if (taken) throw new ApiError(409, 'conflict', 'That username is taken.', 'username')
    }
    const [done] = await tx`update users set password_hash = ${pwHash}, email_verified_at = coalesce(email_verified_at, now()), username = coalesce(${uname}::citext, username),
      name = coalesce(nullif(${name}::text, ''), ${uname}::text, name), updated_at = now() where id = ${row.user_id} and suspended_at is null returning id::text, username::text`
    return done ? (done as { id: string; username: string }) : null
  })
  if (!u) throw bad('That invite is not valid any more. Ask an admin to send it again.', 'token')
  await audit(c, u.id, 'account.joined', u.username)
  await signedIn(c, u.id, 'password')
  return c.json({ twoFactor: false, user: await meView(u.id) })
})

auth.post('/auth/verify-email', async (c) => {
  limit(`verify:ip:${clientIp(c) ?? 'unknown'}`, 30, 60 * MINUTE)
  const b = await body(c)
  const t = str(b.token, 'token', { max: 256 })
  const signup = await confirmSignup(c, t, b.password)
  if (signup) return c.json(signup)
  const result = await sql.begin(async (tx) => {
    const [row] = await tx`delete from email_tokens where token_hash = ${hash(t)} and purpose in ('verify', 'change') returning user_id::text, purpose, new_email, expires_at > now() as fresh`
    if (!row?.fresh) return { error: 'invalid' as const }
    if (row.purpose === 'change') {
      const [taken] = await tx`select 1 from users where email = ${row.new_email}::citext and id <> ${row.user_id}`
      if (taken) return { error: 'taken' as const }
      await tx`update users set email = ${row.new_email}, email_verified_at = now(), updated_at = now() where id = ${row.user_id}`
      await tx`delete from email_tokens where user_id = ${row.user_id} and purpose in ('verify', 'reset')`
    } else await tx`update users set email_verified_at = coalesce(email_verified_at, now()) where id = ${row.user_id}`
    return { userId: row.user_id as string, purpose: row.purpose as string, email: row.new_email as string | null }
  })
  if ('error' in result) {
    if (result.error === 'taken') throw conflict('Another account started using that email address. Pick a different one.')
    throw bad('That link is not valid any more. Ask for a new one.', 'token')
  }
  await audit(c, result.userId, result.purpose === 'change' ? 'account.email_changed' : 'account.email_verified', result.email ?? '')
  return c.json(await meView(result.userId))
})

auth.post('/auth/resend-verification', async (c) => {
  const u = me(c)
  limit(`resend-verification:user:${u.id}`, 3, 60 * MINUTE)
  limit(`resend-verification:ip:${clientIp(c) ?? 'unknown'}`, 10, 60 * MINUTE)
  const [row] = await sql`select email::text, email_verified_at is not null as verified from users where id = ${u.id}`
  if (!row || row.verified) return c.body(null, 204)
  const t = await issue(u.id, 'verify')
  const r = await send(mails.verify(row.email, u.username, await siteLink(pages.verify(t))))
  if (!r.sent) throw new ApiError(502, r.code, 'The email could not be sent. Ask an admin to check the mail settings.')
  await audit(c, u.id, 'account.verification_resent')
  return c.body(null, 204)
})

auth.post('/auth/return', async (c) => {
  limit(`return:ip:${clientIp(c) ?? 'unknown'}`, 60, 15 * MINUTE)
  const r = await comeBack(c)
  if (!r) throw new ApiError(401, 'unauthenticated', 'Your own sign-in has ended. Sign in again.')
  await sql`insert into audit_log (actor_id, action, target, ip) values (${r.admin}, 'users.sign_in_as_end', ${r.was ?? ''}, ${clientIp(c)})`
  return c.json(await meView(r.admin))
})

auth.post('/auth/logout', async (c) => {
  const u = me(c)
  const a = c.get('auth')
  if (a?.via === 'session' && a.sessionId) {
    if (a.staff) await sql`delete from sessions where id = (select return_id from sessions where id = ${a.sessionId})`
    await sql`delete from sessions where id = ${a.sessionId}`
    deleteCookie(c, COOKIE, { path: '/' })
    forgetReturn(c)
    if (!a.staff) await audit(c, u.id, 'auth.logout')
  }
  return c.body(null, 204)
})
