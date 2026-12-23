import { Hono } from 'hono'
import { secureHeaders } from 'hono/secure-headers'
import { ee } from '../ee'
import pkg from '../package.json'
import { useDemo } from './demo'
import { demoInfo } from './demo/routes'
import { authenticate } from './lib/auth'
import { smallBodies } from './lib/body-limit'
import { onError } from './lib/http'
import { ownPages } from './lib/origin'
import { account } from './routes/account'
import { admin } from './routes/admin'
import { takeover } from './routes/admin/import'
import { auth } from './routes/auth'
import { automation } from './routes/automation'
import { backups } from './routes/backups'
import { catalog } from './routes/catalog'
import { content } from './routes/content'
import { daemon } from './routes/daemon'
import { files } from './routes/files'
import { players } from './routes/players'
import { plugins } from './routes/plugins'
import { usePanelApp } from './plugins/panel'
import { relay } from './routes/relay'
import { servers } from './routes/servers'
import { settings } from './routes/settings'
import { tasks } from './routes/tasks'

export function createApp() {
  const app = new Hono().basePath('/api')
  app.use(secureHeaders())
  app.use(ownPages)
  app.use(authenticate)
  app.use(smallBodies)
  app.onError(onError)
  app.notFound((c) => c.json({ error: { code: 'not_found', message: 'No such route.' } }, 404))
  app.get('/health', (c) => c.json({ ok: true, version: pkg.version }))
  useDemo(app)
  app.route('/', demoInfo)
  for (const r of [auth, account, catalog, servers, tasks, files, content, players, backups, automation, settings, admin, daemon, plugins, relay, takeover]) app.route('/', r)
  app.route('/', ee)
  usePanelApp(app)
  return app
}
