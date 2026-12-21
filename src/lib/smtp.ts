import { createTransport, type SentMessageInfo } from 'nodemailer'
import { ApiError } from './http'

export type SmtpConfig = { host: string; port: number; secure: string; user: string; password: string | null; from: string; replyTo: string }

type Address = { name: string; address: string }

export const smtp: { ca?: string } = {}

const CONTROL = /[\u0000-\u001f\u007f\u2028\u2029]/
const MAILBOX = /^[^\s@<>(),;:"\\[\]\u0000-\u001f\u007f]+@[a-z0-9\u0080-\uffff]([a-z0-9.\u0080-\uffff-]*[a-z0-9\u0080-\uffff])?$/iu

export function mailbox(text: string): Address | null {
  if (CONTROL.test(text) || text.length > 320) return null
  const m = /^\s*(?:"?([^"<>]*)"?\s*<([^<>]+)>|([^<>]+))\s*$/.exec(text)
  const address = (m?.[2] ?? m?.[3] ?? '').trim()
  return m && MAILBOX.test(address) ? { name: (m[1] ?? '').trim(), address } : null
}

export const smtpHost = (h: string) => /^(?=.{1,253}$)[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i.test(h) || /^[0-9a-f:.]*:[0-9a-f:.]*$/i.test(h)

const oneLine = (s: string) => s.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim()

function hello() {
  try {
    const h = new URL(process.env.PANEL_URL ?? '').hostname
    return /[a-z]/i.test(h) && h.includes('.') ? h : undefined
  } catch {
    return undefined
  }
}

function explain(e: unknown, cfg: SmtpConfig) {
  const err = e as { code?: string; message?: string; response?: string; responseCode?: number; cause?: { code?: string } }
  const text = `${err.code ?? ''} ${err.cause?.code ?? ''} ${err.message ?? ''}`
  const said = err.response ? ` It said: ${oneLine(err.response).slice(0, 200)}` : ''
  if (/CERT|self.signed|unable to (verify|get)|altname|hostname/i.test(text)) return `The certificate of ${cfg.host} is not valid for that name or not signed by an authority this panel trusts.`
  if (err.code === 'EAUTH') return `${cfg.host} refused the username or password.${said}`
  if (err.code === 'EENVELOPE') return `${cfg.host} refused the sender or the recipient.${said}`
  if (err.responseCode) return `${cfg.host} refused the mail.${said}`
  if (/ETLS|STARTTLS|SSL|TLS|wrong version/i.test(text)) return `${cfg.host} did not agree on ${cfg.secure === 'tls' ? 'TLS' : 'STARTTLS'} on port ${cfg.port}. TLS is usually port 465 and STARTTLS port 587.`
  return `Could not reach ${cfg.host} on port ${cfg.port}. Check the address and port, and that your host allows outgoing mail.`
}

export async function sendSmtp(cfg: SmtpConfig, m: { to: string; subject: string; text: string; html?: string }): Promise<{ id: string | null }> {
  const from = mailbox(cfg.from)
  const to = mailbox(m.to)
  const replyTo = cfg.replyTo ? mailbox(cfg.replyTo) : undefined
  if (!from) throw new ApiError(422, 'invalid', 'mail.from must be an email address, like Panel <panel@example.com>.', 'mail.from')
  if (replyTo === null) throw new ApiError(422, 'invalid', 'mail.replyTo must be an email address.', 'mail.replyTo')
  if (!to || to.name) throw new ApiError(422, 'invalid', 'That is not an email address mail can be sent to.', 'to')
  if (!smtpHost(cfg.host)) throw new ApiError(422, 'invalid', 'mail.host must be a host name like smtp.example.com.', 'mail.host')
  if (cfg.user && cfg.secure === 'none') throw new ApiError(422, 'invalid', 'Signing in needs TLS or STARTTLS, or the password would travel unprotected.', 'mail.secure')
  const transport = createTransport({
    host: cfg.host,
    port: cfg.port,
    name: hello(),
    secure: cfg.secure === 'tls',
    requireTLS: cfg.secure === 'starttls',
    ignoreTLS: cfg.secure === 'none',
    tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2', ...(smtp.ca ? { ca: smtp.ca } : {}) },
    ...(cfg.user ? { auth: { user: cfg.user, pass: cfg.password ?? '' } } : {}),
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
    dnsTimeout: 10_000,
    disableFileAccess: true,
    disableUrlAccess: true,
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const sending: Promise<SentMessageInfo> = transport.sendMail({
      from,
      to,
      ...(replyTo ? { replyTo } : {}),
      envelope: { from: from.address, to: [to.address] },
      subject: oneLine(m.subject),
      text: m.text,
      ...(m.html ? { html: m.html } : {}),
    })
    const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error('timeout')), 45_000)))
    sending.catch(() => {})
    const r = await Promise.race([sending, late])
    return { id: r.messageId ?? null }
  } catch (e) {
    throw new ApiError(502, 'mail_failed', explain(e, cfg))
  } finally {
    clearTimeout(timer)
    transport.close()
  }
}
