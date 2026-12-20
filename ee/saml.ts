import { SAML, ValidateInResponseTo, type CacheProvider } from '@node-saml/node-saml'
import { sql } from '../src/lib/db'

export type SamlConfig = { enabled: boolean; name: string; entryPoint: string; idpIssuer: string; idpCert: string; spEntityId: string; allowedDomains: string[]; requireFor: string[]; defaultRole: string }

const WINDOW_MS = 10 * 60_000

const cache: CacheProvider = {
  async saveAsync(key, value) {
    await sql`insert into sso_requests (id, provider, value, expires_at) values (${`saml:${key}`}, 'saml', ${value}, now() + interval '10 minutes')
      on conflict (id) do update set value = excluded.value, expires_at = excluded.expires_at`
    return { value, createdAt: Date.now() }
  },
  async getAsync(key) {
    const [r] = await sql`select value from sso_requests where id = ${`saml:${key}`} and expires_at > now()`
    return r?.value ?? null
  },
  async removeAsync(key) {
    if (!key) return null
    const [r] = await sql`delete from sso_requests where id = ${`saml:${key}`} returning value`
    return r?.value ?? null
  },
}

export function pem(cert: string) {
  const body = cert.replace(/-----(BEGIN|END) CERTIFICATE-----/g, '').replace(/\s+/g, '')
  return body
}

export const certOk = (cert: string) => {
  const body = pem(cert)
  return body.length > 100 && /^[A-Za-z0-9+/]+=*$/.test(body)
}

export function saml(cfg: SamlConfig, api: string) {
  const entity = cfg.spEntityId || `${api}/api/auth/sso/saml/metadata`
  return new SAML({
    callbackUrl: `${api}/api/auth/sso/saml/callback`,
    entryPoint: cfg.entryPoint || 'https://idp.invalid/',
    issuer: entity,
    audience: entity,
    idpCert: pem(cfg.idpCert) || 'unset',
    ...(cfg.idpIssuer ? { idpIssuer: cfg.idpIssuer } : {}),
    wantAssertionsSigned: true,
    wantAuthnResponseSigned: false,
    validateInResponseTo: ValidateInResponseTo.always,
    requestIdExpirationPeriodMs: WINDOW_MS,
    cacheProvider: cache,
    identifierFormat: 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress',
    disableRequestedAuthnContext: true,
    acceptedClockSkewMs: 60_000,
  })
}

const EMAIL_CLAIMS = ['email', 'mail', 'emailAddress', 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress', 'urn:oid:0.9.2342.19200300.100.1.3']
const NAME_CLAIMS = ['displayName', 'name', 'http://schemas.microsoft.com/identity/claims/displayname', 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name']

export function samlProfile(p: Record<string, unknown>) {
  const first = (keys: string[]) => {
    for (const k of keys) {
      const v = p[k]
      const s = Array.isArray(v) ? v[0] : v
      if (typeof s === 'string' && s.trim()) return s.trim()
    }
    return ''
  }
  const nameID = typeof p.nameID === 'string' ? p.nameID : ''
  const email = first(EMAIL_CLAIMS) || (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(nameID) ? nameID : '')
  const name = first(NAME_CLAIMS)
  return { subject: nameID, email: email || null, emailVerified: true, name, handle: email || name }
}
