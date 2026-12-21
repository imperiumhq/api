import { sql, type Sql } from './db'

export type NodeFeature = 'limits' | 'disk-limit' | 'mounts' | 'suspend' | 'install-state' | 'reports' | 'sftp-panel' | 'schedule-timezone' | 'schedule-delete-files' | 'remote-import' | 'logs' | 'self-update' | 'backup-upload'

export function featuresOf(facts: unknown): string[] | null {
  const f = facts && typeof facts === 'object' ? (facts as { features?: unknown }).features : null
  return Array.isArray(f) ? f.filter((x): x is string => typeof x === 'string') : null
}

export async function nodeCan(nodeId: string, feature: NodeFeature, db: Sql = sql) {
  const [n] = await db`select facts from nodes where id = ${nodeId}`
  return featuresOf(n?.facts)?.includes(feature) ?? false
}
