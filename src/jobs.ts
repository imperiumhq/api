import { daemonFor } from './daemon/client'
import { CronError, nextRun } from './lib/cron'
import { sql, type Sql } from './lib/db'
import { adminGame, unbanIdCommand } from './lib/gamecmd'
import { enterprise } from './lib/license'
import { adoptScheduled, clearRemovals, pruneBackups, resumeBackups } from './lib/backups'
import { ONLINE } from './lib/nodes'
import { updateJobs } from './lib/updates'
import { runDueSchedules } from './plugins/schedules'
import { runDueJobs } from './plugins/supervisor'
import { finishInstall, type InstallTarget } from './routes/daemon'
import { checkRevocations } from './plugins/verify'

type BanRow = { id: string; server_id: string; player_id: string | null; identifier: string; name: string; uuid: string; node_id: string; game: string; software: string; online: boolean }

function unbanFor(r: BanRow) {
  const g = adminGame(r.game, r.software)
  if (!g) return ''
  try {
    return unbanIdCommand(g, r.identifier)
  } catch {
    return ''
  }
}

export async function liftExpiredBans(db: Sql = sql) {
  const rows = (await db`
    select b.id::text, b.server_id::text, b.player_id::text, b.identifier, b.name, s.uuid::text, s.node_id::text, s.game, s.software,
      coalesce(n.last_seen_at > now() - ${ONLINE}::interval, false) as online
    from game_bans b join servers s on s.id = b.server_id join nodes n on n.id = s.node_id
    where b.lifted_at is null and b.expires_at is not null and b.expires_at <= now()
    order by b.expires_at, b.id limit 500`) as BanRow[]
  let lifted = 0
  let waiting = 0
  for (const r of rows) {
    const command = unbanFor(r)
    if (command) {
      if (!r.online) {
        waiting++
        continue
      }
      try {
        await (await daemonFor(r.node_id)).call('POST', `/api/servers/${r.uuid}/commands`, { commands: [command] })
      } catch {
        waiting++
        continue
      }
    }
    const done = await db.begin(async (tx) => {
      const [b] = await tx`update game_bans set lifted_at = now() where id = ${r.id} and lifted_at is null returning id`
      if (!b) return false
      await tx`insert into game_actions (server_id, player_id, action, reason, detail, command) values (${r.server_id}, ${r.player_id}, 'unban', 'The ban ran out.', ${{ identifier: r.identifier, name: r.name, expired: true }}, ${command})`
      await tx`insert into activity (server_id, actor_kind, event, subject, properties) values (${r.server_id}, 'system', 'player.unban', ${r.name || r.identifier}, ${{ identifier: r.identifier, expired: true }})`
      return true
    })
    if (done) lifted++
  }
  return { lifted, waiting }
}

export async function deleteExpired(db: Sql = sql) {
  const count = async (q: Promise<unknown[]>) => (await q).length
  return {
    sessions: await count(db`delete from sessions where expires_at < now() returning 1`),
    emailTokens: await count(db`delete from email_tokens where expires_at < now() returning 1`),
    challenges: await count(db`delete from webauthn_challenges where expires_at < now() returning 1`),
    enrolTokens: await count(db`delete from node_enrol_tokens where expires_at < now() returning 1`),
    invites: await count(db`delete from server_invites where expires_at < now() returning 1`),
    ssoRequests: await count(db`delete from sso_requests where expires_at < now() returning 1`),
  }
}

export async function pruneUsage(db: Sql = sql, days = 30) {
  const gone = await db`delete from usage_samples where at < now() - make_interval(days => ${days}) returning 1`
  return gone.length
}

