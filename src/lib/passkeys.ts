import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransportFuture,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server'
import { sql } from './db'
import { bad } from './http'

const transports = new Set<string>(['ble', 'cable', 'hybrid', 'internal', 'nfc', 'smart-card', 'usb'])

export function relyingParty() {
  const url = new URL(process.env.PANEL_URL ?? 'http://localhost:5191')
  return { rpID: url.hostname, origin: url.origin, rpName: process.env.PANEL_NAME ?? 'Imperium' }
}

export const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url')
export const unb64url = (text: string) => new Uint8Array(Buffer.from(text, 'base64url'))

async function keep(id: string, userId: string | null, challenge: string) {
  await sql`delete from webauthn_challenges where expires_at < now()`
  await sql`
    insert into webauthn_challenges (id, user_id, challenge, expires_at) values (${id}, ${userId}, ${challenge}, now() + interval '5 minutes')
    on conflict (id) do update set user_id = excluded.user_id, challenge = excluded.challenge, expires_at = excluded.expires_at`
}

async function take(id: string, userId: string | null): Promise<string> {
  const [row] = await sql`delete from webauthn_challenges where id = ${id} and expires_at > now() returning user_id::text, challenge`
  if (!row || (userId !== null && row.user_id !== userId)) throw bad('That passkey request expired. Try again.')
  return row.challenge
}

type Stored = { credential_id: Uint8Array; transports: string[] }

const cleanTransports = (list: unknown): AuthenticatorTransportFuture[] =>
  Array.isArray(list) ? (list.filter((t) => typeof t === 'string' && transports.has(t)) as AuthenticatorTransportFuture[]) : []

export async function registrationOptions(key: string, user: { id: string; uuid: string; username: string; name: string }, existing: Stored[]) {
  const rp = relyingParty()
  const options = await generateRegistrationOptions({
    rpName: rp.rpName,
    rpID: rp.rpID,
    userName: user.username,
    userDisplayName: user.name || user.username,
    userID: new TextEncoder().encode(user.uuid),
    attestationType: 'none',
    excludeCredentials: existing.map((p) => ({ id: b64url(p.credential_id), transports: cleanTransports(p.transports) })),
    authenticatorSelection: { residentKey: 'preferred', userVerification: 'preferred' },
  })
  await keep(key, user.id, options.challenge)
  return options
}

export async function verifyRegistration(key: string, userId: string, response: unknown) {
  if (!response || typeof response !== 'object') throw bad('The passkey response is missing.', 'response')
  const expectedChallenge = await take(key, userId)
  const rp = relyingParty()
  let result
  try {
    result = await verifyRegistrationResponse({ response: response as RegistrationResponseJSON, expectedChallenge, expectedOrigin: rp.origin, expectedRPID: rp.rpID, requireUserVerification: false })
  } catch {
    throw bad('That passkey could not be verified. Try again.', 'response')
  }
  if (!result.verified) throw bad('That passkey could not be verified. Try again.', 'response')
  const cred = result.registrationInfo.credential
  return { credentialId: unb64url(cred.id), publicKey: cred.publicKey, counter: cred.counter, transports: cleanTransports(cred.transports ?? (response as RegistrationResponseJSON).response?.transports) }
}

export async function authenticationOptions(key: string, allow: Stored[] = []) {
  const rp = relyingParty()
  const options = await generateAuthenticationOptions({
    rpID: rp.rpID,
    userVerification: 'preferred',
    allowCredentials: allow.map((p) => ({ id: b64url(p.credential_id), transports: cleanTransports(p.transports) })),
  })
  await keep(key, null, options.challenge)
  return options
}

export async function verifyAuthentication(key: string, response: unknown) {
  if (!response || typeof response !== 'object' || typeof (response as { id?: unknown }).id !== 'string') throw bad('The passkey response is missing.', 'response')
  const expectedChallenge = await take(key, null)
  const res = response as AuthenticationResponseJSON
  const [row] = await sql`
    select p.id::text, p.user_id::text, p.credential_id, p.public_key, p.sign_count, p.transports
    from passkeys p where p.credential_id = ${unb64url(res.id)}`
  if (!row) throw bad('That passkey is not registered here.', 'response')
  const rp = relyingParty()
  let result
  try {
    result = await verifyAuthenticationResponse({
      response: res,
      expectedChallenge,
      expectedOrigin: rp.origin,
      expectedRPID: rp.rpID,
      requireUserVerification: false,
      credential: { id: b64url(row.credential_id), publicKey: new Uint8Array(row.public_key), counter: Number(row.sign_count), transports: cleanTransports(row.transports) },
    })
  } catch {
    throw bad('That passkey could not be verified. Try again.', 'response')
  }
  if (!result.verified) throw bad('That passkey could not be verified. Try again.', 'response')
  await sql`update passkeys set sign_count = ${result.authenticationInfo.newCounter}, used_at = now() where id = ${row.id}`
  return { userId: row.user_id as string, passkeyId: row.id as string }
}
