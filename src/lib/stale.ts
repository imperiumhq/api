import { sql, type Sql } from './db'

export const beatEvery = { ms: 20_000 }

const GONE = 'The panel was restarted while this was running. Check the files, then start it again.'

export function keepAlive(kind: 'import' | 'deploy', id: string) {
  const beat = () => (kind === 'import' ? sql`update imports set beat_at = now() where id = ${id} and finished_at is null` : sql`update git_deploys set beat_at = now() where id = ${id} and finished_at is null`)
  void beat().catch(() => {})
  const timer = setInterval(() => void beat().catch(() => {}), beatEvery.ms)
  return () => clearInterval(timer)
}

export async function closeStale(db: Sql = sql) {
  const imports = await db`update imports set status = 'failed', error = ${GONE}, finished_at = now() where status in ('queued', 'running') and coalesce(beat_at, started_at) < now() - interval '2 minutes' returning id`
  const deploys = await db`update git_deploys set status = 'failed', error = ${GONE}, finished_at = now() where status in ('queued', 'running') and coalesce(beat_at, started_at) < now() - interval '2 minutes' returning id`
  return { imports: imports.length, deploys: deploys.length }
}
