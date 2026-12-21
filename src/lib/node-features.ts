import { sql, type Sql } from './db'

export type NodeFeature = 'limits' | 'mounts' | 'suspend' | 'server-status' | 'reports' | 'sftp-panel' | 'schedule-timezone' | 'schedule-delete-files' | 'remote-import' | 'keep-files' | 'upload-parts' | 'logs' | 'self-update' | 'backup-upload' | 'tls'

export function featuresOf(facts: unknown): string[] | null {
  const f = facts && typeof facts === 'object' ? (facts as { features?: unknown }).features : null
  return Array.isArray(f) ? f.filter((x): x is string => typeof x === 'string') : null
}

export async function nodeCan(nodeId: string, feature: NodeFeature, db: Sql = sql) {
  const [n] = await db`select facts from nodes where id = ${nodeId}`
  return featuresOf(n?.facts)?.includes(feature) ?? false
}
