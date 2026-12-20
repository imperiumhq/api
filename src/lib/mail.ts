import { sql, type Sql } from './db'
import { ApiError } from './http'
import { mailReady, sendMail } from './settings'

export type Mail = { to: string; subject: string; text: string; html?: string; link?: string }

export const outbox: Mail[] = []

export const panelUrl = () => (process.env.PANEL_URL ?? 'http://localhost:5191').replace(/\/+$/, '')

export const panelLink = (path: string, base = panelUrl()) => `${base.replace(/\/+$/, '')}/#${path.startsWith('/') ? path : `/${path}`}`

export async function send(mail: Mail) {
  if (process.env.NODE_ENV === 'test') {
    outbox.push(mail)
    return
  }
  await deliver(mail)
}

export async function deliver(mail: Mail, db: Sql = sql): Promise<'sent' | 'skipped' | 'failed'> {
  if (!(await mailReady(db))) {
    if (process.env.NODE_ENV !== 'production') console.log(`mail to ${mail.to} was not sent because mail is not set up: ${mail.subject}${mail.link ? `\n  ${mail.link}` : ''}`)
    else console.warn(`mail to ${mail.to} was not sent: set up mail in the admin settings or set RESEND_API_KEY and MAIL_FROM`)
    return 'skipped'
  }
  const { link: _link, ...out } = mail
  try {
    await sendMail(out, db)
    return 'sent'
  } catch (err) {
    console.error(`mail to ${mail.to} failed: ${err instanceof ApiError || err instanceof Error ? err.message : 'unknown error'}`)
    return 'failed'
  }
}

const escape = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`)

export function linkMail(to: string, subject: string, intro: string, label: string, link: string, outro = ''): Mail {
  const text = [intro, '', `${label}: ${link}`, ...(outro ? ['', outro] : [])].join('\n')
  const html = `<p>${escape(intro)}</p><p><a href="${escape(link)}">${escape(label)}</a></p>${outro ? `<p>${escape(outro)}</p>` : ''}`
  return { to, subject, text, html, link }
}
