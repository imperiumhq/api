import { sql } from '../src/lib/db'

const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair
export const publicKey = Buffer.from(await crypto.subtle.exportKey('spki', pair.publicKey)).toString('base64')
process.env.LICENSE_PUBLIC_KEY = publicKey

const DAY = 86_400_000

export async function sign(payload: unknown, key: CryptoKey = pair.privateKey) {
  const body = `IMPERIUM-LICENSE-v1.${Buffer.from(JSON.stringify(payload)).toString('base64url')}`
  const sig = Buffer.from(await crypto.subtle.sign({ name: 'Ed25519' }, key, Buffer.from(body, 'ascii')))
  return `${body}.${sig.toString('base64url')}`
}

export function payload(o: { features?: string[]; seats?: number; expiresInDays?: number } = {}) {
  return {
    id: 'lic_test',
    customer: 'Acme Games',
    email: 'ops@acme.test',
    plan: 'enterprise',
    features: o.features ?? ['saml', 'oidc', 'scim', 'audit', 'white-label'],
    seats: o.seats ?? 10,
    issuedAt: new Date(Date.now() - 30 * DAY).toISOString(),
    expiresAt: new Date(Date.now() + (o.expiresInDays ?? 365) * DAY).toISOString(),
  }
}

export async function license(o: Parameters<typeof payload>[0] = {}) {
  return sign(payload(o))
}

export async function install(o: Parameters<typeof payload>[0] = {}) {
  const text = await license(o)
  await sql`insert into panel_settings (key, value) values ('license', ${{ text }}) on conflict (key) do update set value = excluded.value`
  return text
}

export async function otherKey() {
  return ((await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair).privateKey
}
