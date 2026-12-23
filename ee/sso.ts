import { Hono, type Context } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import type { SsoSettings } from '../contract/types'
import { admin as requireAdmin, cookieSecure } from '../src/lib/auth'
import { hash, token } from '../src/lib/crypto'
import { sql, type Sql } from '../src/lib/db'
import { ApiError, bad, body } from '../src/lib/http'
import { enterpriseRequired, features, hasFeature } from '../src/lib/license'
import { pages, siteLink } from '../src/lib/mail'
import { apiUrl } from '../src/lib/oauth'
import { invited } from '../src/lib/people-list'
import { clientIp, limit } from '../src/lib/ratelimit'
import { log } from '../src/lib/servers'
import { setting, settingView, updateSettings } from '../src/lib/settings'
import { audit } from '../src/routes/admin/common'
import { freeUsername, signedIn } from '../src/routes/auth'
import { authorizeUrl, forgetDiscovery, redeem, type OidcConfig } from './oidc'
import { certOk, saml, samlProfile, type SamlConfig } from './saml'

export const sso = new Hono()

type Provider = 'oidc' | 'saml'
type Profile = { subject: string; email: string | null; emailVerified: boolean | null; name: string; handle: string }
type Config = { oidc: OidcConfig; saml: SamlConfig }

const COOKIE = 'imperium_sso'
const MINUTE = 60_000
async function callbacks() {
  const base = await apiUrl()
  return { oidc: `${base}/api/auth/sso/oidc/callback`, saml: `${base}/api/auth/sso/saml/callback`, metadata: `${base}/api/auth/sso/saml/metadata` }
}
const label = (p: Provider, name: string) => name || (p === 'oidc' ? 'single sign-on' : 'SAML single sign-on')

const secure = (u: string) => {
  try {
    const x = new URL(u)
    return x.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(x.hostname)
  } catch {
    return false
  }
}

const config = (db: Sql = sql) => setting<Config>('sso', db)

async function live(p: Provider): Promise<OidcConfig | SamlConfig | null> {
  if (!(await hasFeature(p))) return null
  const cfg = (await config())[p]
  return cfg.enabled ? cfg : null
}

async function anyLicensed() {
  const f = await features()
  if (!f.includes('oidc') && !f.includes('saml')) throw new ApiError(402, 'enterprise_required', 'Single sign-on is part of Imperium Enterprise. Add a license under Admin, License to turn it on.')
  return f
}

async function settingsView(): Promise<SsoSettings> {
  const v = await settingView<Omit<SsoSettings, 'callbacks'>>('sso')
  const fix = <T extends { defaultRole: unknown }>(x: T) => ({ ...x, defaultRole: (x.defaultRole as string) || null })
  return { oidc: fix(v.oidc), saml: fix(v.saml), callbacks: await callbacks() } as SsoSettings
}

sso.get('/admin/sso', async (c) => {
  await anyLicensed()
  return c.json(await settingsView())
})

sso.put('/admin/sso', async (c) => {
  const user = requireAdmin(c)
  const f = await anyLicensed()
  const b = await body(c)
  for (const k of Object.keys(b)) {
    if (k !== 'oidc' && k !== 'saml') throw bad(`${k} is not a sign-in setting.`, k)
    if (!f.includes(k)) throw enterpriseRequired(k)
  }
  if (!Object.keys(b).length) throw bad('Send oidc or saml settings to change.')
  for (const k of ['oidc', 'saml'] as const) {
    const part = b[k] as Record<string, unknown> | undefined
    if (part && typeof part === 'object' && part.defaultRole === null) part.defaultRole = ''
  }
  const unprefix = (e: unknown) => (e instanceof ApiError && e.field?.startsWith('sso.') ? new ApiError(e.status, e.code, e.message.replaceAll(e.field, e.field.slice(4)), e.field.slice(4)) : e)
  await sql.begin(async (tx) => {
    const r = await updateSettings({ sso: b }, user.id, tx, true).catch((e) => {
      throw unprefix(e)
    })
    const next = await config(tx)
    for (const p of ['oidc', 'saml'] as const) {
      const cfg = next[p]
      if (cfg.defaultRole) {
        if (!/^\d{1,18}$/.test(cfg.defaultRole)) throw bad('defaultRole must be a role id.', `${p}.defaultRole`)
        const [role] = await tx`select 1 from admin_roles where id = ${cfg.defaultRole}`
        if (!role) throw bad('That default role was not found.', `${p}.defaultRole`)
      }
      if (!cfg.enabled) continue
      if (p === 'oidc') {
        const o = cfg as OidcConfig
        if (!o.issuer) throw bad('Add the issuer URL before turning OIDC on.', 'oidc.issuer')
        if (!o.clientId) throw bad('Add the client ID before turning OIDC on.', 'oidc.clientId')
        if (!o.secret) throw bad('Add the client secret before turning OIDC on.', 'oidc.secret')
        if (o.scopes && !o.scopes.split(/\s+/).includes('openid')) throw bad('scopes must include openid.', 'oidc.scopes')
        if (!secure(o.issuer)) throw bad('The issuer must use https.', 'oidc.issuer')
      } else {
        const s = cfg as SamlConfig
        if (!s.entryPoint) throw bad('Add the identity provider sign-in URL before turning SAML on.', 'saml.entryPoint')
        if (!secure(s.entryPoint)) throw bad('The identity provider sign-in URL must use https.', 'saml.entryPoint')
        if (!certOk(s.idpCert)) throw bad('Paste the identity provider signing certificate (PEM or base64) before turning SAML on.', 'saml.idpCert')
      }
    }
    await audit(c, 'settings.sso', Object.keys(b).join(', '), r.before, r.after, tx)
  })
  forgetDiscovery()
  return c.json(await settingsView())
})

