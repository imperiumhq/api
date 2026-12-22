export const permissions = {
  console: ['console.read', 'console.send', 'console.prompts'],
  power: ['power.start', 'power.stop', 'power.restart', 'power.kill'],
  files: ['files.read', 'files.read-content', 'files.write', 'files.delete', 'files.archive', 'files.sftp'],
  content: ['content.read', 'content.install', 'content.remove', 'content.modpack'],
  players: ['players.read', 'players.message', 'players.kick', 'players.ban', 'players.in-game', 'players.notes'],
  map: ['map.read', 'map.edit', 'map.teleport'],
  backups: ['backups.read', 'backups.create', 'backups.restore', 'backups.delete', 'backups.download'],
  schedules: ['schedules.read', 'schedules.write', 'schedules.run'],
  databases: ['databases.read', 'databases.write', 'databases.view-password'],
  network: ['network.read', 'network.ports', 'network.domains'],
  startup: ['startup.read', 'startup.write', 'startup.image'],
  settings: ['settings.rename', 'settings.reinstall', 'settings.game', 'settings.split', 'settings.import', 'settings.github', 'settings.secrets', 'settings.delete'],
  people: ['people.read', 'people.invite', 'people.edit', 'people.remove'],
  activity: ['activity.read'],
  usage: ['usage.read'],
} as const

export type Permission = (typeof permissions)[keyof typeof permissions][number]

export const allPermissions = Object.values(permissions).flat() as Permission[]

export const ownerPermissions: readonly Permission[] = ['settings.delete']

export const memberPermissions = allPermissions.filter((p) => !ownerPermissions.includes(p))

export const adminAreas = ['admin.overview', 'admin.users', 'admin.servers', 'admin.nodes', 'admin.templates', 'admin.resources', 'admin.settings', 'admin.audit'] as const

export type AdminArea = (typeof adminAreas)[number]

export const adminRights = {
  'admin.users': ['admin.users.read', 'admin.users.edit', 'admin.users.access', 'admin.users.delete'],
  'admin.servers': ['admin.servers.read', 'admin.servers.power', 'admin.servers.create', 'admin.servers.edit', 'admin.servers.suspend', 'admin.servers.delete'],
  'admin.nodes': ['admin.nodes.read', 'admin.nodes.edit', 'admin.nodes.delete'],
  'admin.templates': ['admin.templates.read', 'admin.templates.edit', 'admin.templates.delete'],
  'admin.resources': ['admin.resources.read', 'admin.resources.edit', 'admin.resources.delete'],
  'admin.settings': ['admin.settings.read', 'admin.settings.edit'],
} as const

export type AdminRight = (typeof adminRights)[keyof typeof adminRights][number]

export type AdminPermission = AdminArea | AdminRight

export const rightsIn = (area: string): readonly AdminRight[] => (adminRights as Partial<Record<string, readonly AdminRight[]>>)[area] ?? []

export const adminPermissions: readonly AdminPermission[] = adminAreas.flatMap((a) => [a, ...rightsIn(a)])

const areaOf = (perm: string) => perm.split('.').slice(0, 2).join('.')

export const includesRight = (held: string, need: string) => held === need || held === areaOf(need) || (need === `${areaOf(need)}.read` && areaOf(held) === areaOf(need))

export function holdsAdmin(has: readonly string[], need: AdminPermission): boolean {
  if (has.some((h) => includesRight(h, need))) return true
  const parts = rightsIn(need)
  return parts.length > 0 && parts.every((p) => has.includes(p))
}

export const enterpriseFeatures = ['saml', 'oidc', 'scim', 'audit', 'white-label'] as const

export type EnterpriseFeature = (typeof enterpriseFeatures)[number]
