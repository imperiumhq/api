import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { SignedXml } from 'xml-crypto'
import { sql } from '../src/lib/db'
import { resetLimits } from '../src/lib/ratelimit'
import { api, app, signIn, user } from './helpers'
import { install } from './licensing'

const rsa = await generateKeyPair('RS256')
const jwk = { ...(await exportJWK(rsa.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }
const codes = new Map<string, { nonce: string; challenge: string; claims: Record<string, unknown> }>()
const seen: { auth: string | null; verifier: string | null }[] = []

const idp: ReturnType<typeof Bun.serve> = Bun.serve({
  port: 0,
  async fetch(req): Promise<Response> {
    const u = new URL(req.url)
    const base: string = `http://127.0.0.1:${idp.port}`
    if (u.pathname === '/.well-known/openid-configuration') return Response.json({ issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, jwks_uri: `${base}/jwks` })
    if (u.pathname === '/jwks') return Response.json({ keys: [jwk] })
    if (u.pathname === '/token' && req.method === 'POST') {
      const form = new URLSearchParams(await req.text())
      seen.push({ auth: req.headers.get('authorization'), verifier: form.get('code_verifier') })
      if (req.headers.get('authorization') !== `Basic ${Buffer.from('panel-client:top-secret').toString('base64')}`) return Response.json({ error: 'invalid_client' }, { status: 401 })
      const c = codes.get(form.get('code') ?? '')
      if (!c) return Response.json({ error: 'invalid_grant' }, { status: 400 })
      const digest = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(form.get('code_verifier') ?? ''))).toString('base64url')
      if (digest !== c.challenge) return Response.json({ error: 'invalid_grant', error_description: 'pkce' }, { status: 400 })
      codes.delete(form.get('code')!)
      const idToken = await new SignJWT({ nonce: c.nonce, ...c.claims })
        .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setIssuer(String(c.claims.iss ?? base))
        .setAudience((c.claims.aud as string | string[]) ?? 'panel-client')
        .setSubject(String(c.claims.sub ?? 'sub-1'))
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(rsa.privateKey)
      return Response.json({ access_token: 'at', token_type: 'Bearer', id_token: idToken })
    }
    return new Response('no', { status: 404 })
  },
})
const issuer = `http://127.0.0.1:${idp.port}`

const dir = mkdtempSync(join(tmpdir(), 'imperium-saml-'))
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=idp.test', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')], { stdio: 'ignore' })
const samlKey = readFileSync(join(dir, 'key.pem'), 'utf8')
const samlCert = readFileSync(join(dir, 'cert.pem'), 'utf8')
rmSync(dir, { recursive: true, force: true })

afterAll(() => idp.stop(true))

beforeEach(() => {
  resetLimits()
  codes.clear()
  seen.length = 0
})

async function boss() {
  const u = await user({ username: 'boss', admin: true, password: 'boss password' })
  return { ...u, cookie: await signIn(u.id) }
}

const cookieOf = (h: Headers, name: string) => h.getSetCookie().find((l) => l.startsWith(`${name}=`))?.split(';')[0]

