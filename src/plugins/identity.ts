import type { Auth } from '../lib/auth'
import type { PluginRow } from './registry'

export const SERVICE_UUID = '00000000-0000-0000-0000-000000000000'

const CORE: Record<string, string[]> = {
  'servers.read': ['console.read'],
  'servers.power': ['power.start', 'power.stop', 'power.restart', 'power.kill'],
  'servers.startup': ['startup.read', 'startup.write', 'startup.image'],
  'servers.reinstall': ['settings.reinstall'],
  'servers.backups': ['backups.read', 'backups.create'],
  'servers.content': ['content.read'],
  'databases.read': ['databases.read'],
  'databases.passwords': ['databases.view-password'],
  'console.read': ['console.read'],
  'console.write': ['console.send'],
  'game.rcon': ['console.send'],
  'files.read': ['files.read', 'files.read-content'],
  'files.write': ['files.write', 'files.delete', 'files.archive'],
  'players.read': ['players.read'],
  'users.read': ['admin.users.read'],
  'nodes.read': ['admin.nodes.read'],
  'servers.startup.admin': ['admin.servers.edit'],
  'players.manage': ['players.message', 'players.kick', 'players.ban', 'players.in-game', 'players.notes'],
}

export const coreScopes = (granted: readonly string[]) => ['plugin', ...new Set(granted.flatMap((p) => CORE[p] ?? []))]

export function serviceIdentity(row: Pick<PluginRow, 'id' | 'granted' | 'manifest'>): Auth {
  return {
    user: { id: null as unknown as string, uuid: SERVICE_UUID, username: `plugin:${row.id}`, email: '', name: row.manifest.name, admin: true, suspended: false, adminRoleId: null, plugin: row.id },
    via: 'api',
    scopes: coreScopes(row.granted),
  }
}

export const isService = (auth: Auth) => !!auth.user.plugin
