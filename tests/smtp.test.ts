import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deliver, linkMail } from '../src/lib/mail'
import { mailReady, updateSettings } from '../src/lib/settings'
import { mailbox, sendSmtp, smtp, type SmtpConfig } from '../src/lib/smtp'
import { api, signIn, user } from './helpers'

const dir = mkdtempSync(join(tmpdir(), 'imperium-smtp-'))
const script = join(import.meta.dir, 'smtp-server.py')
type Event = { event: string; port?: number; tls?: boolean; auth?: string | null; from?: string; to?: string[]; data?: string; commands?: string[] }
const running: { kill(): void }[] = []

function openssl(...args: string[]) {
  const r = Bun.spawnSync(['openssl', ...args], { cwd: dir, stderr: 'pipe' })
  if (r.exitCode !== 0) throw new Error(r.stderr.toString())
}

async function server(mode: string, args: string[] = []) {
  const child = Bun.spawn(['python3', '-I', script, '--mode', mode, ...args], { stdout: 'pipe', stderr: 'ignore' })
  running.push(child)
  const events: Event[] = []
  let ready!: (port: number) => void
  const port = new Promise<number>((r) => (ready = r))
  void (async () => {
    let rest = ''
    for await (const c of child.stdout) {
      const lines = (rest + new TextDecoder().decode(c)).split('\n')
      rest = lines.pop()!
      for (const l of lines) {
        const e = JSON.parse(l) as Event
        if (e.event === 'listening') ready(e.port!)
        else events.push(e)
      }
    }
  })()
  return { port: await port, events }
}

type Lab = Awaited<ReturnType<typeof server>>

async function mails(s: Lab, n: number) {
  const got = () => s.events.filter((e) => e.event === 'mail')
  for (let i = 0; i < 100 && got().length < n; i++) await Bun.sleep(20)
  return got()
}

const tls = (name = 'good') => ['--cert', join(dir, `${name}.pem`), '--key', join(dir, `${name}.key`)]
const LOGIN = ['--user', 'panel@example.com', '--password', 'p@ss word']

const cfg = (o: Partial<SmtpConfig>): SmtpConfig => ({ host: 'localhost', port: 0, secure: 'starttls', user: '', password: null, from: 'Panel <panel@example.com>', replyTo: '', ...o })
const mail = { to: 'bea@example.com', subject: 'Hello', text: 'plain text', html: '<p>rich text</p>' }

beforeAll(() => {
  openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '2', '-subj', '/CN=test ca')
  for (const [name, host] of [['good', 'localhost'], ['wrong', 'other.example.com']] as const) {
    openssl('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', `/CN=${host}`)
    Bun.write(join(dir, `${name}.ext`), `subjectAltName=DNS:${host}\n`)
    openssl('x509', '-req', '-in', `${name}.csr`, '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', `${name}.pem`, '-days', '2', '-extfile', `${name}.ext`)
  }
})

beforeEach(() => {
  smtp.ca = readFileSync(join(dir, 'ca.pem'), 'utf8')
})

afterAll(() => {
  delete smtp.ca
  for (const r of running) r.kill()
  rmSync(dir, { recursive: true, force: true })
})

