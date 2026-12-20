export const permissions = {
  console: ['console.read', 'console.send', 'console.prompts'],
  power: ['power.start', 'power.stop', 'power.restart', 'power.kill'],
  files: ['files.read', 'files.read-content', 'files.write', 'files.delete', 'files.archive', 'files.sftp'],
  content: ['content.read', 'content.install', 'content.remove', 'content.modpack'],
  players: ['players.read', 'players.message', 'players.kick', 'players.ban', 'players.in-game', 'players.notes'],
  map: ['map.read', 'map.teleport'],
  backups: ['backups.read', 'backups.create', 'backups.restore', 'backups.delete', 'backups.download'],
  schedules: ['schedules.read', 'schedules.write', 'schedules.run'],
  databases: ['databases.read', 'databases.write', 'databases.view-password'],
  network: ['network.read', 'network.ports', 'network.domains'],
  startup: ['startup.read', 'startup.write', 'startup.image'],
  settings: ['settings.rename', 'settings.reinstall', 'settings.game', 'settings.split', 'settings.import', 'settings.github', 'settings.secrets'],
  people: ['people.read', 'people.invite', 'people.edit', 'people.remove'],
  activity: ['activity.read'],
  usage: ['usage.read'],
} as const

export type Permission = (typeof permissions)[keyof typeof permissions][number]

export const allPermissions = Object.values(permissions).flat() as Permission[]

export const adminPermissions = ['admin.overview', 'admin.users', 'admin.servers', 'admin.nodes', 'admin.templates', 'admin.resources', 'admin.settings', 'admin.audit'] as const

export type AdminPermission = (typeof adminPermissions)[number]

export const enterpriseFeatures = ['saml', 'oidc', 'scim', 'audit', 'white-label'] as const

export type EnterpriseFeature = (typeof enterpriseFeatures)[number]
