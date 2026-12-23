import type { Context } from 'hono'
import { sql } from '../../lib/db'
import { bad, forbidden } from '../../lib/http'
import { authenticationOptions, verifyAuthentication } from '../../lib/passkeys'
import { limit } from '../../lib/ratelimit'
import { browser, checkCode, checkPassword } from '../account'

const challenge = (what: string, sessionId: string) => `${what}:${sessionId}`

export async function confirmOptions(c: Context, what: string) {
  const { user, sessionId } = browser(c)
  if (!user.admin) throw forbidden('Only full admins can do that.')
  const keys = await sql`select credential_id, transports from passkeys where user_id = ${user.id}`
  if (!keys.length) throw bad('There is no passkey on your account.')
  return authenticationOptions(challenge(what, sessionId), keys)
}

export async function confirmed(c: Context, b: Record<string, unknown>, what: string) {
  const { user, sessionId } = browser(c)
  if (!user.admin) throw forbidden('Only full admins can do that.')
  const [ways] = await sql`select password_hash is not null or totp_enabled_at is not null or exists (select 1 from passkeys where user_id = u.id) as any from users u where id = ${user.id}`
  if (!ways?.any) throw bad('Your account has nothing to confirm this with. Add a password, a passkey or two-factor sign-in under Account, Security first.')
  limit(`${what}:confirm:${user.id}`, 10, 15 * 60_000)
  if (b.passkey !== undefined) {
    const { userId } = await verifyAuthentication(challenge(what, sessionId), b.passkey)
    if (userId !== user.id) throw bad('That passkey belongs to another account.', 'passkey')
  } else if (b.code !== undefined) await checkCode(user.id, b.code)
  else await checkPassword(user.id, b.password)
  return user
}
