import { expect, test } from 'bun:test'
import { mails } from '../src/lib/mail'
import { clean, mailFilter } from '../src/lib/mail-log'

test('links keep only the host, and tokens and keys go', () => {
  const token = 'q7X2abcDEF0123456789abcdefGHIJKLmnop4567'
  expect(clean(`550 see https://panel.example.com/#/reset?token=${token} now`)).toBe('550 see https://panel.example.com now')
  expect(clean(`refused token=${token}`)).toBe('refused token=[hidden]')
  expect(clean(`odd ${token} text`)).toBe('odd [hidden] text')
  expect(clean('API key re_live_abcdef123 is invalid')).toBe('API key [key] is invalid')
})

test('normal answers of a provider stay readable', () => {
  const said = 'Resend refused the mail: The example.com domain is not verified. Please, add and verify your domain.'
  expect(clean(said)).toBe(said)
  expect(clean('a\n b\t c')).toBe('a b c')
  expect(clean('x'.repeat(900))).toHaveLength(500)
})

test('every mail says what it is', () => {
  expect(mails.reset('a@example.com', 'sam', 'https://x').kind).toBe('reset')
  expect(mails.accountInvite('a@example.com', 'sam', 'https://x').kind).toBe('accountInvite')
  expect(mails.verify('a@example.com', 'sam', 'https://x').kind).toBe('verify')
  expect(mails.test('a@example.com').kind).toBe('test')
})

test('the filter refuses what it does not know', () => {
  expect(mailFilter((k) => ({ q: ' 50% ', state: 'failed' })[k as 'q'])).toEqual({ q: '%50\\%%', state: 'failed', user: null })
  expect(() => mailFilter((k) => (k === 'state' ? 'lost' : undefined))).toThrow()
  expect(() => mailFilter((k) => (k === 'user' ? 'sam' : undefined))).toThrow()
})
