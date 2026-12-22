import { matches } from './pattern'

export type Rule = { name: string; args: string[] }

export function parseRules(text: string): Rule[] {
  const out: Rule[] = []
  let i = 0
  const s = text.trim()
  while (i < s.length) {
    let end = s.indexOf('|', i)
    const head = s.slice(i, end === -1 ? undefined : end)
    const m = head.match(/^(not_regex|regex):(.)/)
    if (m) {
      const start = i + m[0].length - 1
      const delim = m[2]
      let q = start + 1
      let found = -1
      while (q < s.length) {
        const at = s.indexOf(delim, q)
        if (at === -1) break
        if (s[at - 1] !== '\\' && /^[a-zA-Z]*(\||$)/.test(s.slice(at + 1))) {
          found = at
          break
        }
        q = at + 1
      }
      if (found !== -1) {
        const flags = s.slice(found + 1).match(/^[a-zA-Z]*/)![0]
        out.push({ name: m[1], args: [s.slice(start, found + 1 + flags.length)] })
        i = found + 1 + flags.length + 1
        continue
      }
      out.push({ name: m[1], args: [s.slice(start)] })
      break
    }
    const part = head.trim()
    if (part) {
      const colon = part.indexOf(':')
      out.push(colon === -1 ? { name: part.toLowerCase(), args: [] } : { name: part.slice(0, colon).toLowerCase(), args: part.slice(colon + 1).split(',') })
    }
    if (end === -1) break
    i = end + 1
  }
  return out
}

export function phpRegex(source: string): RegExp | null {
  const delim = source[0]
  if (!delim || /[a-zA-Z0-9\\\s]/.test(delim)) return null
  const close = { '(': ')', '{': '}', '[': ']', '<': '>' }[delim] ?? delim
  const at = source.lastIndexOf(close)
  if (at <= 0) return null
  const body = source.slice(1, at)
  const flags = [...new Set(source.slice(at + 1).replace(/[^imsu]/g, ''))].join('')
  try {
    return new RegExp(body, flags)
  } catch {
    return null
  }
}

export const VALUE_MAX = 4096

export const uncheckable = (label: string, v: string) => (v.length > VALUE_MAX ? `${label} must be at most ${VALUE_MAX} characters.` : `${label} has a rule that can not be checked safely. An admin has to simplify it in the template.`)

const isInt = (v: string) => /^[+-]?\d+$/.test(v)
const isNum = (v: string) => /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(v)
const bools = ['true', 'false', '1', '0']

export function check(value: string | null | undefined, rules: string, label: string): string | null {
  const list = parseRules(rules)
  const has = (n: string) => list.some((r) => r.name === n)
  const v = value ?? ''
  if (v === '') {
    if (has('required')) return `${label} is required.`
    return null
  }
  const numeric = has('integer') || has('numeric')
  for (const r of list) {
    const a = r.args
    switch (r.name) {
      case 'string':
        break
      case 'integer':
        if (!isInt(v)) return `${label} must be a whole number.`
        break
      case 'numeric':
        if (!isNum(v)) return `${label} must be a number.`
        break
      case 'boolean':
        if (!bools.includes(v.toLowerCase())) return `${label} must be true or false.`
        break
      case 'in':
        if (!a.includes(v)) return `${label} must be one of ${a.join(', ')}.`
        break
      case 'not_in':
        if (a.includes(v)) return `${label} can't be ${v}.`
        break
      case 'min': {
        const n = Number(a[0])
        if (numeric ? Number(v) < n : v.length < n) return numeric ? `${label} must be at least ${n}.` : `${label} must be at least ${n} characters.`
        break
      }
      case 'max': {
        const n = Number(a[0])
        if (numeric ? Number(v) > n : v.length > n) return numeric ? `${label} must be at most ${n}.` : `${label} must be at most ${n} characters.`
        break
      }
      case 'between': {
        const lo = Number(a[0])
        const hi = Number(a[1])
        const x = numeric ? Number(v) : v.length
        if (x < lo || x > hi) return numeric ? `${label} must be between ${lo} and ${hi}.` : `${label} must be ${lo} to ${hi} characters.`
        break
      }
      case 'size': {
        const n = Number(a[0])
        if (numeric ? Number(v) !== n : v.length !== n) return numeric ? `${label} must be ${n}.` : `${label} must be exactly ${n} characters.`
        break
      }
      case 'digits':
        if (!/^\d+$/.test(v) || v.length !== Number(a[0])) return `${label} must be ${a[0]} digits.`
        break
      case 'digits_between':
        if (!/^\d+$/.test(v) || v.length < Number(a[0]) || v.length > Number(a[1])) return `${label} must be ${a[0]} to ${a[1]} digits.`
        break
      case 'alpha':
        if (!/^\p{L}+$/u.test(v)) return `${label} can only have letters.`
        break
      case 'alpha_num':
        if (!/^[\p{L}\p{N}]+$/u.test(v)) return `${label} can only have letters and numbers.`
        break
      case 'alpha_dash':
        if (!/^[\p{L}\p{N}_-]+$/u.test(v)) return `${label} can only have letters, numbers, dashes and underscores.`
        break
      case 'url':
        try {
          new URL(v)
        } catch {
          return `${label} must be a web address.`
        }
        break
      case 'regex':
      case 'not_regex': {
        const re = phpRegex(a[0] ?? '')
        if (!re) break
        const hit = matches(re, v)
        if (hit === null) return uncheckable(label, v)
        if (r.name === 'regex' && !hit) return `${label} isn't in the right format.`
        if (r.name === 'not_regex' && hit) return `${label} isn't in the right format.`
        break
      }
    }
  }
  return null
}