export async function advanceSchedules(db: Sql = sql, now: Date = new Date()) {
  const due = await db`select id::text, cron, timezone from schedules where enabled and (next_run_at is null or next_run_at <= ${now}) order by schedules.id limit 1000`
  let moved = 0
  for (const s of due) {
    let next: Date | null
    try {
      next = nextRun(s.cron, s.timezone, now)
    } catch (e) {
      if (!(e instanceof CronError) && !(e instanceof RangeError)) throw e
      next = null
    }
    await db`update schedules set next_run_at = ${next} where id = ${s.id}`
    moved++
  }
  await db`update schedules set next_run_at = null where not enabled and next_run_at is not null`
  return moved
}

export async function pruneAudit(db: Sql = sql) {
  const days = await enterprise.auditRetentionDays(db)
  if (!days) return 0
  const gone = await db`delete from audit_log where created_at < now() - make_interval(days => ${days}) returning 1`
  return gone.length
}

type DaemonServer = { uuid?: string; state?: string; install_error?: string | null }

async function syncNode(db: Sql, id: string) {
  let list: DaemonServer[]
  let version: string | null = null
  let selfUpdate = false
  try {
    const d = await daemonFor(id)
    const sys = await d.call<{ version?: unknown; features?: unknown }>('GET', '/api/system')
    if (typeof sys?.version === 'string') version = sys.version.slice(0, 64)
    selfUpdate = Array.isArray(sys?.features) && sys.features.includes('self-update')
    list = await d.call<DaemonServer[]>('GET', '/api/servers')
  } catch {
    return null
  }
  await db`update nodes set last_seen_at = now(), daemon_version = coalesce(${version}, daemon_version), facts = facts || ${{ selfUpdate }} where id = ${id}`
  if (!Array.isArray(list)) return 0
  const states = new Map(list.filter((s) => s.uuid).map((s) => [String(s.uuid).toLowerCase(), s]))
  const waiting = (await db`select id::text, uuid::text, name, owner_id::text, status, installed_at from servers where node_id = ${id} and status = 'installing'`) as InstallTarget[]
  let installed = 0
  for (const s of waiting) {
    const d = states.get(s.uuid)
    if (!d || !d.state || d.state === 'installing') continue
    await finishInstall(id, s, !d.install_error, d.install_error ?? null)
    installed++
  }
  return installed
}

const SYNC_WIDTH = 16

export async function syncNodes(db: Sql = sql) {
  const nodes = await db`select id::text from nodes where token_enc is not null and api_url is not null and not maintenance order by id`
  let online = 0
  let installed = 0
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(SYNC_WIDTH, nodes.length) }, async () => {
      while (next < nodes.length) {
        const done = await syncNode(db, nodes[next++].id)
        if (done === null) continue
        online++
        installed += done
      }
    }),
  )
  return { online, installed }
}

export async function pluginJobs() {
  return runDueJobs()
}

export async function pluginSchedules() {
  return runDueSchedules()
}

export async function pluginRevocations() {
  return checkRevocations()
}

export async function backups() {
  return { resumed: await resumeBackups(), adopted: await adoptScheduled(), pruned: await pruneBackups(), cleared: await clearRemovals() }
}

export async function updates(db: Sql = sql) {
  return updateJobs(db)
}

export const jobs = { syncNodes, updates, backups, liftExpiredBans, deleteExpired, pruneUsage, advanceSchedules, pruneAudit, pluginJobs, pluginSchedules, pluginRevocations }

export async function runJobs(db: Sql = sql) {
  const out: Record<string, unknown> = {}
  for (const [name, job] of Object.entries(jobs)) {
    try {
      out[name] = await job(db)
    } catch (err) {
      out[name] = { error: err instanceof Error ? err.message : String(err) }
      console.error(`job ${name} failed: ${err instanceof Error ? err.message : err}`)
    }
  }
  return out
}

export function startJobs(everyMs = 60_000) {
  let running = false
  const tick = async () => {
    if (running) return
    running = true
    try {
      await runJobs()
    } finally {
      running = false
    }
  }
  const timer = setInterval(tick, everyMs)
  setTimeout(tick, 5_000)
  return () => clearInterval(timer)
}
