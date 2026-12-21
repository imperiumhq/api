import type { NoticeKind, NotificationPref, QuietHours } from '../../contract/types'

export const noticeKinds = ['crash', 'backup', 'update', 'login', 'invite', 'node'] as const satisfies readonly NoticeKind[]
export const staffKinds = ['plugin'] as const satisfies readonly NoticeKind[]

const quietByMail: NoticeKind[] = ['update']

export const prefOf = (event: NoticeKind, saved?: { email: boolean; push: boolean; discord: boolean }): NotificationPref => ({
  event,
  email: saved?.email ?? !quietByMail.includes(event),
  push: saved?.push ?? true,
  discord: saved?.discord ?? false,
})

const minutes = (clock: string) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3))

export function quietUntil(q: QuietHours | null | undefined, now: Date): Date | null {
  if (!q) return null
  let local: string
  try {
    local = new Intl.DateTimeFormat('en-GB', { timeZone: q.tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now)
  } catch {
    return null
  }
  const at = minutes(local)
  const from = minutes(q.from)
  const to = minutes(q.to)
  const inside = from < to ? at >= from && at < to : at >= from || at < to
  if (!inside) return null
  const wait = (to - at + 1440) % 1440
  return new Date(Math.floor(now.getTime() / 60_000) * 60_000 + wait * 60_000)
}

export const GAP_MINUTES = 5
export const MAX_TRIES = 6

export const retryIn = (tries: number) => Math.min(6 * 60, 2 ** tries)

export function browserName(ua: string) {
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'A browser we do not know'
  const os = /iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : ''
  return os ? `${browser} on ${os}` : browser
}
