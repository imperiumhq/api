import { expect, test } from 'bun:test'
import { activityFilter, kindOf } from '../src/lib/activity-list'
import { announcementInput, stateOf } from '../src/lib/announcements'

test('an announcement needs a title and a sensible window', () => {
  const a = announcementInput({ title: 'Maintenance', nodes: ['1'], startsAt: '2027-01-01T10:00:00Z', endsAt: '2027-01-01T12:00:00Z' })
  expect(a).toMatchObject({ title: 'Maintenance', tone: 'info', audience: 'everyone', nodes: [], dismissible: true })
  expect(announcementInput({ title: 'x', audience: 'servers', nodes: ['1', '1'], games: ['rust'] })).toMatchObject({ nodes: ['1'], games: ['rust'] })
  for (const b of [{}, { title: 'x', tone: 'loud' }, { title: 'x', audience: 'enemies' }, { title: 'x', link: { url: 'javascript:alert(1)' } }, { title: 'x', startsAt: '2027-01-02T00:00:00Z', endsAt: '2027-01-01T00:00:00Z' }, { title: 'x', audience: 'servers', nodes: ["1'"] }]) expect(() => announcementInput(b)).toThrow()
})

test('an announcement is planned, showing or over', () => {
  const now = Date.parse('2027-01-01T11:00:00Z')
  expect(stateOf('2027-01-01T12:00:00Z', null, now)).toBe('planned')
  expect(stateOf('2027-01-01T10:00:00Z', null, now)).toBe('showing')
  expect(stateOf('2027-01-01T10:00:00Z', '2027-01-01T11:00:00Z', now)).toBe('over')
})

test('activity filters', () => {
  const f = (q: Record<string, string>) => activityFilter((n) => q[n], { cursor: null, limit: 50 })
  expect(f({ kind: 'signin', q: '50%', failed: '1' })).toMatchObject({ kind: 'signin', search: '%50\\%%', failed: true })
  for (const q of [{ kind: 'all' }, { actor: 'mara' }, { ip: "1'" }, { since: 'soon' }]) expect(() => f(q as unknown as Record<string, string>)).toThrow()
  expect(['auth.login', 'account.password', 'server.create', 'people.add'].map(kindOf)).toEqual(['signin', 'account', 'server', 'server'])
})