function provider(c: Context): Provider {
  const p = c.req.param('provider')
  if (p !== 'oidc' && p !== 'saml') throw new ApiError(404, 'not_found', 'That sign-in method was not found.')
  return p
}

const toLogin = async (c: Context, error: string) => c.redirect(await siteLink(`/login?error=${error}`), 303)

sso.get('/auth/sso/saml/metadata', async (c) => {
  if (!(await hasFeature('saml'))) throw enterpriseRequired('saml')
  const cfg = (await config()).saml
  const xml = saml(cfg, await apiUrl()).generateServiceProviderMetadata(null, null)
  return c.body(xml, 200, { 'content-type': 'application/samlmetadata+xml; charset=utf-8' })
})

sso.get('/auth/sso/:provider', async (c) => {
  const p = provider(c)
  limit(`sso:ip:${clientIp(c) ?? 'unknown'}`, 30, 15 * MINUTE)
  const cfg = await live(p)
  if (!cfg) return toLogin(c, 'sso_unavailable')
  const hint = c.req.query('email')?.slice(0, 254)
  try {
    if (p === 'oidc') {
      const state = token(24)
      const nonce = token(24)
      const verifier = token(48)
      await sql`insert into sso_requests (id, provider, value, expires_at) values (${`oidc:${hash(state)}`}, 'oidc', ${JSON.stringify({ nonce, verifier })}, now() + interval '10 minutes')`
      setCookie(c, COOKIE, state, { httpOnly: true, sameSite: 'Lax', secure: cookieSecure(c), path: '/api/auth/sso', maxAge: 600 })
      return c.redirect(await authorizeUrl(cfg as OidcConfig, (await callbacks()).oidc, { state, nonce, verifier, loginHint: hint }))
    }
    return c.redirect(await saml(cfg as SamlConfig, await apiUrl()).getAuthorizeUrlAsync('', undefined, {}))
  } catch {
    return toLogin(c, 'sso_failed')
  }
})

async function oidcCallback(c: Context) {
  const cfg = (await live('oidc')) as OidcConfig | null
  const saved = getCookie(c, COOKIE) ?? ''
  deleteCookie(c, COOKIE, { path: '/api/auth/sso' })
  const state = c.req.query('state') ?? ''
  if (!state || saved !== state) return toLogin(c, 'sso_state')
  const [req] = await sql`delete from sso_requests where id = ${`oidc:${hash(state)}`} and provider = 'oidc' returning value, expires_at > now() as fresh`
  if (!req?.fresh) return toLogin(c, 'sso_state')
  if (!cfg) return toLogin(c, 'sso_unavailable')
  if (c.req.query('error')) return toLogin(c, 'sso_denied')
  const code = c.req.query('code')
  if (!code) return toLogin(c, 'sso_denied')
  const { nonce, verifier } = JSON.parse(req.value) as { nonce: string; verifier: string }
  let profile: Profile
  try {
    profile = await redeem(cfg, (await callbacks()).oidc, code, verifier, nonce)
  } catch {
    return toLogin(c, 'sso_failed')
  }
  return finish(c, 'oidc', cfg, profile)
}

sso.get('/auth/sso/:provider/callback', async (c) => {
  const p = provider(c)
  limit(`sso:ip:${clientIp(c) ?? 'unknown'}`, 30, 15 * MINUTE)
  if (p === 'saml') return toLogin(c, 'sso_failed')
  return oidcCallback(c)
})

