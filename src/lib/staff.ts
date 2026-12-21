import { sql } from './db'
import { ApiError, bad } from './http'

export async function needsTwoFactor(userId: string) {
  const [r] = await sql`select 1 from panel_settings p join users u on u.id = ${userId} where p.key = 'security' and p.value->>'staffTwoFactor' = 'true' and u.totp_enabled_at is null`
  return !!r
}

export const twoFactorFirst = () => new ApiError(403, 'two_factor_required', 'This panel asks staff to use two-factor sign-in. Turn it on under Account, Security, then come back.')

export async function checkStaffRule(input: unknown, userId: string) {
  if (!input || typeof input !== 'object' || (input as { staffTwoFactor?: unknown }).staffTwoFactor !== true) return
  const [u] = await sql`select 1 from users where id = ${userId} and totp_enabled_at is not null`
  if (!u) throw bad('Turn on two-factor for your own account first, or you would lock yourself out.', 'security.staffTwoFactor')
}
