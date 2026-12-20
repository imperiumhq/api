import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose'

export type OidcConfig = { enabled: boolean; name: string; issuer: string; clientId: string; secret: string | null; scopes: string; allowedDomains: string[]; requireFor: string[]; defaultRole: string }
type Discovery = { issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string; token_endpoint_auth_methods_supported?: string[] }

const TTL = 10 * 60_000
const ALGS = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512', 'EdDSA']
const discovered = new Map<string, { at: number; doc: Discovery }>()
const keySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>()

export class OidcError extends Error {}

export async function discover(issuer: string): Promise<Discovery> {
  const base = issuer.replace(/\/+$/, '')
  const hit = discovered.get(base)
  if (hit && Date.now() - hit.at < TTL) return hit.doc
  let res: Response
  try {
    res = await fetch(`${base}/.well-known/openid-configuration`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000) })
  } catch {
    throw new OidcError('discovery unreachable')
  }
  if (!res.ok) throw new OidcError(`discovery ${res.status}`)
  const doc = (await res.json()) as Discovery
  if (!doc?.authorization_endpoint || !doc.token_endpoint || !doc.jwks_uri || !doc.issuer) throw new OidcError('discovery incomplete')
  if (doc.issuer.replace(/\/+$/, '') !== base) throw new OidcError('discovery issuer mismatch')
  discovered.set(base, { at: Date.now(), doc })
  return doc
}

export function forgetDiscovery() {
  discovered.clear()
  keySets.clear()
}

const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url')

export async function challenge(verifier: string) {
  return b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))))
}

export async function authorizeUrl(cfg: OidcConfig, redirectUri: string, p: { state: string; nonce: string; verifier: string; loginHint?: string }) {
  const doc = await discover(cfg.issuer)
  const q = new URLSearchParams({
    client_id: cfg.clientId,
    response_type: 'code',
    scope: cfg.scopes || 'openid email profile',
    redirect_uri: redirectUri,
    state: p.state,
    nonce: p.nonce,
    code_challenge: await challenge(p.verifier),
    code_challenge_method: 'S256',
  })
  if (p.loginHint) q.set('login_hint', p.loginHint)
  return `${doc.authorization_endpoint}${doc.authorization_endpoint.includes('?') ? '&' : '?'}${q}`
}

export type OidcProfile = { subject: string; email: string | null; emailVerified: boolean | null; name: string; handle: string }

export async function redeem(cfg: OidcConfig, redirectUri: string, code: string, verifier: string, nonce: string): Promise<OidcProfile> {
  const doc = await discover(cfg.issuer)
  const methods = doc.token_endpoint_auth_methods_supported
  const post = !!methods && !methods.includes('client_secret_basic') && methods.includes('client_secret_post')
  const form = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier })
  const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }
  if (post) {
    form.set('client_id', cfg.clientId)
    form.set('client_secret', cfg.secret ?? '')
  } else headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(cfg.clientId)}:${encodeURIComponent(cfg.secret ?? '')}`).toString('base64')}`
  let res: Response
  try {
    res = await fetch(doc.token_endpoint, { method: 'POST', headers, body: form, signal: AbortSignal.timeout(15_000) })
  } catch {
    throw new OidcError('token endpoint unreachable')
  }
  if (!res.ok) throw new OidcError(`token ${res.status}`)
  const t = (await res.json().catch(() => null)) as { id_token?: string } | null
  if (!t?.id_token) throw new OidcError('no id_token')
  let keys = keySets.get(doc.jwks_uri)
  if (!keys) keySets.set(doc.jwks_uri, (keys = createRemoteJWKSet(new URL(doc.jwks_uri))))
  let claims: JWTPayload
  try {
    claims = (await jwtVerify(t.id_token, keys, { issuer: doc.issuer, audience: cfg.clientId, clockTolerance: 60, algorithms: ALGS, requiredClaims: ['exp', 'iat', 'sub'] })).payload
  } catch {
    throw new OidcError('id_token rejected')
  }
  if (claims.nonce !== nonce) throw new OidcError('nonce mismatch')
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
  if ((aud.length > 1 || claims.azp !== undefined) && claims.azp !== cfg.clientId) throw new OidcError('azp mismatch')
  if (!claims.sub) throw new OidcError('no subject')
  const email = typeof claims.email === 'string' ? claims.email : null
  const verified = claims.email_verified === true || claims.email_verified === 'true' ? true : claims.email_verified === false || claims.email_verified === 'false' ? false : null
  const name = typeof claims.name === 'string' ? claims.name : ''
  const handle = typeof claims.preferred_username === 'string' ? claims.preferred_username : (email ?? name)
  return { subject: String(claims.sub), email, emailVerified: verified, name, handle }
}
