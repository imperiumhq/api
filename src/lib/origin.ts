import type { Context, MiddlewareHandler } from 'hono'
import { getCookie } from 'hono/cookie'
import { COOKIE, INTERNAL } from './auth'
import { ApiError } from './http'
import { siteUrl } from './mail'
import { RETURN_COOKIE } from './sessions'

const READS = new Set(['GET', 'HEAD', 'OPTIONS'])
const FROM_ELSEWHERE = /^\/api\/auth\/sso\/[^/]+\/callback\/?$/
const SIGN_IN = /^\/api\/auth(\/|$)/i

const originOf = (url: string | undefined) => {
  try {
    return url ? new URL(url) : null
  } catch {
    return null
  }
}

async function ours(c: Context) {
  const site = c.req.header('sec-fetch-site')
  if (site === 'same-origin' || site === 'none') return true
  const text = c.req.header('origin')
  if (text === undefined) return site === undefined
  const from = originOf(text)
  if (!from) return false
  const at = originOf(`${from.protocol}//${c.req.header('host') ?? ''}`)
  if (site === undefined && at && at.host === from.host) return true
  return [process.env.PANEL_URL, await siteUrl()].some((u) => originOf(u)?.origin === from.origin)
}

export const ownPages: MiddlewareHandler = async (c, next) => {
  if (READS.has(c.req.method) || (c.env as Record<symbol, unknown> | undefined)?.[INTERNAL] || FROM_ELSEWHERE.test(c.req.path)) return next()
  if (c.req.header('authorization')?.startsWith('Bearer ')) return next()
  const signedIn = getCookie(c, COOKIE) || getCookie(c, RETURN_COOKIE)
  if ((signedIn || SIGN_IN.test(c.req.path)) && !(await ours(c)))
    throw new ApiError(403, 'other_site', 'This came from another page than the panel, so it was not done. If you use the panel through a proxy, set PANEL_URL to the address you open.')
  await next()
}
