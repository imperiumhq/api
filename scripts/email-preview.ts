import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { CDN, linkMail, mails, theme, type Brand, type Mail } from '../src/lib/mail'

const out = resolve(process.argv[2] ?? 'email-preview')
const images = process.argv[3]
mkdirSync(out, { recursive: true })

const link = (p: string) => `https://panel.example.com/#${p}`
const list: Record<string, Mail> = {
  welcome: mails.verify('alex@example.com', 'alex', link('/verify-email?token=preview-token'), true),
  verify: mails.verify('alex@example.com', 'alex', link('/verify-email?token=preview-token')),
  reset: mails.reset('alex@example.com', 'alex', link('/reset?token=preview-token')),
  'server-access': mails.serverAccess('alex@example.com', 'mara', 'Rust Main', link('/servers/abc123')),
  'server-invite': mails.serverInvite('alex@example.com', 'mara', 'Rust Main', 7, link('/register?invite=preview-token&email=alex%40example.com')),
  'email-change': mails.emailChange('alex@new.example', 'alex', link('/verify-email?token=preview-token')),
  'email-changing': mails.emailChanging('alex@example.com', 'alex@new.example'),
  'account-invite': mails.accountInvite('alex@example.com', 'Alex', link('/reset?token=preview-token')),
  test: mails.test('alex@example.com'),
  'link-mail': linkMail('alex@example.com', 'Open your server', 'Something happened on your server.', 'Open the server', link('/servers/abc123')),
}

const brands: Record<string, Brand> = {
  imperium: { name: 'Imperium', url: 'https://panel.example.com', logo: '', accent: '', label: true },
  acme: { name: 'Acme Hosting', url: 'https://panel.acme.example', logo: '', accent: '#0f766e', label: true },
  'acme-logo': { name: 'Acme Hosting', url: 'https://panel.acme.example', logo: `${CDN}/logo-white.png`, accent: '#7c3aed', label: false },
}

let n = 0
for (const [b, brand] of Object.entries(brands)) {
  for (const [k, m] of Object.entries(list)) {
    if (b !== 'imperium' && !['reset', 'server-invite', 'test'].includes(k)) continue
    const r = theme(brand, m.compose!(brand))
    const html = images ? r.html.replaceAll(CDN, `file://${resolve(images)}`) : r.html
    writeFileSync(join(out, `api-${b}-${k}.html`), html)
    writeFileSync(join(out, `api-${b}-${k}.txt`), `Subject: ${r.subject}\n\n${r.text}\n`)
    n++
  }
}
console.log(`${n} mails in ${out}`)
