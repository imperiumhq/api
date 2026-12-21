import { Hono } from 'hono'
import type { AdminPermission } from '../../contract/permissions'
import { routes } from '../../contract/routes'
import { me } from '../lib/auth'
import { forbidden } from '../lib/http'
import { adminGrant } from '../lib/roles'
import { activity } from './admin/activity'
import { announcements } from './admin/announcements'
import { apiKeys } from './admin/api-keys'
import { backups } from './admin/backups'
import { branding } from './admin/branding'
import { customize } from './admin/customize'
import { domains } from './admin/domains'
import { importer } from './admin/import'
import { license } from './admin/license'
import { nodes } from './admin/nodes'
import { panel } from './admin/panel'
import { plugins } from './admin/plugins'
import { resources } from './admin/resources'
import { roles } from './admin/roles'
import { servers } from './admin/servers'
import { setup } from './admin/setup'
import { store } from './admin/store'
import { templates } from './admin/templates'
import { updates } from './admin/updates'
import { users } from './admin/users'
import { webhooks } from './admin/webhooks'

export const admin = new Hono()

const areas = routes
  .filter((r) => r.path.startsWith('/admin/'))
  .map((r) => ({ method: r.method, re: new RegExp(`^${r.path.replace(/:[a-zA-Z]+/g, '[^/]+')}$`), perm: r.perm }))

export function areaOf(method: string, path: string) {
  const hit = areas.find((a) => a.method === method && a.re.test(path))
  return hit?.perm?.startsWith('admin.') ? (hit.perm as AdminPermission) : null
}

admin.use('/admin/*', async (c, next) => {
  const u = me(c)
  if (!u.admin) {
    const perm = u.adminRoleId ? areaOf(c.req.method, c.req.path.replace(/^\/api/, '')) : null
    if (!perm || !(await adminGrant(u.adminRoleId!, perm))) throw forbidden('Only admins can do that.')
    c.set('adminGrant', perm)
  }
  await next()
})

for (const r of [panel, setup, license, branding, customize, roles, users, servers, nodes, templates, resources, plugins, updates, store, importer, apiKeys, announcements, webhooks, domains, activity, backups]) admin.route('/', r)
