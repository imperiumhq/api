import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { deliver, linkMail, send, outbox } from '../src/lib/mail'
import { mailer, updateSettings } from '../src/lib/settings'
import { user } from './helpers'

const real = mailer.fetch
const env = { ...process.env }
let sent: { url: string; body: any; auth: string }[] = []
let logs: string[] = []
let spies: { mockRestore(): void }[] = []

beforeEach(() => {
  sent = []
  logs = []
  delete process.env.RESEND_API_KEY
  delete process.env.MAIL_FROM
  mailer.fetch = async (url, init) => {
    sent.push({ url: String(url), body: JSON.parse(String(init?.body)), auth: (init?.headers as Record<string, string>).authorization })
    return new Response(JSON.stringify({ id: 'm1' }), { status: 200 })
  }
  spies = (['log', 'warn', 'error'] as const).map((k) => spyOn(console, k).mockImplementation((...a: unknown[]) => void logs.push(a.join(' '))))
})

afterEach(() => {
  mailer.fetch = real
  for (const s of spies) s.mockRestore()
  process.env.NODE_ENV = env.NODE_ENV
  if (env.RESEND_API_KEY) process.env.RESEND_API_KEY = env.RESEND_API_KEY
  if (env.MAIL_FROM) process.env.MAIL_FROM = env.MAIL_FROM
})

const reset = () => linkMail('bea@example.com', 'Reset your password', 'Someone asked.', 'Choose a new password', 'http://localhost:5191/reset?token=secret-token')

async function configure(mail: Record<string, unknown>) {
  const u = await user({ admin: true })
  await updateSettings({ mail }, u.id)
}

describe('mail', () => {
  test('sends with the admin settings and the sealed key', async () => {
    await configure({ provider: 'resend', from: 'Panel <panel@example.com>', replyTo: 'help@example.com', key: 're_admin' })
    process.env.RESEND_API_KEY = 're_env'
    expect(await deliver(reset())).toBe('sent')
    expect(sent).toHaveLength(1)
    expect(sent[0].auth).toBe('Bearer re_admin')
    expect(sent[0].body).toMatchObject({ from: 'Panel <panel@example.com>', to: ['bea@example.com'], subject: 'Reset your password', reply_to: 'help@example.com' })
    expect(sent[0].body.link).toBeUndefined()
  })

  test('falls back to RESEND_API_KEY and MAIL_FROM', async () => {
    process.env.RESEND_API_KEY = 're_env'
    process.env.MAIL_FROM = 'Env <env@example.com>'
    expect(await deliver(reset())).toBe('sent')
    expect(sent[0].auth).toBe('Bearer re_env')
    expect(sent[0].body.from).toBe('Env <env@example.com>')
  })

  test('a from address in the settings wins over MAIL_FROM', async () => {
    await configure({ from: 'Panel <panel@example.com>' })
    process.env.RESEND_API_KEY = 're_env'
    process.env.MAIL_FROM = 'Env <env@example.com>'
    await deliver(reset())
    expect(sent[0].body.from).toBe('Panel <panel@example.com>')
  })

  test('without mail set up, development logs the link', async () => {
    process.env.NODE_ENV = 'development'
    expect(await deliver(reset())).toBe('skipped')
    expect(sent).toHaveLength(0)
    expect(logs.join('\n')).toContain('http://localhost:5191/reset?token=secret-token')
  })

  test('without mail set up, production never logs the link', async () => {
    process.env.NODE_ENV = 'production'
    expect(await deliver(reset())).toBe('skipped')
    expect(logs.length).toBeGreaterThan(0)
    expect(logs.join('\n')).not.toContain('secret-token')
  })

  test('a refused mail is logged without the link and does not throw', async () => {
    await configure({ from: 'Panel <panel@example.com>', key: 're_admin' })
    mailer.fetch = async () => new Response(JSON.stringify({ message: 'Invalid API key' }), { status: 401 })
    process.env.NODE_ENV = 'production'
    expect(await deliver(reset())).toBe('failed')
    expect(logs.join('\n')).toContain('Invalid API key')
    expect(logs.join('\n')).not.toContain('secret-token')
  })

  test('tests keep mail in the outbox', async () => {
    outbox.length = 0
    await send(reset())
    expect(outbox).toHaveLength(1)
    expect(outbox[0].link).toBe('http://localhost:5191/reset?token=secret-token')
    expect(sent).toHaveLength(0)
  })
})
