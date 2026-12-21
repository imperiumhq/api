import { Hono } from 'hono'
import { admin as requireAdmin } from '../../lib/auth'
import { issue, mailInvite, mailReset } from '../../lib/account-mail'
import { sql } from '../../lib/db'
import { conflict, notFound } from '../../lib/http'
import { mails, pages, siteLink, trySend } from '../../lib/mail'
import { mailEntry, mailFilter, mailRows, type Resendable } from '../../lib/mail-log'
import { limit as allow } from '../../lib/ratelimit'
import { setting } from '../../lib/settings'
import { audit, idParam, pageOf, paging } from './common'
import { one } from './user-view'

export const mail = new Hono()

mail.get('/admin/mail', async (c) => {
  const { limit, cursor } = paging(c)
  const [rows, { logDays }] = await Promise.all([mailRows({ filter: mailFilter((name) => c.req.query(name)), cursor, limit: limit + 1 }), setting<{ logDays: number }>('mail')])
  return c.json({ ...pageOf(rows.map(mailEntry), limit), ...(cursor ? {} : { keptDays: logDays }) })
})

mail.post('/admin/mail/:mail/resend', async (c) => {
  const actor = requireAdmin(c)
  const id = idParam(c, 'mail', 'Email')
  const [row] = await mailRows({ id, limit: 1 })
  if (!row) throw notFound('Email')
  const was = mailEntry(row)
  if (!was.canResend || !was.user) throw conflict('This email can not be sent again. Only account invites, password resets and address confirmations can, while they still make sense for the account.')
  const user = await one(was.user.id)
  allow(`admin:mail:${user.id}`, 10, 3_600_000)
  const origin = new URL(c.req.url).origin
  const again: Record<Resendable, () => Promise<{ sent: true } | { sent: false; reason: string }>> = {
    accountInvite: async () => mailInvite(user, await issue(user.id, 'invite'), origin),
    reset: async () => mailReset(user, await issue(user.id, 'reset'), origin),
    verify: async () => trySend(mails.verify(user.email, user.username, await siteLink(pages.verify(await issue(user.id, 'verify'))))),
  }
  const r = await again[was.kind as Resendable]()
  await sql`update mail_log set resent_by = ${actor.id} where id = ${id}`
  await audit(c, 'mail.resend', user.username, null, { kind: was.kind, sent: r.sent })
  return c.json(r.sent ? { sent: true } : { sent: false, reason: r.reason })
})
