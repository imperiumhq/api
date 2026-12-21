import type { Context } from 'hono'
import { isDemo } from '../demo/mode'
import { ApiError, bad } from './http'
import { clientIp } from './ratelimit'
import { setting } from './settings'

const VERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'
const TIMEOUT_MS = 10_000

export const turnstile = { fetch: (url: string, init: RequestInit): Promise<Response> => fetch(url, init) }

export type CaptchaForm = 'login' | 'signup' | 'forgot'
type Keys = { enabled: boolean; siteKey: string; secret: string | null }
type Answer = { success?: boolean; action?: string; 'error-codes'?: string[] }

async function keys(): Promise<{ siteKey: string; secret: string } | null> {
  if (process.env.CAPTCHA_OFF === '1' || isDemo()) return null
  const s = await setting<Keys>('captcha')
  return s.enabled && s.siteKey && s.secret ? { siteKey: s.siteKey, secret: s.secret } : null
}

export async function captchaFor(): Promise<{ siteKey: string } | null> {
  const k = await keys()
  return k && { siteKey: k.siteKey }
}

async function ask(secret: string, response: string, ip: string | null): Promise<Answer> {
  let res: Response
  try {
    res = await turnstile.fetch(VERIFY, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret, response, ...(ip ? { remoteip: ip } : {}) }),
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch {
    throw new ApiError(503, 'captcha_down', 'The bot check could not be reached. Try again in a moment.')
  }
  const data = (await res.json().catch(() => null)) as Answer | null
  if (!data || typeof data !== 'object') throw new ApiError(503, 'captcha_down', 'The bot check did not answer. Try again in a moment.')
  return data
}

const wrongSecret = (a: Answer) => !!a['error-codes']?.some((e) => e === 'invalid-input-secret' || e === 'missing-input-secret')

export async function checkCaptcha(c: Context, given: unknown, form: CaptchaForm) {
  const k = await keys()
  if (!k) return
  if (typeof given !== 'string' || !given || given.length > 2048) throw new ApiError(422, 'captcha_required', 'Finish the bot check first.', 'captcha')
  const a = await ask(k.secret, given, clientIp(c))
  if (a.success && a.action === form) return
  if (wrongSecret(a)) {
    console.error('captcha: Cloudflare refuses the secret key. Set CAPTCHA_OFF=1 to sign in without the check, then fix it in the settings.')
    throw new ApiError(503, 'captcha_broken', 'The bot check is not set up right on this panel. Ask an admin to look at it.')
  }
  throw new ApiError(422, 'captcha_failed', 'The bot check did not pass. Try it again.', 'captcha')
}

export async function checkCaptchaKeys(input: unknown) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return
  const i = input as Record<string, unknown>
  const now = await setting<Keys>('captcha')
  const next = {
    enabled: i.enabled === undefined ? now.enabled : i.enabled === true,
    siteKey: i.siteKey === undefined ? now.siteKey : String(i.siteKey ?? '').trim(),
    secret: typeof i.secret === 'string' ? i.secret : i.secret === null ? null : now.secret,
  }
  if (!next.enabled || (now.enabled && next.siteKey === now.siteKey && next.secret === now.secret)) return
  if (!next.siteKey) throw bad('Add the site key before turning this on.', 'captcha.siteKey')
  if (!next.secret) throw bad('Add the secret key before turning this on.', 'captcha.secret')
  if (wrongSecret(await ask(next.secret, 'check', null))) throw bad('Cloudflare does not know that secret key.', 'captcha.secret')
}
