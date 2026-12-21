import { Hono } from 'hono'
import { me } from '../lib/auth'
import { forbidden } from '../lib/http'
import { holdsAdmin } from '../../contract/permissions'
import { rolePerms } from '../lib/roles'
import { areaOf, keyAllows } from '../lib/scopes'
import { needsTwoFactor, twoFactorFirst } from '../lib/staff'
import { activity } from './admin/activity'
import { announcements } from './admin/announcements'
import { apiKeys } from './admin/api-keys'
import { backups } from './admin/backups'
import { branding } from './admin/branding'
import { customize } from './admin/customize'
import { domains } from './admin/domains'
import { importer } from './admin/import'
import { integrations } from './admin/integrations'
import { license } from './admin/license'
import { mail } from './admin/mail'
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

admin.use('/admin/*', async (c, next) => {
  const u = me(c)
  const auth = c.get('auth')!
  const perm = areaOf(c.req.method, c.req.path.replace(/^\/api/, ''))
  const role = u.admin || !u.adminRoleId ? [] : await rolePerms(u.adminRoleId)
  if (!u.admin && !(perm && holdsAdmin(role, perm))) throw forbidden('Only admins can do that.')
  if (!keyAllows(auth, perm ?? 'admin')) throw forbidden('This API key cannot do that.')
  if (auth.sessionId && (await needsTwoFactor(u.id))) throw twoFactorFirst()
  c.set('adminGrant', perm ?? 'admin')
  c.set('adminMay', (p) => keyAllows(auth, p) && (u.admin || holdsAdmin(role, p)))
  if (!keyAllows(auth, 'admin')) c.set('auth', { ...auth, user: { ...u, admin: false } })
  await next()
})

for (const r of [panel, mail, setup, license, branding, customize, roles, users, servers, nodes, templates, resources, plugins, updates, store, importer, apiKeys, announcements, webhooks, domains, activity, backups, integrations]) admin.route('/', r)
