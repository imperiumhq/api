import { Hono } from 'hono'
import { admin as requireAdmin } from '../../lib/auth'
import { body, conflict, str } from '../../lib/http'
import { limit } from '../../lib/ratelimit'
import { setting } from '../../lib/settings'

export const integrations = new Hono()

export const curseforge = { fetch: (url: string, init: RequestInit): Promise<Response> => fetch(url, init) }

integrations.post('/admin/integrations/curseforge/test', async (c) => {
  requireAdmin(c)
  limit('integrations:test', 20, 10 * 60_000)
  const b = await body(c)
  const key = b.key === undefined ? (await setting<{ curseforgeKey: string | null }>('integrations')).curseforgeKey : str(b.key, 'key', { max: 500 })
  if (!key) throw conflict('Add a key first.')
  let res: Response
  try {
    res = await curseforge.fetch('https://api.curseforge.com/v1/games?pageSize=1', { headers: { 'x-api-key': key, accept: 'application/json' }, redirect: 'manual', signal: AbortSignal.timeout(10_000) })
  } catch {
    return c.json({ ok: false, error: 'CurseForge could not be reached. Try again in a moment.' })
  }
  await res.body?.cancel().catch(() => {})
  return c.json(res.ok ? { ok: true, error: null } : { ok: false, error: res.status === 401 || res.status === 403 ? 'CurseForge does not accept this key.' : `CurseForge answered ${res.status}.` })
})
