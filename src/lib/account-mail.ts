import { hash, token } from './crypto'
import { sql, type Sql } from './db'
import { mails, pages, panelLink, trySend, type Sent } from './mail'
import { panelUrl } from './settings'

export type Purpose = 'verify' | 'reset' | 'invite'

const life: Record<Purpose, string> = { verify: '48 hours', reset: '1 hour', invite: '7 days' }

export async function issue(userId: string, purpose: Purpose, db: Sql = sql) {
  const t = token()
  await db`delete from email_tokens where user_id = ${userId} and purpose = ${purpose}`
  await db`insert into email_tokens (token_hash, user_id, purpose, expires_at) values (${hash(t)}, ${userId}, ${purpose}, now() + ${life[purpose]}::interval)`
  return t
}

type Person = { id: string; username: string; name: string; email: string }
export type Mailed = Sent & { url: string }

export async function mailInvite(u: Person, t: string, origin?: string): Promise<Mailed> {
  const url = panelLink(pages.join(t), await panelUrl(origin))
  return { ...(await trySend(mails.accountInvite(u.email, u.name || u.username, url))), url }
}

export async function mailReset(u: Person, t: string, origin?: string): Promise<Mailed> {
  const url = panelLink(pages.reset(t), await panelUrl(origin))
  return { ...(await trySend(mails.reset(u.email, u.username, url))), url }
}