async function raw(method: string, path: string, opts: { cookie?: string; form?: Record<string, string> } = {}) {
  return app.request(`/api${path}`, {
    method,
    headers: { ...(opts.cookie ? { cookie: opts.cookie } : {}), ...(opts.form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
    body: opts.form ? new URLSearchParams(opts.form).toString() : undefined,
    redirect: 'manual',
  })
}

async function setupOidc(extra: Record<string, unknown> = {}) {
  await install()
  const a = await boss()
  const r = await api('PUT', '/admin/sso', { cookie: a.cookie, body: { oidc: { enabled: true, name: 'Acme SSO', issuer, clientId: 'panel-client', secret: 'top-secret', allowedDomains: ['acme.test'], ...extra } } })
  expect(r.status).toBe(200)
  return a
}

async function oidcLogin(claims: Record<string, unknown>) {
  const start = await raw('GET', '/auth/sso/oidc')
  expect(start.status).toBe(302)
  const to = new URL(start.headers.get('location')!)
  expect(to.origin + to.pathname).toBe(`${issuer}/authorize`)
  expect(to.searchParams.get('code_challenge_method')).toBe('S256')
  expect(to.searchParams.get('redirect_uri')).toBe('http://localhost:5191/api/auth/sso/oidc/callback')
  const state = to.searchParams.get('state')!
  const code = `code-${Math.random()}`
  codes.set(code, { nonce: to.searchParams.get('nonce')!, challenge: to.searchParams.get('code_challenge')!, claims })
  const back = await raw('GET', `/auth/sso/oidc/callback?code=${code}&state=${state}`, { cookie: cookieOf(start.headers, 'imperium_sso') })
  return { res: back, location: back.headers.get('location') ?? '', session: cookieOf(back.headers, 'imperium_session') }
}

describe('SSO settings', () => {
  test('need oidc or saml on the license', async () => {
    const a = await boss()
    await install({ features: ['audit'] })
    expect((await api('GET', '/admin/sso', { cookie: a.cookie })).status).toBe(402)
    await install({ features: ['oidc'] })
    expect((await api('GET', '/admin/sso', { cookie: a.cookie })).status).toBe(200)
    const saml = await api('PUT', '/admin/sso', { cookie: a.cookie, body: { saml: { enabled: false } } })
    expect(saml.status).toBe(402)
  })

  test('keep the secret sealed and check what is needed before turning on', async () => {
    await install()
    const a = await boss()
    const missing = await api('PUT', '/admin/sso', { cookie: a.cookie, body: { oidc: { enabled: true, issuer, clientId: 'x' } } })
    expect(missing.status).toBe(422)
    expect(missing.data.error.field).toBe('oidc.secret')
    const r = await api('PUT', '/admin/sso', { cookie: a.cookie, body: { oidc: { enabled: true, issuer, clientId: 'panel-client', secret: 'top-secret', allowedDomains: ['ACME.test', '@acme.test'] } } })
    expect(r.data.oidc).toMatchObject({ enabled: true, clientId: 'panel-client', secret: { set: true }, allowedDomains: ['acme.test'], defaultRole: null })
    expect(r.data.callbacks.oidc).toBe('http://localhost:5191/api/auth/sso/oidc/callback')
    expect(JSON.stringify(r.data)).not.toContain('top-secret')
    const [row] = await sql`select value::text as v from panel_settings where key = 'sso'`
    expect(row.v).not.toContain('top-secret')
    expect(JSON.stringify((await sql`select after from audit_log where action = 'settings.sso'`)[0])).not.toContain('top-secret')
    const domain = await api('PUT', '/admin/sso', { cookie: a.cookie, body: { oidc: { allowedDomains: ['not a domain'] } } })
    expect(domain.data.error.field).toBe('oidc.allowedDomains')
    const role = await api('PUT', '/admin/sso', { cookie: a.cookie, body: { oidc: { defaultRole: '999' } } })
    expect(role.data.error.field).toBe('oidc.defaultRole')
    expect((await api('GET', '/admin/settings', { cookie: a.cookie })).data.sso).toBeUndefined()
    expect((await api('PUT', '/admin/settings', { cookie: a.cookie, body: { sso: {} } })).status).toBe(422)
  })
})

describe('OIDC sign-in', () => {
  test('creates the user just in time with the default role and signs them in', async () => {
    const a = await boss()
    const role = await api('POST', '/admin/roles', { cookie: a.cookie, body: { name: 'Support', permissions: ['admin.users'] } })
    await sql`delete from users where id = ${a.id}`
    await setupOidc({ defaultRole: role.data.id })
    const r = await oidcLogin({ sub: 'okta-1', email: 'jo@acme.test', email_verified: true, name: 'Jo Doe', preferred_username: 'jo' })
    expect(r.res.status).toBe(303)
    expect(r.location).toBe('http://localhost:5191/#/')
    expect(seen[0]!.verifier).toBeTruthy()
    const me = await api('GET', '/me', { cookie: r.session })
    expect(me.data).toMatchObject({ email: 'jo@acme.test', name: 'Jo Doe', emailVerified: true, adminRole: { name: 'Support' } })
    const again = await oidcLogin({ sub: 'okta-1', email: 'jo@acme.test', email_verified: true })
    expect(again.location).toBe('http://localhost:5191/#/')
    expect((await sql`select count(*)::int as n from users where email = 'jo@acme.test'`)[0].n).toBe(1)
  })

  test('links an existing account by verified email', async () => {
    await setupOidc()
    const u = await user({ username: 'sam' })
    await sql`update users set email = 'sam@acme.test' where id = ${u.id}`
    const r = await oidcLogin({ sub: 'okta-2', email: 'SAM@acme.test', email_verified: true })
    expect((await api('GET', '/me', { cookie: r.session })).data.id).toBe(u.id)
    expect((await sql`select provider, subject from sso_links where user_id = ${u.id}`)[0]).toEqual({ provider: 'oidc', subject: 'okta-2' })
  })

  test('does not link an account whose address was never confirmed, but does link an invited one', async () => {
    await setupOidc()
    const u = await user({ username: 'sam', password: 'known to someone' })
    await sql`update users set email = 'sam@acme.test', email_verified_at = null where id = ${u.id}`
    expect((await oidcLogin({ sub: 'okta-3', email: 'sam@acme.test', email_verified: true })).location).toContain('error=sso_email_taken')
    expect(await sql`select 1 from sso_links`).toHaveLength(0)
    await sql`update users set password_hash = null where id = ${u.id}`
    const r = await oidcLogin({ sub: 'okta-3', email: 'sam@acme.test', email_verified: true })
    expect((await api('GET', '/me', { cookie: r.session })).data).toMatchObject({ id: u.id, emailVerified: true })
  })

  test('refuses other domains, unverified email, wrong nonce, wrong audience and suspended users', async () => {
    await setupOidc()
    expect((await oidcLogin({ email: 'eve@evil.test', email_verified: true })).location).toContain('error=sso_domain')
    expect((await oidcLogin({ email: 'eve@acme.test', email_verified: false })).location).toContain('error=sso_unverified')
    expect((await oidcLogin({ email: 'eve@acme.test', email_verified: true, nonce: 'other' })).location).toContain('error=sso_failed')
    expect((await oidcLogin({ email: 'eve@acme.test', email_verified: true, aud: 'someone-else' })).location).toContain('error=sso_failed')
    expect((await oidcLogin({ email: 'eve@acme.test', email_verified: true, iss: 'https://evil.test' })).location).toContain('error=sso_failed')
    const s = await user({ username: 'sus' })
    await sql`update users set email = 'sus@acme.test', suspended_at = now() where id = ${s.id}`
    expect((await oidcLogin({ sub: 'x', email: 'sus@acme.test', email_verified: true })).location).toContain('error=suspended')
    expect((await sql`select count(*)::int as n from users`)[0].n).toBe(2)
  })

  test('never takes over admins or accounts outside the allowed domains', async () => {
    const a = await setupOidc()
    await sql`update users set email = 'boss@acme.test' where username = 'boss'`
    expect((await oidcLogin({ sub: 'evil-1', email: 'boss@acme.test', email_verified: true })).location).toContain('error=sso_email_taken')
    expect((await sql`select count(*)::int as n from sso_links`)[0].n).toBe(0)
    await api('PUT', '/admin/sso', { cookie: a.cookie, body: { oidc: { allowedDomains: [] } } })
    const u = await user({ username: 'pat' })
    await sql`update users set email = 'pat@acme.test' where id = ${u.id}`
    expect((await oidcLogin({ sub: 'evil-2', email: 'pat@acme.test', email_verified: true })).location).toContain('error=sso_email_taken')
    expect((await sql`select count(*)::int as n from sso_links`)[0].n).toBe(0)
  })

  test('checks azp when the token has more than one audience', async () => {
    await setupOidc()
    expect((await oidcLogin({ email: 'az@acme.test', email_verified: true, aud: ['panel-client', 'other'], azp: 'other' })).location).toContain('error=sso_failed')
    expect((await oidcLogin({ email: 'az@acme.test', email_verified: true, azp: 'other' })).location).toContain('error=sso_failed')
    expect((await oidcLogin({ email: 'az@acme.test', email_verified: true, azp: 'panel-client' })).location).toBe('http://localhost:5191/#/')
  })

  test('the issuer and SAML sign-in URL must use https', async () => {
    await install()
    const a = await boss()
    const o = await api('PUT', '/admin/sso', { cookie: a.cookie, body: { oidc: { enabled: true, issuer: 'http://idp.example.net', clientId: 'c', secret: 's' } } })
    expect(o.data.error.field).toBe('oidc.issuer')
    const sm = await api('PUT', '/admin/sso', { cookie: a.cookie, body: { saml: { enabled: true, entryPoint: 'http://idp.example.net/sso', idpCert: samlCert } } })
    expect(sm.data.error.field).toBe('saml.entryPoint')
  })

  test('the state must match the cookie and can be used once', async () => {
    await setupOidc()
    const start = await raw('GET', '/auth/sso/oidc')
    const to = new URL(start.headers.get('location')!)
    const state = to.searchParams.get('state')!
    codes.set('c1', { nonce: to.searchParams.get('nonce')!, challenge: to.searchParams.get('code_challenge')!, claims: { email: 'a@acme.test', email_verified: true } })
    const noCookie = await raw('GET', `/auth/sso/oidc/callback?code=c1&state=${state}`)
    expect(noCookie.headers.get('location')).toContain('error=sso_state')
    const cookie = cookieOf(start.headers, 'imperium_sso')
    const ok = await raw('GET', `/auth/sso/oidc/callback?code=c1&state=${state}`, { cookie })
    expect(ok.headers.get('location')).toBe('http://localhost:5191/#/')
    const replay = await raw('GET', `/auth/sso/oidc/callback?code=c1&state=${state}`, { cookie })
    expect(replay.headers.get('location')).toContain('error=sso_state')
  })

  test('without the license or when off, the button sends people back to the login page', async () => {
    await setupOidc()
    await sql`delete from panel_settings where key = 'license'`
    const r = await raw('GET', '/auth/sso/oidc')
    expect(r.headers.get('location')).toBe('http://localhost:5191/#/login?error=sso_unavailable')
    expect((await raw('GET', '/auth/sso/nope')).status).toBe(404)
  })
})

describe('sign-in methods and required SSO', () => {
  test('/auth/methods lists SSO only when licensed and on', async () => {
    let m = await api('GET', '/auth/methods')
    expect(m.data).toEqual({ password: true, passkey: true, oauth: [], sso: [], registration: 'off', setup: true, captcha: null })
    await setupOidc()
    m = await api('GET', '/auth/methods')
    expect(m.data.sso).toEqual([{ id: 'oidc', name: 'Acme SSO' }])
    await install({ features: ['saml'] })
    expect((await api('GET', '/auth/methods')).data.sso).toEqual([])
  })

  test('people on a required domain must use SSO, admins can still use a password', async () => {
    await setupOidc({ requireFor: ['acme.test'] })
    const u = await user({ username: 'worker', password: 'worker password' })
    await sql`update users set email = 'worker@acme.test' where id = ${u.id}`
    const r = await api('POST', '/auth/login', { body: { login: 'worker', password: 'worker password' } })
    expect(r.status).toBe(403)
    expect(r.data.error).toMatchObject({ code: 'sso_required' })
    expect(r.data.error.message).toContain('Acme SSO')
    const wrong = await api('POST', '/auth/login', { body: { login: 'worker', password: 'nope nope' } })
    expect(wrong.status).toBe(401)
    await sql`update users set email = 'boss@acme.test' where username = 'boss'`
    expect((await api('POST', '/auth/login', { body: { login: 'boss', password: 'boss password' } })).status).toBe(200)
    const sso = await oidcLogin({ sub: 'w', email: 'worker@acme.test', email_verified: true })
    expect(sso.location).toBe('http://localhost:5191/#/')
    await sql`delete from panel_settings where key = 'license'`
    expect((await api('POST', '/auth/login', { body: { login: 'worker', password: 'worker password' } })).status).toBe(200)
  })
})

const SAML_ENTITY = 'http://localhost:5191/api/auth/sso/saml/metadata'
const ACS = 'http://localhost:5191/api/auth/sso/saml/callback'

async function setupSaml() {
  await install()
  const a = await boss()
  const r = await api('PUT', '/admin/sso', { cookie: a.cookie, body: { saml: { enabled: true, name: 'Okta', entryPoint: 'https://idp.test/sso', idpIssuer: 'https://idp.test', idpCert: samlCert, allowedDomains: ['acme.test'] } } })
  expect(r.status).toBe(200)
  return a
}

async function samlStart() {
  const r = await raw('GET', '/auth/sso/saml')
  expect(r.status).toBe(302)
  const u = new URL(r.headers.get('location')!)
  expect(u.origin + u.pathname).toBe('https://idp.test/sso')
  const xml = inflateRawSync(Buffer.from(u.searchParams.get('SAMLRequest')!, 'base64')).toString('utf8')
  return /ID="([^"]+)"/.exec(xml)![1]!
}