describe('smtp', () => {
  for (const mode of ['starttls', 'tls'] as const)
    test(`sends signed in over ${mode}`, async () => {
      const s = await server(mode, [...tls(), ...LOGIN])
      await sendSmtp(cfg({ port: s.port, secure: mode, user: 'panel@example.com', password: 'p@ss word', replyTo: 'help@example.com' }), mail)
      const [m] = await mails(s, 1)
      expect(m).toMatchObject({ event: 'mail', tls: true, auth: 'panel@example.com', from: '<panel@example.com>', to: ['<bea@example.com>'] })
      expect(m!.data).toContain('From: Panel <panel@example.com>')
      expect(m!.data).toContain('Reply-To: help@example.com')
      expect(m!.data).toContain('plain text')
      expect(m!.data).toContain('<p>rich text</p>')
      if (mode === 'starttls') expect(m!.commands!.indexOf('STARTTLS')).toBeLessThan(m!.commands!.indexOf('AUTH'))
    })

  test('sends without TLS or a login when told to', async () => {
    const s = await server('none')
    await sendSmtp(cfg({ port: s.port, secure: 'none' }), mail)
    expect((await mails(s, 1))[0]).toMatchObject({ event: 'mail', tls: false })
  })

  test('never signs in without TLS', async () => {
    const s = await server('none', LOGIN)
    await expect(sendSmtp(cfg({ port: s.port, secure: 'none', user: 'a', password: 'b' }), mail)).rejects.toThrow('needs TLS')
    await expect(sendSmtp(cfg({ port: s.port, secure: 'starttls', user: 'a', password: 'b' }), mail)).rejects.toThrow('did not agree on STARTTLS')
    expect(s.events.filter((e) => e.event === 'mail')).toHaveLength(0)
  })

  for (const mode of ['starttls', 'tls'] as const)
    test(`checks the certificate over ${mode}`, async () => {
      const wrong = await server(mode, tls('wrong'))
      await expect(sendSmtp(cfg({ port: wrong.port, secure: mode }), mail)).rejects.toThrow('certificate')
      const good = await server(mode, tls())
      delete smtp.ca
      await expect(sendSmtp(cfg({ port: good.port, secure: mode }), mail)).rejects.toThrow('certificate')
      expect([...wrong.events, ...good.events].filter((e) => e.event === 'mail')).toHaveLength(0)
    })

  test('says what went wrong', async () => {
    const s = await server('starttls', [...tls(), ...LOGIN])
    await expect(sendSmtp(cfg({ port: s.port, user: 'panel@example.com', password: 'nope' }), mail)).rejects.toThrow('refused the username or password')
    await expect(sendSmtp(cfg({ port: s.port, user: 'panel@example.com', password: 'p@ss word' }), { ...mail, to: 'refused@example.com' })).rejects.toThrow('refused the sender or the recipient')
    await expect(sendSmtp(cfg({ port: 1 }), mail)).rejects.toThrow('Could not reach localhost')
  })

  test('gives up on a server that never answers', async () => {
    const s = await server('silent')
    const at = Date.now()
    await expect(sendSmtp(cfg({ port: s.port }), mail)).rejects.toThrow('Could not reach')
    expect(Date.now() - at).toBeLessThan(15_000)
  }, 20_000)

  test('headers cannot be injected', async () => {
    const s = await server('none')
    const c = cfg({ port: s.port, secure: 'none' })
    await sendSmtp(c, { ...mail, subject: 'Hi\r\nBcc: evil@example.com\r\n\r\nbody' })
    const [m] = await mails(s, 1)
    expect(m!.data).toMatch(/^Subject: Hi Bcc: evil@example.com body$/m)
    expect(m!.data).not.toMatch(/^Bcc:/m)
    expect(m!.to).toEqual(['<bea@example.com>'])
    for (const to of ['a@example.com\r\nBcc: x@example.com', 'a@example.com, b@example.com', 'a@example.com> RCPT TO:<b@example.com', 'x <a@example.com>']) await expect(sendSmtp(c, { ...mail, to })).rejects.toThrow('not an email address')
    await expect(sendSmtp({ ...c, from: 'P\nBcc: x@example.com <p@example.com>' }, mail)).rejects.toThrow('mail.from')
    await expect(sendSmtp({ ...c, replyTo: 'a@example.com, b@example.com' }, mail)).rejects.toThrow('mail.replyTo')
    await expect(sendSmtp({ ...c, host: 'localhost\r\nx' }, mail)).rejects.toThrow('mail.host')
    expect(await mails(s, 1)).toHaveLength(1)
  })

  test('mailbox reads names and plain addresses', () => {
    expect(mailbox('Panel <panel@example.com>')).toEqual({ name: 'Panel', address: 'panel@example.com' })
    expect(mailbox('"My Panel" <panel@example.com>')).toEqual({ name: 'My Panel', address: 'panel@example.com' })
    expect(mailbox('panel@example.com')).toEqual({ name: '', address: 'panel@example.com' })
    for (const bad of ['', 'x', 'a@b@c', 'a b@example.com', '<a@example.com', 'x\u0000@example.com']) expect(mailbox(bad)).toBeNull()
  })
})

describe('smtp from the panel', () => {
  test('settings, send test and panel mail all use it', async () => {
    const u = await user({ username: 'boss', admin: true })
    const cookie = await signIn(u.id)
    const s = await server('starttls', [...tls(), ...LOGIN])
    const put = await api('PUT', '/admin/settings', { cookie, body: { mail: { provider: 'smtp', host: 'localhost', port: s.port, secure: 'starttls', user: 'panel@example.com', password: 'p@ss word', from: 'Panel <panel@example.com>' } } })
    expect(put.status).toBe(200)
    expect(JSON.stringify(put.data)).not.toContain('p@ss word')
    expect(await mailReady()).toBe(true)
    const t = await api('POST', '/admin/settings/mail/test', { cookie, body: { to: 'bea@example.com' } })
    expect(t).toMatchObject({ status: 200, data: { sent: true } })
    expect(await deliver(linkMail('kim@example.com', 'Reset your password', 'Someone asked.', 'Choose', 'https://panel.example.com/reset'))).toBe('sent')
    expect((await mails(s, 2)).map((e) => e.to)).toEqual([['<bea@example.com>'], ['<kim@example.com>']])
  })

  test('bad settings are refused', async () => {
    const u = await user({ username: 'boss', admin: true })
    const set = (mail: Record<string, unknown>) => updateSettings({ mail }, u.id)
    await expect(set({ host: 'bad host' })).rejects.toThrow('mail.host')
    await expect(set({ replyTo: 'a@example.com\nBcc: b@example.com' })).rejects.toThrow('mail.replyTo')
    await expect(set({ from: 'a\nb <a@example.com>' })).rejects.toThrow('mail.from')
    await expect(set({ provider: 'smtp', host: 'mail.example.com', user: 'a', secure: 'none' })).rejects.toThrow('needs TLS')
  })
})
