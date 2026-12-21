import { expect, test } from 'bun:test'
import { fullAdminOnly } from '../src/lib/staff'

const was = { general: { name: 'A', url: 'https://a.example.com' }, mail: { from: 'a@example.com', key: { set: true } }, security: { staffTwoFactor: false } }

test('a settings role may save the page without touching what signs people in', () => {
  expect(fullAdminOnly({ mail: { from: 'a@example.com', key: { set: true } }, general: { name: 'B' } }, was, { ...was, general: { name: 'B', url: 'https://a.example.com' } })).toBeNull()
})

test('mail, the address and the staff rules need a full admin', () => {
  expect(fullAdminOnly({}, was, { ...was, mail: { from: 'b@example.com', key: { set: true } } })).toContain('mail')
  expect(fullAdminOnly({ mail: { key: 'another' } }, was, was)).toContain('mail')
  expect(fullAdminOnly({}, was, { ...was, general: { name: 'A', url: 'https://evil.example.com' } })).toContain('address')
  expect(fullAdminOnly({}, was, { ...was, security: { staffTwoFactor: true } })).toContain('staff')
})
