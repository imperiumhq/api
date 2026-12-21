import { beforeEach, expect, test } from 'bun:test'
import { sql } from '../src/lib/db'
import { outbox, pages, siteLink } from '../src/lib/mail'
import { resetLimits } from '../src/lib/ratelimit'
import { api, user, world } from './helpers'

beforeEach(() => {
  resetLimits()
  outbox.length = 0
})

const open = ['login', 'signup', '2fa', 'forgot', 'reset', 'verify', 'invite', 'claim']
const pageOf = (link: string) => new URL(link).hash.replace(/^#\/?/, '').split('?')[0]!

test('every link in an email opens a page the panel has', async () => {
  for (const path of [pages.signup('t', 'a@example.com'), pages.verify('t'), pages.reset('t'), pages.join('t'), pages.twoFactor]) expect(open).toContain(pageOf(await siteLink(path)))
  const w = await world()
  await sql`insert into panel_settings (key, value) values ('registration', '"open"'::jsonb)`
  await user({ username: 'mara' })
  await api('POST', '/servers/smp00001/people', { cookie: w.cookie, body: { email: 'friend+smp@example.com', permissions: ['console.read'] } })
  await api('POST', '/auth/forgot', { body: { email: 'mara@example.com' } })
  await api('POST', '/auth/register', { body: { username: 'newbie', email: 'newbie@example.com', password: 'a long password' } })
  expect(outbox.map((m) => pageOf(m.link!)).sort()).toEqual(['reset', 'signup', 'verify'])
  const invite = outbox.find((m) => m.link!.includes('signup'))!
  expect(new URLSearchParams(new URL(invite.link!).hash.split('?')[1]).get('email')).toBe('friend+smp@example.com')
})

test('links use the address in the settings when the server has none', async () => {
  await sql`insert into panel_settings (key, value) values ('general', ${{ name: 'Hosting', url: 'https://panel.example.com' }})`
  const env = process.env.PANEL_URL
  delete process.env.PANEL_URL
  expect(await siteLink(pages.verify('t'))).toBe('https://panel.example.com/#/verify?token=t')
  process.env.PANEL_URL = 'https://fixed.example.com/'
  expect(await siteLink(pages.verify('t'))).toBe('https://fixed.example.com/#/verify?token=t')
  if (env === undefined) delete process.env.PANEL_URL
  else process.env.PANEL_URL = env
})
