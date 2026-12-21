import { Hono, type Context, type MiddlewareHandler } from 'hono'
import { isDemo, readOnlyMessage } from '../../demo/mode'
import { admin as requireAdmin } from '../../lib/auth'
import { sql } from '../../lib/db'
import { ApiError, bad, body, bool, forbidden, notFound } from '../../lib/http'
import { authenticationOptions, verifyAuthentication } from '../../lib/passkeys'
import { limit } from '../../lib/ratelimit'
import { checks, checksForced, cloud, INSTALLED, lookForReleases, overview, saveChecks, startNodes, startPanel } from '../../lib/updates'
import { validVersion } from '../../lib/versions'
import { browser, checkPassword } from '../account'
import { audit } from './common'

export const updates = new Hono()

const here: MiddlewareHandler = async (c, next) => {
  if (cloud()) throw notFound('Updates')
  if (requireAdmin(c).plugin) throw forbidden('Plugins can not see or run updates.')
  if (c.req.method !== 'GET' && isDemo()) throw new ApiError(403, 'demo_read_only', readOnlyMessage)
  await next()
}

updates.use('/admin/updates', here)
updates.use('/admin/updates/*', here)

const challenge = (sessionId: string) => `updates:${sessionId}`

async function confirmed(c: Context, b: Record<string, unknown>) {
  const { user, sessionId } = browser(c)
  if (!user.admin) throw forbidden('Only full admins can do that.')
  limit(`updates:confirm:${user.id}`, 10, 15 * 60_000)
  if (b.passkey !== undefined) {
    const { userId } = await verifyAuthentication(challenge(sessionId), b.passkey)
    if (userId !== user.id) throw bad('That passkey belongs to another account.', 'passkey')
  } else await checkPassword(user.id, b.password)
  return user
}

updates.get('/admin/updates', async (c) => c.json(await overview(requireAdmin(c).id)))

updates.put('/admin/updates', async (c) => {
  browser(c)
  const b = await body(c)
  const enabled = b.enabled === undefined ? undefined : bool(b.enabled, 'enabled')
  if (b.channel !== undefined && b.channel !== 'stable' && b.channel !== 'beta') throw bad('channel must be stable or beta.', 'channel')
  const channel = b.channel as 'stable' | 'beta' | undefined
  if (enabled && checksForced()) throw bad('Checks are turned off by IMPERIUM_UPDATE_CHECKS on the API.', 'enabled')
  const before = await checks()
  await sql.begin(async (tx) => {
    await saveChecks({ enabled, channel }, tx)
    await audit(c, 'updates.settings', '', { enabled: before.enabled, channel: before.channel }, { enabled: enabled ?? before.enabled, channel: channel ?? before.channel }, tx)
  })
  return c.json(await overview(requireAdmin(c).id))
})

updates.post('/admin/updates/check', async (c) => {
  const user = requireAdmin(c)
  if (!(await checks()).enabled) throw bad('Turn on checking for updates first.')
  limit('updates:check', 6, 10 * 60_000)
  await lookForReleases()
  return c.json(await overview(user.id))
})

updates.post('/admin/updates/confirm', async (c) => {
  const { user, sessionId } = browser(c)
  const keys = await sql`select credential_id, transports from passkeys where user_id = ${user.id}`
  if (!keys.length) throw bad('There is no passkey on your account.')
  return c.json(await authenticationOptions(challenge(sessionId), keys))
})

updates.post('/admin/updates/panel', async (c) => {
  const b = await body(c)
  if (!validVersion(b.version)) throw bad('version must be a release version.', 'version')
  const user = await confirmed(c, b)
  await startPanel(b.version, user.id)
  await audit(c, 'updates.panel', b.version, { version: INSTALLED }, { version: b.version })
  return c.json(await overview(user.id), 202)
})

updates.post('/admin/updates/nodes', async (c) => {
  const b = await body(c)
  const ids = Array.isArray(b.nodes) ? [...new Set(b.nodes)] : []
  if (!ids.length || ids.length > 200 || !ids.every((x): x is string => typeof x === 'string' && /^\d{1,18}$/.test(x))) throw bad('Pick at least one node.', 'nodes')
  const user = await confirmed(c, b)
  await startNodes(ids, user.id)
  const names = await sql`select name from nodes where id::text = any(${ids}) order by name`
  await audit(c, 'updates.nodes', names.map((n: { name: string }) => n.name).join(', ').slice(0, 200), null, { version: INSTALLED, nodes: ids.length })
  return c.json(await overview(user.id), 202)
})
