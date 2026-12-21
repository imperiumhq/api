import { routes, type Route } from '../../contract/routes'

export type Rule = {
  keys?: string[]
  notDemoUser?: string
  plugins?: string[]
  maxBytes?: number
  creates?: boolean
}

const reads = [
  'GET /auth/methods',
  'GET /me',
  'GET /me/limits',
  'GET /me/passkeys',
  'GET /me/sessions',
  'GET /me/api-keys',
  'GET /me/ssh-keys',
  'GET /me/connections',
  'GET /me/notifications',
  'GET /me/notification-prefs',
  'GET /me/activity',
  'GET /me/folders',
  'GET /me/invites',
  'GET /templates',
  'GET /games',
  'GET /locations',
  'GET /servers',
  'GET /servers/:id',
  'GET /servers/:id/tasks',
  'GET /servers/:id/tasks/:task',
  'GET /servers/:id/ws-token',
  'GET /servers/:id/logs',
  'GET /servers/:id/stats',
  'GET /servers/:id/query',
  'GET /servers/:id/crashes',
  'GET /servers/:id/prompts',
  'GET /servers/:id/files',
  'GET /servers/:id/files/contents',
  'GET /servers/:id/files/search',
  'GET /servers/:id/files/sizes',
  'GET /servers/:id/files/trash',
  'GET /servers/:id/content',
  'GET /servers/:id/players',
  'GET /servers/:id/players/lists',
  'GET /servers/:id/players/:player',
  'GET /servers/:id/bans',
  'GET /servers/:id/moderation',
  'GET /servers/:id/broadcasts',
  'GET /servers/:id/map',
  'GET /servers/:id/backups',
  'GET /servers/:id/schedules',
  'GET /servers/:id/schedules/:schedule/runs',
  'GET /servers/:id/mounts',
  'GET /servers/:id/startup',
  'GET /servers/:id/network',
  'GET /servers/:id/databases',
  'GET /servers/:id/people',
  'GET /servers/:id/sftp',
  'GET /servers/:id/secrets',
  'GET /servers/:id/game-state/:key',
  'GET /servers/:id/imports/profiles',
  'GET /servers/:id/imports',
  'GET /servers/:id/github',
  'GET /servers/:id/github/deploys',
  'GET /servers/:id/activity',
  'GET /servers/:id/usage',
  'GET /servers/:id/plugins',
  'GET /admin/overview',
  'GET /admin/live',
  'GET /admin/settings',
  'GET /admin/users',
  'GET /admin/users/:user',
  'GET /admin/servers',
  'GET /admin/servers/options',
  'GET /admin/servers/:id',
  'GET /admin/servers/:id/databases',
  'GET /admin/servers/:id/ports',
  'GET /admin/servers/:id/mounts',
  'GET /admin/nodes',
  'GET /admin/nodes/:node',
  'GET /admin/nodes/:node/history',
  'GET /admin/locations',
  'GET /admin/templates',
  'GET /admin/templates/:template',
  'GET /admin/templates/:template/egg',
  'GET /admin/templates/:template/servers',
  'GET /admin/templates/:template/update',
  'GET /admin/templates/:template/versions',
  'GET /admin/templates/:template/versions/:version',
  'GET /admin/games',
  'GET /admin/store',
  'GET /admin/store/eggs',
  'GET /admin/store/eggs/:egg',
  'GET /admin/store/eggs/:egg/compare/:template',
  'GET /admin/database-hosts',
  'GET /admin/backup-destinations',
  'GET /admin/mounts',
  'GET /admin/audit',
  'GET /announcements',
  'GET /admin/announcements',
  'GET /admin/api-keys',
  'GET /admin/mail',
  'GET /admin/webhooks',
  'GET /admin/webhooks/:webhook/deliveries',
  'GET /admin/domains',
  'GET /admin/domains/subdomains',
  'GET /admin/domains/custom',
  'GET /admin/activity',
  'GET /admin/backups',
  'GET /admin/users/:user/sessions',
  'GET /admin/users/:user/limits',
  'GET /admin/users/:user/keys',
  'GET /admin/license',
  'GET /admin/updates',
  'GET /admin/roles',
  'GET /admin/branding',
  'GET /admin/customize',
  'GET /branding',
  'GET /branding/servers',
  'GET /branding/background/:file',
  'GET /admin/sso',
  'GET /admin/scim',
  'GET /admin/audit/export',
  'GET /admin/audit/retention',
  'GET /plugins',
  'GET /plugins/:id/asset/*',
]

