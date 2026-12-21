import { timingSafeEqual } from 'node:crypto'
import { open, seal, token } from './crypto'
import { sql } from './db'
import { siteUrl } from './mail'

export const oauthNames = ['discord', 'github', 'google'] as const
export type OauthName = (typeof oauthNames)[number]

export type Profile = { subject: string; handle: string; email: string | null }
type Provider = { authorize: string; token: string; scope: string; profile: (accessToken: string) => Promise<Profile> }

async function getJson(url: string, accessToken: string) {
  const res = await fetch(url, { headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json', 'user-agent': 'Imperium-Panel' }, signal: AbortSignal.timeout(15_000) })
  if (!res.ok) throw new Error(`profile ${res.status}`)
  return (await res.json()) as any
}

export const oauthProviders: Record<OauthName, Provider> = {
  discord: {
    authorize: 'https://discord.com/oauth2/authorize',
    token: 'https://discord.com/api/oauth2/token',
    scope: 'identify email',
    async profile(t) {
      const r = await getJson('https://discord.com/api/users/@me', t)
      return { subject: String(r.id), handle: String(r.username ?? ''), email: r.verified && r.email ? String(r.email) : null }
    },
  },
  github: {
    authorize: 'https://github.com/login/oauth/authorize',
    token: 'https://github.com/login/oauth/access_token',
    scope: 'read:user user:email',
    async profile(t) {
      const r = await getJson('https://api.github.com/user', t)
      let mail: string | null = null
      try {
        const list = (await getJson('https://api.github.com/user/emails', t)) as { email: string; primary: boolean; verified: boolean }[]
        mail = list.find((e) => e.primary && e.verified)?.email ?? null
      } catch {}
      return { subject: String(r.id), handle: String(r.login ?? ''), email: mail }
    },
  },
  google: {
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    scope: 'openid email profile',
    async profile(t) {
      const r = await getJson('https://openidconnect.googleapis.com/v1/userinfo', t)
      return { subject: String(r.sub), handle: String(r.email ?? r.name ?? ''), email: r.email_verified && r.email ? String(r.email) : null }
    },
  },
}

export const isOauth = (v: string): v is OauthName => (oauthNames as readonly string[]).includes(v)

export type OauthConfig = { clientId: string; secret: string }

export async function oauthConfig(provider: OauthName): Promise<OauthConfig | null> {
  const [row] = await sql`select value from panel_settings where key = 'oauth'`
  let all = row?.value
  if (typeof all === 'string') {
    try {
      all = JSON.parse(all)
    } catch {
      all = null
    }
  }
  const v = all && typeof all === 'object' && Object.hasOwn(all, provider) ? all[provider] : undefined
  if (v?.clientId && v?.secret_enc) {
    if (v.enabled === false) return null
    try {
      return { clientId: String(v.clientId), secret: await open(new Uint8Array(Buffer.from(String(v.secret_enc), 'base64'))) }
    } catch {
      return null
    }
  }
  if (v?.clientId && v.enabled === false) return null
  const P = provider.toUpperCase()
  const id = process.env[`${P}_CLIENT_ID`]
  const secret = process.env[`${P}_CLIENT_SECRET`]
  return id && secret ? { clientId: id, secret } : null
}

export const apiUrl = async () => (process.env.API_URL ?? (await siteUrl())).replace(/\/+$/, '')

export const callbackUrl = async (provider: OauthName) => `${await apiUrl()}/api/auth/oauth/${provider}/callback`

export const challengeOf = (verifier: string) => new Bun.CryptoHasher('sha256').update(verifier).digest('base64url')

export const OAUTH_MINUTES = 10

type Trip = { provider: OauthName; state: string; verifier: string; user: string | null; until: number }

export async function startTrip(provider: OauthName, user: string | null, now = Date.now()) {
  const trip: Trip = { provider, state: token(24), verifier: token(48), user, until: now + OAUTH_MINUTES * 60_000 }
  return { trip, cookie: Buffer.from(await seal(JSON.stringify(trip))).toString('base64url') }
}

function same(a: string, b: string) {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

export async function endTrip(cookie: string, provider: OauthName, state: string, now = Date.now()): Promise<Trip | null> {
  if (!cookie || !state) return null
  try {
    const t = JSON.parse(await open(new Uint8Array(Buffer.from(cookie, 'base64url')))) as Trip
    return t.provider === provider && t.until > now && same(t.state, state) ? t : null
  } catch {
    return null
  }
}

export async function authorizeUrl(cfg: OauthConfig, trip: Trip) {
  const p = oauthProviders[trip.provider]
  const q = new URLSearchParams({ client_id: cfg.clientId, redirect_uri: await callbackUrl(trip.provider), response_type: 'code', scope: p.scope, state: trip.state, code_challenge: challengeOf(trip.verifier), code_challenge_method: 'S256' })
  if (trip.provider === 'google') q.set('prompt', 'select_account')
  return `${p.authorize}?${q}`
}

export async function redeem(cfg: OauthConfig, trip: Trip, code: string): Promise<Profile> {
  const p = oauthProviders[trip.provider]
  const res = await fetch(p.token, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'user-agent': 'Imperium-Panel' },
    body: new URLSearchParams({ client_id: cfg.clientId, client_secret: cfg.secret, code, grant_type: 'authorization_code', redirect_uri: await callbackUrl(trip.provider), code_verifier: trip.verifier }),
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok) throw new Error(`token ${res.status}`)
  const t = (await res.json()) as { access_token?: string }
  if (!t.access_token) throw new Error('no access token')
  const profile = await p.profile(t.access_token)
  if (!profile.subject || profile.subject === 'undefined') throw new Error('no subject')
  return profile
}
