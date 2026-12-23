export type Cron = { minute: number[]; hour: number[]; day: number[]; month: number[]; weekday: number[]; dayAny: boolean; weekdayAny: boolean }

const aliases: Record<string, string> = {
  '@hourly': '0 * * * *',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@weekly': '0 0 * * 0',
  '@monthly': '0 0 1 * *',
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
const LABELS = ['minute', 'hour', 'day of month', 'month', 'day of week']

export class CronError extends Error {}

function field(text: string, min: number, max: number, names: string[], label: string): number[] {
  const bad = () => new CronError(`The ${label} part "${text}" isn't valid.`)
  const value = (s: string) => {
    const i = names.indexOf(s.toLowerCase())
    if (i >= 0) return i + min
    if (!/^\d+$/.test(s)) throw bad()
    return Number(s)
  }
  const set = new Set<number>()
  for (const part of text.split(',')) {
    if (!part) throw bad()
    const [range, stepText, extra] = part.split('/')
    if (extra !== undefined) throw bad()
    let step = 1
    if (stepText !== undefined) {
      if (!/^\d+$/.test(stepText) || Number(stepText) === 0) throw bad()
      step = Number(stepText)
    }
    let lo: number
    let hi: number
    if (range === '*') [lo, hi] = [min, max]
    else if (range.includes('-')) {
      const [a, b, more] = range.split('-')
      if (more !== undefined || !a || !b) throw bad()
      ;[lo, hi] = [value(a), value(b)]
    } else {
      lo = value(range)
      hi = stepText !== undefined ? max : lo
    }
    if (lo < min || hi > max || lo > hi) throw new CronError(`The ${label} part "${text}" is out of range (${min} to ${max}).`)
    for (let v = lo; v <= hi; v += step) set.add(v)
  }
  return [...set].sort((a, b) => a - b)
}

export function parse(text: string): Cron {
  const t = text.trim().replace(/\s+/g, ' ')
  const expanded = aliases[t.toLowerCase()] ?? t
  const parts = expanded.split(' ')
  if (parts.length !== 5) throw new CronError('A schedule needs 5 parts: minute, hour, day of month, month and day of week.')
  const weekday = field(parts[4], 0, 7, DAYS, LABELS[4]).map((d) => (d === 7 ? 0 : d))
  return {
    minute: field(parts[0], 0, 59, [], LABELS[0]),
    hour: field(parts[1], 0, 23, [], LABELS[1]),
    day: field(parts[2], 1, 31, [], LABELS[2]),
    month: field(parts[3], 1, 12, MONTHS, LABELS[3]),
    weekday: [...new Set(weekday)].sort((a, b) => a - b),
    dayAny: parts[2] === '*',
    weekdayAny: parts[4] === '*',
  }
}

const DAY = 86_400_000

function twoDaysInARow(c: Cron) {
  let before = false
  for (let i = 0; i <= 366 * 8; i++) {
    const d = new Date(Date.UTC(2024, 0, 1) + i * DAY)
    const [day, weekday] = [c.day.includes(d.getUTCDate()), c.weekday.includes(d.getUTCDay())]
    const now = c.month.includes(d.getUTCMonth() + 1) && (c.dayAny || c.weekdayAny ? day && weekday : day || weekday)
    if (now && before) return true
    before = now
  }
  return false
}

export function minutesBetween(text: string) {
  const c = parse(text)
  const times = c.hour.flatMap((h) => c.minute.map((m) => h * 60 + m))
  let least = 1440
  for (let i = 1; i < times.length; i++) least = Math.min(least, times[i]! - times[i - 1]!)
  const overnight = 1440 - times.at(-1)! + times[0]!
  return overnight < least && twoDaysInARow(c) ? overnight : least
}

export function normalise(text: string) {
  parse(text)
  return text.trim().replace(/\s+/g, ' ')
}

export function validTimezone(tz: string) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return true
  } catch {
    return false
  }
}

const formats = new Map<string, Intl.DateTimeFormat>()
function format(tz: string) {
  let f = formats.get(tz)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
    formats.set(tz, f)
  }
  return f
}

