import type { MailLogEntry, MailState } from '../../contract/types'
import { isDemo } from '../demo/mode'
import { allOf, sql, type Sql } from './db'
import { bad } from './http'
import { invited } from './people-list'
import { setting } from './settings'

export const mailStates = ['sent', 'failed', 'skipped'] as const satisfies readonly MailState[]
export const resendable = ['accountInvite', 'reset', 'verify'] as const
export type Resendable = (typeof resendable)[number]

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

export function clean(text: string, most = 500) {
  const plain = text
    .replace(/\b(https?:\/\/[^\s/?#"'<>()]+)[^\s"'<>()]*/gi, '$1')
    .replace(/\bre_[A-Za-z0-9_-]{6,}/g, '[key]')
    .replace(/\b(token|invite|account|key|password|secret)=[^\s&"'<>]+/gi, '$1=[hidden]')
    .replace(/\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{32,}\b/g, '[hidden]')
    .replace(/\s+/g, ' ')
    .trim()
  return cut(plain, most)
}

export type MailRecord = { kind: string; to: string; subject: string; state: MailState; provider?: string; id?: string | null; error?: string }

export async function recordMail(r: MailRecord, db: Sql = sql) {
  if (isDemo()) return
  try {
    const { logDays } = await setting<{ logDays: number }>('mail', db)
    if (!logDays) return
    await db`insert into mail_log (kind, recipient, user_id, subject, state, provider, provider_id, error)
      values (${r.kind}, ${cut(r.to, 320)}, (select id from users where email = ${r.to}::citext), ${clean(r.subject, 200)}, ${r.state}, ${r.provider ?? ''}, ${r.id ? cut(r.id, 200) : null}, ${r.error ? clean(r.error) : null})`
  } catch (e) {
    console.error(`the mail log could not be written: ${e instanceof Error ? e.message : e}`)
  }
}

export async function pruneMailLog(db: Sql = sql) {
  const { logDays } = await setting<{ logDays: number }>('mail', db)
  const gone = await db`delete from mail_log where created_at < now() - make_interval(days => ${logDays}) returning 1`
  return gone.length
}

export type MailFilter = { q: string | null; state: MailState | null; user: string | null }

export function mailFilter(get: (name: string) => string | undefined): MailFilter {
  const state = get('state') || null
  if (state && !(mailStates as readonly string[]).includes(state)) throw bad('state must be sent, failed or skipped.', 'state')
  const user = get('user') || null
  if (user && !/^\d{1,18}$/.test(user)) throw bad('user must be the id of a person.', 'user')
  const q = get('q')?.trim().slice(0, 200)
  return { q: q ? `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%` : null, state: state as MailState | null, user }
}

const again = () => sql`(u.id is not null and u.email = l.recipient and u.suspended_at is null and case l.kind
  when 'accountInvite' then ${invited()}
  when 'reset' then not ${invited()}
  when 'verify' then u.email_verified_at is null and not ${invited()}
  else false end)`

export const mailRows = (o: { id?: string; filter?: MailFilter; cursor?: string | null; limit: number }) => sql`
  select l.id::text, l.kind, l.recipient::text, l.subject, l.state, l.provider, l.provider_id, l.error, l.created_at, u.id::text as user_id, u.username::text, r.username::text as resent_by, coalesce(${again()}, false) as again
  from mail_log l left join users u on u.id = l.user_id left join users r on r.id = l.resent_by
  where ${allOf([
    !!o.id && sql`l.id = ${o.id}::bigint`,
    !!o.cursor && sql`l.id < ${o.cursor}::bigint`,
    !!o.filter?.state && sql`l.state = ${o.filter.state}`,
    !!o.filter?.user && sql`l.user_id = ${o.filter.user}::bigint`,
    !!o.filter?.q && sql`(l.recipient::text ilike ${o.filter.q} or l.subject ilike ${o.filter.q} or u.username::text ilike ${o.filter.q})`,
  ])}
  order by l.id desc limit ${o.limit}`

export const mailEntry = (r: any): MailLogEntry => ({
  id: r.id,
  kind: r.kind,
  to: r.recipient,
  subject: r.subject,
  state: r.state,
  provider: r.provider,
  providerId: r.provider_id,
  error: r.error,
  at: new Date(r.created_at).toISOString(),
  user: r.user_id ? { id: r.user_id, username: r.username } : null,
  resentBy: r.resent_by ?? null,
  canResend: !!r.again,
})
