import { afterEach, beforeEach } from 'bun:test'
import { mailer } from '../src/lib/settings'

export type SentMail = { to: string[]; subject: string; text: string; html: string }

export function useMail() {
  const sent: SentMail[] = []
  const real = mailer.fetch
  const env = { key: process.env.RESEND_API_KEY, from: process.env.MAIL_FROM }
  beforeEach(() => {
    sent.length = 0
    process.env.RESEND_API_KEY = 're_test'
    process.env.MAIL_FROM = 'Panel <panel@example.com>'
    mailer.fetch = async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)))
      return Response.json({ id: `m${sent.length}` })
    }
  })
  afterEach(() => {
    mailer.fetch = real
    for (const [k, v] of [['RESEND_API_KEY', env.key], ['MAIL_FROM', env.from]] as const) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })
  return {
    sent,
    refuse: (message = 'The domain is not verified') => (mailer.fetch = async () => Response.json({ message }, { status: 403 })),
    off: () => {
      delete process.env.RESEND_API_KEY
      delete process.env.MAIL_FROM
    },
  }
}

export const codeIn = (text: string, name: string) => decodeURIComponent(text.match(new RegExp(`[?&]${name}=([^&\\s]+)`))![1]!)