const notes = ['acme.player-notes']

const writes: Record<string, Rule> = {
  'POST /auth/login': { keys: ['login', 'password', 'remember'] },
  'POST /auth/logout': {},
  'POST /me/notifications/read': {},
  'DELETE /me/notifications/:notification': {},
  'PUT /me/folders': { maxBytes: 4096 },
  'POST /servers': { creates: true, keys: ['name', 'description', 'memory', 'disk', 'cpu', 'swap', 'template', 'image', 'variables', 'node', 'location'] },
  'PUT /servers/:id/place': {},
  'POST /servers/:id/power': { keys: ['signal'] },
  'POST /servers/:id/command': { keys: ['command'] },
  'POST /servers/:id/prompts/:prompt/dismiss': {},
  'PUT /servers/:id/files/contents': { maxBytes: 4096 },
  'POST /servers/:id/players/:player/actions': {},
  'PUT /servers/:id/players/:player/watch': {},
  'POST /servers/:id/players/:player/notes': { creates: true },
  'DELETE /servers/:id/players/:player/notes/:note': {},
  'POST /servers/:id/bans': { creates: true },
  'DELETE /servers/:id/bans/:ban': {},
  'PUT /servers/:id/broadcasts': { maxBytes: 8192 },
  'POST /servers/:id/say': {},
  'PUT /servers/:id/map/places': { maxBytes: 8192 },
  'PATCH /servers/:id/backups/:backup': { keys: ['name', 'locked'] },
  'POST /servers/:id/schedules': { creates: true },
  'PUT /servers/:id/schedules/:schedule': {},
  'DELETE /servers/:id/schedules/:schedule': {},
  'POST /servers/:id/schedules/:schedule/run': {},
  'PATCH /servers/:id/settings': { keys: ['name', 'description', 'autoUpdate', 'crashRestart'] },
  'PUT /servers/:id/startup/variables': {},
  'PUT /servers/:id/startup/image': {},
  'PATCH /servers/:id/network/ports/:port': {},
  'PUT /servers/:id/people/:member': {},
  'PUT /servers/:id/game-state/:key': { maxBytes: 4096 },
  'PATCH /admin/users/:user': { keys: ['name', 'suspended', 'reason'], notDemoUser: 'user' },
  'PUT /admin/users/:user/role': { notDemoUser: 'user' },
  'POST /admin/servers/:id/suspend': {},
  'POST /admin/nodes/:node/allocations': { creates: true },
  'PATCH /admin/nodes/:node/allocations/:allocation': {},
  'PUT /admin/locations': { maxBytes: 8192 },
  'POST /admin/templates': { creates: true },
  'PUT /admin/templates/:template': {},
  'POST /admin/roles': { creates: true },
  'PUT /admin/roles/:role': {},
  'POST /plugins/:id/rpc': { plugins: notes, maxBytes: 2048 },
  'GET /plugins/:id/*': { plugins: notes },
  'POST /plugins/:id/*': { plugins: notes, creates: true, maxBytes: 4096 },
  'DELETE /plugins/:id/*': { plugins: notes },
}

export const allowlist: Record<string, Rule> = { ...Object.fromEntries(reads.map((k) => [k, {}])), ...writes }

export const keyOf = (r: Pick<Route, 'method' | 'path'>) => `${r.method} ${r.path}`

type Compiled = { route: Route; re: RegExp; names: string[]; score: number }

const compiled: Compiled[] = routes.map((route) => {
  const names: string[] = []
  const parts = route.path.split('/').filter(Boolean)
  let score = 0
  const src = parts
    .map((p) => {
      if (p === '*') return '(?:/.*)?'
      if (p.startsWith(':')) {
        names.push(p.slice(1))
        score += 1
        return '/([^/]+)'
      }
      score += 100
      return `/${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`
    })
    .join('')
  return { route, re: new RegExp(`^${src}/?$`), names, score }
})

export function match(method: string, path: string): { route: Route; params: Record<string, string> } | null {
  let best: { c: Compiled; m: RegExpExecArray } | null = null
  for (const c of compiled) {
    if (c.route.method !== method) continue
    const m = c.re.exec(path)
    if (m && (!best || c.score > best.c.score)) best = { c, m }
  }
  if (!best) return null
  const params: Record<string, string> = {}
  best.c.names.forEach((n, i) => {
    try {
      params[n] = decodeURIComponent(best!.m[i + 1] ?? '')
    } catch {
      params[n] = best!.m[i + 1] ?? ''
    }
  })
  return { route: best.c.route, params }
}
