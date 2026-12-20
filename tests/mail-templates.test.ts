import { describe, expect, test } from 'bun:test'
import { finish, linkMail, mails, outbox, send, type Mail } from '../src/lib/mail'
import { updateSettings } from '../src/lib/settings'
import { user } from './helpers'
import { install } from './licensing'

const evil = '<script>alert(1)</script>'
const url = 'http://panel.test/#/reset?token=abc123'

const all = (): Record<string, [Mail, string | null]> => ({
  verify: [mails.verify('a@example.com', evil, url), url],
  welcome: [mails.verify('a@example.com', evil, url, true), url],
  reset: [mails.reset('a@example.com', evil, url), url],
  serverAccess: [mails.serverAccess('a@example.com', evil, evil, url), url],
  serverInvite: [mails.serverInvite('a@example.com', evil, evil, 7, url), url],
  emailChange: [mails.emailChange('a@example.com', evil, url), url],
  emailChanging: [mails.emailChanging('a@example.com', `x${evil}@example.com`), null],
  accountInvite: [mails.accountInvite('a@example.com', evil, url), url],
  test: [mails.test('a@example.com'), null],
  linkMail: [linkMail('a@example.com', 'Subject', evil, 'Open', url, 'Outro'), url],
})

async function admin() {
  return (await user({ admin: true })).id
}

describe('mail templates', () => {
  for (const name of Object.keys(all())) {
    test(`${name} renders, escapes and links`, async () => {
      const [draft, link] = all()[name]!
      const m = await finish(draft)
      expect(m.html).toStartWith('<!DOCTYPE html>')
      expect(m.html!.length).toBeLessThan(100_000)
      expect(m.text.length).toBeGreaterThan(20)
      expect(m.html).not.toContain('<script>')
      if (m.text.includes(evil)) expect(m.html).toContain('&#60;script&#62;')
      expect(m.subject + m.text + m.html).not.toContain('\u2014')
      if (link) {
        expect(m.text).toContain(link)
        expect(m.html).toContain(`href="${link}"`)
      }
      expect(m.html).toContain('cdn.imperiumpanel.com/@v1.2.0/email/header-band.png')
      expect(m.text).toContain('Sent by your Imperium panel')
    })
  }

  test('security mails keep the not you guidance', async () => {
    for (const k of ['reset', 'emailChange', 'emailChanging']) expect((await finish(all()[k]![0])).text.toLowerCase()).toContain('not you')
  })

  test('the outbox keeps text, html and the link', async () => {
    outbox.length = 0
    await send(mails.reset('bea@example.com', 'bea', url))
    expect(outbox[0]!.text).toContain('token=abc123')
    expect(outbox[0]!.html).toContain('token=abc123')
    expect(outbox[0]!.link).toBe(url)
    expect(outbox[0]!.compose).toBeUndefined()
  })

  test('a white label name, logo and accent replace the Imperium header', async () => {
    await updateSettings({ general: { name: 'Acme <Servers>', url: 'https://panel.acme.test' }, branding: { logo: 'https://cdn.acme.test/logo.png', accent: '#ff5500' } }, await admin())
    const m = await finish(mails.reset('a@example.com', 'bea', url))
    expect(m.html).not.toContain('header-band.png')
    expect(m.html).toContain('src="https://cdn.acme.test/logo.png"')
    expect(m.html).toContain('alt="Acme &#60;Servers&#62;"')
    expect(m.html).toContain('bgcolor="#ff5500"')
    expect(m.text).toContain('Acme <Servers> account bea')
    expect(m.text).toContain('Acme <Servers> · panel.acme.test')
    expect(m.text).toContain('Sent by Acme <Servers>, powered by Imperium')
  })

  test('an accent without a logo shows the name, dark ink on a light accent', async () => {
    await updateSettings({ general: { name: 'Sunny' }, branding: { accent: '#ffe066' } }, await admin())
    const m = await finish(mails.test('a@example.com'))
    expect(m.subject).toBe('Sunny test mail')
    expect(m.html).toContain('bgcolor="#ffe066"')
    expect(m.html).toContain('color:#171717;">Sunny</span>')
  })

  test('a bad accent stored in settings is ignored', async () => {
    await updateSettings({ branding: { accent: 'red;x:"' } }, await admin())
    const m = await finish(mails.test('a@example.com'))
    expect(m.html).not.toContain('red;x')
    expect(m.html).toContain('header-band.png')
  })

  test('the powered by line goes only with a white label license', async () => {
    const id = await admin()
    await updateSettings({ general: { name: 'Acme' }, branding: { hideAttribution: true } }, id)
    expect((await finish(mails.test('a@example.com'))).text).toContain('powered by Imperium')
    await install({ features: ['white-label'] })
    const m = await finish(mails.test('a@example.com'))
    expect(m.text).not.toContain('Imperium')
    expect(m.html).not.toContain('powered by')
    expect(m.html).not.toContain('logo-white.png')
    expect(m.html).toContain('>Acme</span>')
  })
})
