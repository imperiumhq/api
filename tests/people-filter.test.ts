import { describe, expect, test } from 'bun:test'
import { peopleFilter } from '../src/lib/people-list'

const read = (q: Record<string, string | undefined>) => peopleFilter((k) => q[k])

describe('the filter', () => {
  test('takes what the page sends', () => {
    expect(read({})).toEqual({ q: null, status: null, role: null, twoFactor: null })
    expect(read({ q: ' 100%_\\ ', status: 'invited', role: '12', twoFactor: 'off' })).toEqual({ q: '%100\\%\\_\\\\%', status: 'invited', role: { id: '12' }, twoFactor: false })
    expect(read({ role: 'staff', twoFactor: 'on' })).toMatchObject({ role: 'staff', twoFactor: true })
  })

  test('refuses what it does not know', () => {
    for (const q of [{ status: 'gone' }, { role: 'x' }, { role: '1;2' }, { twoFactor: 'yes' }]) expect(() => read(q)).toThrow()
  })
})
