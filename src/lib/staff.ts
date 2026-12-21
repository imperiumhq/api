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

type Views = Record<string, unknown>
const text = (v: unknown) => JSON.stringify(v ?? null)

export function fullAdminOnly(input: Views, before: Views, after: Views): string | null {
  const mail = input.mail as Views | undefined
  if (text(before.mail) !== text(after.mail) || typeof mail?.key === 'string' || typeof mail?.password === 'string') return 'Only full admins can change how mail is sent, because sign-in links go through it.'
  const url = (v: Views) => (v.general as { url?: unknown } | undefined)?.url
  if (text(url(before)) !== text(url(after))) return 'Only full admins can change the address of the panel, because sign-in links use it.'
  if (text(before.security) !== text(after.security)) return 'Only full admins can change the rules for staff.'
  return null
}