function samlResponse(requestId: string, email: string, opts: { audience?: string; tamper?: string; sha1?: boolean } = {}) {
  const now = new Date()
  const later = new Date(now.getTime() + 5 * 60_000).toISOString()
  const at = now.toISOString()
  const assertion = `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_a${Math.random().toString(36).slice(2)}" Version="2.0" IssueInstant="${at}"><saml:Issuer>https://idp.test</saml:Issuer><saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${email}</saml:NameID><saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData InResponseTo="${requestId}" NotOnOrAfter="${later}" Recipient="${ACS}"/></saml:SubjectConfirmation></saml:Subject><saml:Conditions NotBefore="${new Date(now.getTime() - 60_000).toISOString()}" NotOnOrAfter="${later}"><saml:AudienceRestriction><saml:Audience>${opts.audience ?? SAML_ENTITY}</saml:Audience></saml:AudienceRestriction></saml:Conditions><saml:AuthnStatement AuthnInstant="${at}" SessionIndex="_s1"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement><saml:AttributeStatement><saml:Attribute Name="displayName"><saml:AttributeValue>Ada Admin</saml:AttributeValue></saml:Attribute></saml:AttributeStatement></saml:Assertion>`
  const doc = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" ID="_r${Math.random().toString(36).slice(2)}" Version="2.0" IssueInstant="${at}" Destination="${ACS}" InResponseTo="${requestId}"><saml:Issuer xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion">https://idp.test</saml:Issuer><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>${assertion}</samlp:Response>`
  const sig = new SignedXml({ privateKey: samlKey, publicCert: samlCert, signatureAlgorithm: opts.sha1 ? 'http://www.w3.org/2000/09/xmldsig#rsa-sha1' : 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256', canonicalizationAlgorithm: 'http://www.w3.org/2001/10/xml-exc-c14n#' })
  sig.addReference({ xpath: "//*[local-name(.)='Assertion']", digestAlgorithm: opts.sha1 ? 'http://www.w3.org/2000/09/xmldsig#sha1' : 'http://www.w3.org/2001/04/xmlenc#sha256', transforms: ['http://www.w3.org/2000/09/xmldsig#enveloped-signature', 'http://www.w3.org/2001/10/xml-exc-c14n#'] })
  sig.computeSignature(doc, { location: { reference: "//*[local-name(.)='Assertion']/*[local-name(.)='Issuer']", action: 'after' } })
  let signed = sig.getSignedXml()
  if (opts.tamper) signed = signed.replaceAll(email, opts.tamper)
  return Buffer.from(signed).toString('base64')
}

describe('SAML sign-in', () => {
  test('publishes SP metadata', async () => {
    await setupSaml()
    const r = await raw('GET', '/auth/sso/saml/metadata')
    expect(r.status).toBe(200)
    const xml = await r.text()
    expect(xml).toContain(`entityID="${SAML_ENTITY}"`)
    expect(xml).toContain(ACS)
  })

  test('a signed assertion signs the person in, once', async () => {
    await setupSaml()
    const id = await samlStart()
    const body = samlResponse(id, 'ada@acme.test')
    const r = await raw('POST', '/auth/sso/saml/callback', { form: { SAMLResponse: body, RelayState: '' } })
    expect(r.status).toBe(303)
    expect(r.headers.get('location')).toBe('http://localhost:5191/#/')
    const me = await api('GET', '/me', { cookie: cookieOf(r.headers, 'imperium_session') })
    expect(me.data).toMatchObject({ email: 'ada@acme.test', name: 'Ada Admin' })
    const replay = await raw('POST', '/auth/sso/saml/callback', { form: { SAMLResponse: body } })
    expect(replay.headers.get('location')).toContain('error=sso_failed')
  })

  test('refuses tampered, unrequested, wrong-audience and off-domain assertions', async () => {
    await setupSaml()
    const tampered = await raw('POST', '/auth/sso/saml/callback', { form: { SAMLResponse: samlResponse(await samlStart(), 'ada@acme.test', { tamper: 'boss@acme.test' }) } })
    expect(tampered.headers.get('location')).toContain('error=sso_failed')
    const unrequested = await raw('POST', '/auth/sso/saml/callback', { form: { SAMLResponse: samlResponse('_never_asked', 'ada@acme.test') } })
    expect(unrequested.headers.get('location')).toContain('error=sso_failed')
    const aud = await raw('POST', '/auth/sso/saml/callback', { form: { SAMLResponse: samlResponse(await samlStart(), 'ada@acme.test', { audience: 'https://other.test' }) } })
    expect(aud.headers.get('location')).toContain('error=sso_failed')
    const other = await raw('POST', '/auth/sso/saml/callback', { form: { SAMLResponse: samlResponse(await samlStart(), 'ada@evil.test') } })
    expect(other.headers.get('location')).toContain('error=sso_domain')
    expect((await sql`select count(*)::int as n from users`)[0].n).toBe(1)
  })

  test('refuses SHA-1 signatures', async () => {
    await setupSaml()
    const r = await raw('POST', '/auth/sso/saml/callback', { form: { SAMLResponse: samlResponse(await samlStart(), 'ada@acme.test', { sha1: true }) } })
    expect(r.headers.get('location')).toContain('error=sso_failed')
    expect((await sql`select count(*)::int as n from users`)[0].n).toBe(1)
  })

  test('needs the saml feature', async () => {
    await setupSaml()
    await install({ features: ['oidc'] })
    expect((await raw('GET', '/auth/sso/saml')).headers.get('location')).toContain('error=sso_unavailable')
    expect((await raw('GET', '/auth/sso/saml/metadata')).status).toBe(402)
  })
})