sso.post('/auth/sso/:provider/callback', async (c) => {
  const p = provider(c)
  limit(`sso:ip:${clientIp(c) ?? 'unknown'}`, 30, 15 * MINUTE)
  if (p !== 'saml') throw new ApiError(404, 'not_found', 'That sign-in method was not found.')
  const cfg = (await live('saml')) as SamlConfig | null
  if (!cfg) return toLogin(c, 'sso_unavailable')
  const form = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>)
  const response = typeof form.SAMLResponse === 'string' ? form.SAMLResponse : ''
  if (!response || response.length > 1_000_000 || weakSaml(response)) return toLogin(c, 'sso_failed')
  let profile: Profile
  try {
    const r = await saml(cfg, await apiUrl()).validatePostResponseAsync({ SAMLResponse: response })
    if (!r.profile || r.loggedOut) return toLogin(c, 'sso_failed')
    profile = samlProfile(r.profile as unknown as Record<string, unknown>)
    if (!profile.subject) return toLogin(c, 'sso_failed')
  } catch {
    return toLogin(c, 'sso_failed')
  }
  return finish(c, 'saml', cfg, profile)
})

const WEAK = ['xmldsig#rsa-sha1', 'xmldsig#dsa-sha1', 'xmldsig#hmac-sha1', 'xmldsig#sha1']

function weakSaml(b64: string) {
  const xml = Buffer.from(b64, 'base64').toString('utf8')
  return WEAK.some((w) => xml.includes(w))
}

const record = (c: Context, userId: string, event: string, subject: string, properties: Record<string, unknown>) =>
  log({ server: null, user: { id: userId } }, event, subject, properties, clientIp(c) ?? undefined)

async function finish(c: Context, p: Provider, cfg: OidcConfig | SamlConfig, profile: Profile) {
  const email = profile.email?.trim().toLowerCase() ?? ''
  const domain = email.includes('@') ? email.split('@').pop()! : ''
  if (!email || !domain) return toLogin(c, 'sso_no_email')
  if (cfg.allowedDomains.length) {
    if (!cfg.allowedDomains.includes(domain)) return toLogin(c, 'sso_domain')
    if (profile.emailVerified === false) return toLogin(c, 'sso_unverified')
  } else if (profile.emailVerified !== true) return toLogin(c, 'sso_unverified')
  const subject = profile.subject.slice(0, 512)
  const [link] = await sql`select l.user_id::text, u.suspended_at from sso_links l join users u on u.id = l.user_id where l.provider = ${p} and l.subject = ${subject}`
  let userId: string
  if (link) {
    if (link.suspended_at) return toLogin(c, 'suspended')
    userId = link.user_id
  } else {
    const [found] = await sql`select id::text, suspended_at, admin, (email_verified_at is not null or ${invited()}) as sure from users u where email = ${email}::citext`
    if (found) {
      if (found.suspended_at) return toLogin(c, 'suspended')
      if (found.admin || !found.sure || !cfg.allowedDomains.includes(domain) || profile.emailVerified !== true) return toLogin(c, 'sso_email_taken')
      userId = found.id
      await sql`update users set email_verified_at = coalesce(email_verified_at, now()) where id = ${userId}`
      await sql`insert into sso_links (user_id, provider, subject) values (${userId}, ${p}, ${subject}) on conflict do nothing`
      await record(c, userId, 'account.connection_added', p, { via: 'sso' })
    } else {
      const uname = await freeUsername(profile.handle || email)
      const role = cfg.defaultRole && /^\d{1,18}$/.test(cfg.defaultRole) ? cfg.defaultRole : null
      userId = await sql.begin(async (tx) => {
        const [r] = role ? await tx`select id from admin_roles where id = ${role}` : []
        const [u] = await tx`insert into users (username, email, name, email_verified_at, admin_role_id) values (${uname}, ${email}, ${(profile.name || uname).slice(0, 64)}, now(), ${r ? role : null}) returning id::text`
        await tx`insert into sso_links (user_id, provider, subject) values (${u.id}, ${p}, ${subject})`
        return u.id as string
      })
      await record(c, userId, 'account.registered', uname, { method: `sso:${p}` })
    }
  }
  await sql`update sso_links set used_at = now() where provider = ${p} and subject = ${subject}`
  const twoFactor = await signedIn(c, userId, `sso:${p}`)
  return c.redirect(await siteLink(twoFactor ? pages.twoFactor : '/'), 303)
}

export async function loginBlocked(userId: string, method: string) {
  if (method.startsWith('sso:')) return null
  const [u] = await sql`select email::text, admin from users where id = ${userId}`
  if (!u || u.admin) return null
  const domain = String(u.email).split('@').pop()!.toLowerCase()
  const f = await features()
  const cfg = await config()
  for (const p of ['saml', 'oidc'] as const) {
    const x = cfg[p]
    if (f.includes(p) && x.enabled && x.requireFor.includes(domain)) return label(p, x.name)
  }
  return null
}

export async function ssoMethods() {
  const f = await features()
  if (!f.includes('oidc') && !f.includes('saml')) return []
  const cfg = await config()
  const out: { id: Provider; name: string }[] = []
  for (const p of ['oidc', 'saml'] as const) if (f.includes(p) && cfg[p].enabled) out.push({ id: p, name: label(p, cfg[p].name) })
  return out
}
