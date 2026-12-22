import { expect, test } from 'bun:test'
import { matches } from '../src/lib/pattern'
import { check } from '../src/lib/rules'

const same = (re: RegExp, values: string[]) => {
  for (const v of values) expect([re.source, re.flags, v, matches(re, v)]).toEqual([re.source, re.flags, v, re.test(v)])
}

test('it answers like the built-in engine', () => {
  same(/^([\w\d._-]+)(\.jar)$/, ['server.jar', 'a-b_c.1.jar', '.jar', 'server.zip', '', 'x/y.jar', 'server.jar\n'])
  same(/^(latest|(\d+\.)*\d+)$/, ['latest', '1.21.4', '1.', '1..2', 'late', '7'])
  same(/^(true|false)$/i, ['TRUE', 'false', 'falsey'])
  same(/^[a-zA-Z0-9 _\-\]\\]{1,8}$/, ['a b_c-]\\', '', '123456789', 'ä'])
  same(/^(?!.*\.\.)[^\/:*?"<>|]+$/, ['ok', 'a..b', 'a/b', '..'])
  same(/^(?=.*[A-Z])(?=.*\d).{4,}$/, ['Abc1', 'abc1', 'A1', 'ABCDEF', '1aaaZ'])
  same(/^-?\d{1,3}(?:,\d{3})*(?:\.\d+)?$/, ['1,000.5', '-12', '1,00', '1234', '.5'])
  same(/\bcat\b|dog$/, ['a cat here', 'concat', 'hotdog', 'dogs'])
  same(/^a{2}b{0,2}c{1,}$/, ['aabbc', 'aac', 'abc', 'aabbbc', 'aaccc'])
  same(/^\p{L}+$/u, ['Grüße', 'abc1', ''])
  same(/^.$/u, ['😀', 'a', '\n'])
  same(/^.$/s, ['\n', 'ab'])
  same(/^b$/m, ['a\nb\nc', 'abc'])
  same(/^(?<v>x|y)z?\/$/, ['x/', 'yz/', 'z/'])
  same(/^(a*)*$/, ['', 'aaa', 'aab'])
  same(/(a|)+b/, ['b', 'aab', 'aa'])
  same(/^\x41\u0042[\x43-\u0045]\t$/, ['ABC\t', 'ABF\t'])
  same(new RegExp(''), ['', 'a'])
  same(/a{,2}/, ['a{,2}', 'aa'])
  same(/^[^]$/, ['x', ''])
  same(/^https?:\/\/[^\s$.?#].[^\s]*$/i, ['https://example.com/x', 'http://', 'HTTP://a.b'])
})

test('patterns that take the built-in engine forever are quick', () => {
  const start = performance.now()
  expect(matches(/^(a+)+$/, `${'a'.repeat(4000)}!`)).toBe(false)
  expect(matches(/^(a|a)*$/, `${'a'.repeat(4000)}!`)).toBe(false)
  expect(matches(/a*a*a*a*b/, 'a'.repeat(4096))).toBe(false)
  expect(matches(/(?=.*x)(?=.*y)z/, 'a'.repeat(4096))).not.toBe(true)
  expect(matches(/^(((a{0,99}){0,99}){0,99})$/, 'a')).toBeNull()
  expect(performance.now() - start).toBeLessThan(3000)
})

test('what it can not promise to finish has no answer', () => {
  expect(matches(/(a)\1/, 'aa')).toBeNull()
  expect(matches(/(?<=a)b/, 'ab')).toBeNull()
  expect(matches(/a/, 'a'.repeat(4097))).toBeNull()
})

test('rules of a template say so instead of hanging', () => {
  expect(check('server.jar', 'required|regex:/^([\\w\\d._-]+)(\\.jar)$/', 'Jar')).toBeNull()
  expect(check('server.zip', 'required|regex:/^([\\w\\d._-]+)(\\.jar)$/', 'Jar')).toBe("Jar isn't in the right format.")
  expect(check('bad', 'not_regex:/^bad$/', 'Word')).toBe("Word isn't in the right format.")
  expect(check(`${'a'.repeat(2000)}!`, 'regex:/^(a+)+$/', 'Word')).toBe("Word isn't in the right format.")
  expect(check('aa', 'regex:/^(a)\\1$/', 'Word')).toContain('can not be checked')
})