type Wall = { year: number; month: number; day: number; hour: number; minute: number }

function wall(tz: string, at: number): Wall {
  const p: Record<string, number> = {}
  for (const part of format(tz).formatToParts(new Date(at))) if (part.type !== 'literal') p[part.type] = Number(part.value)
  return { year: p.year, month: p.month, day: p.day, hour: p.hour % 24, minute: p.minute }
}

export function offsetMinutes(tz: string, at: number) {
  const w = wall(tz, at)
  const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute)
  return Math.round((asUtc - Math.floor(at / 60_000) * 60_000) / 60_000)
}

function instant(tz: string, w: Wall): number | null {
  const local = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute)
  let guess = local - offsetMinutes(tz, local) * 60_000
  guess = local - offsetMinutes(tz, guess) * 60_000
  const back = wall(tz, guess)
  if (back.year !== w.year || back.month !== w.month || back.day !== w.day || back.hour !== w.hour || back.minute !== w.minute) return null
  return guess
}

function dayMatches(c: Cron, year: number, month: number, day: number) {
  const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay()
  const d = c.day.includes(day)
  const wd = c.weekday.includes(dow)
  if (c.dayAny && c.weekdayAny) return true
  if (c.dayAny) return wd
  if (c.weekdayAny) return d
  return d || wd
}

export function nextRun(cron: string | Cron, tz = 'UTC', from: Date = new Date()): Date | null {
  const c = typeof cron === 'string' ? parse(cron) : cron
  const after = from.getTime()
  const start = wall(tz, after)
  let cursor = Date.UTC(start.year, start.month - 1, start.day)
  for (let i = 0; i < 366 * 5; i++, cursor += 86_400_000) {
    const d = new Date(cursor)
    const year = d.getUTCFullYear()
    const month = d.getUTCMonth() + 1
    const day = d.getUTCDate()
    if (!c.month.includes(month) || !dayMatches(c, year, month, day)) continue
    for (const hour of c.hour) {
      for (const minute of c.minute) {
        const at = instant(tz, { year, month, day, hour, minute })
        if (at !== null && at > after) return new Date(at)
      }
    }
  }
  return null
}

const join = (xs: number[]) => xs.join(',')
const sorted = (xs: Iterable<number>) => [...new Set(xs)].sort((a, b) => a - b)
const wrap = (n: number, size: number) => ((n % size) + size) % size

export function utcCron(cron: string, tz: string, at: Date = new Date()): string | null {
  const text = normalise(cron)
  const offset = offsetMinutes(tz, at.getTime())
  if (offset === 0) return text
  const c = parse(text)
  const parts = (aliases[text.toLowerCase()] ?? text).split(' ') as [string, string, string, string, string]
  const anyDay = parts[2] === '*' && parts[3] === '*' && parts[4] === '*'
  if (c.hour.length === 24 && anyDay) return offset % 60 === 0 ? text : [join(sorted(c.minute.map((m) => wrap(m - offset, 60)))), '*', '*', '*', '*'].join(' ')
  const moved = c.hour.flatMap((h) => c.minute.map((m) => h * 60 + m - offset))
  const minutes = sorted(moved.map((t) => wrap(t, 60)))
  const hours = sorted(moved.map((t) => Math.floor(wrap(t, 1440) / 60)))
  if (minutes.length * hours.length !== moved.length) return null
  const minuteText = offset % 60 === 0 ? parts[0] : join(minutes)
  if (anyDay) return [minuteText, join(hours), '*', '*', '*'].join(' ')
  const days = sorted(moved.map((t) => Math.floor(t / 1440)))
  if (days.length !== 1) return null
  if (days[0] === 0) return [minuteText, join(hours), parts[2], parts[3], parts[4]].join(' ')
  if (parts[2] !== '*' || parts[3] !== '*') return null
  return [minuteText, join(hours), '*', '*', join(sorted(c.weekday.map((w) => wrap(w + days[0]!, 7))))].join(' ')
}

export const toUtc = (cron: string, tz: string, at: Date = new Date()): string => utcCron(cron, tz, at) ?? normalise(cron)
