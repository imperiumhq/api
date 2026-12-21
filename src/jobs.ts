import { daemonFor } from './daemon/client'
import { CronError, nextRun } from './lib/cron'
import { sql, type Sql } from './lib/db'
import { adminGame, unbanIdCommand } from './lib/gamecmd'
import { enterprise } from './lib/license'
import { accountJobs } from './lib/account-jobs'
import { databaseJobs } from './lib/databases'
import { storeJobs } from './lib/egg-store'
import { adoptScheduled, clearRemovals, newRound, pruneBackups, resumeBackups } from './lib/backups'
import { ONLINE } from './lib/nodes'
import { notices } from './lib/notices'
import { importJobs } from './lib/ptero/jobs'
import { updateJobs } from './lib/updates'
import { serviceIdentity } from './plugins/identity'
import { providerAction, providerOn } from './plugins/providers'
import { getPlugin } from './plugins/registry'
import { runDueSchedules } from './plugins/schedules'
import { runDueJobs } from './plugins/supervisor'
import { ApiError } from './lib/http'
import { webhookJobs } from './lib/webhooks'
import { expireWork, pruneWork, settleWork } from './lib/work'
import { finishTransfer } from './routes/daemon'
import { pruneNodeData, syncNode, type NodeServer } from './lib/node-sync'
import { refreshSchedules } from './lib/schedules'
import { sendRevocations } from './lib/sftp'
import { dnsJobs } from './lib/subdomains'
import { compactUsage } from './lib/usage'
import { sendBroadcasts } from './lib/broadcasts'
import { closeStale } from './lib/stale'
import { checkRevocations } from './plugins/verify'

type BanRow = { id: string; server_id: string; player_id: string | null; identifier: string; name: string; uuid: string; short_id: string; identifiers: Record<string, string> | null; node_id: string; game: string; software: string; online: boolean }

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
    select b.id::text, b.server_id::text, b.player_id::text, b.identifier, b.name, p.identifiers, s.uuid::text, s.short_id, s.node_id::text, s.game, s.software,
      coalesce(n.last_seen_at > now() - ${ONLINE}::interval, false) as online
    from game_bans b join servers s on s.id = b.server_id join nodes n on n.id = s.node_id left join game_players p on p.id = b.player_id
    where b.lifted_at is null and b.expires_at is not null and b.expires_at <= now()
    order by b.expires_at, b.id limit 500`) as BanRow[]
  let lifted = 0
  let waiting = 0
  for (const r of rows) {
    const pv = await providerOn(r.short_id)
    const plugin = pv?.actions.includes('unban') ? await getPlugin(pv.id) : null
    let command = plugin ? '' : unbanFor(r)
    if (plugin) {
      try {
        command = (await providerAction(pv!, serviceIdentity(plugin), r.short_id, { action: 'unban', player: { name: r.name, gameId: r.identifier, identifiers: r.identifiers ?? {} }, reason: 'The ban ran out.' })).command
      } catch {
        waiting++
        continue
      }
    } else if (command) {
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

const SYNC_WIDTH = 16

export async function syncNodes(db: Sql = sql) {
  const nodes = await db`select id::text from nodes where token_enc is not null and api_url is not null order by id`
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

type Move = { id: string | null; server_id: string; uuid: string; from_node: string | null; to_node: string | null; age: number }

async function onNode(id: string, uuid: string): Promise<boolean | null> {
  try {
    const list = await (await daemonFor(id)).call<NodeServer[]>('GET', '/api/servers')
    return Array.isArray(list) ? list.some((s) => String(s?.uuid).toLowerCase() === uuid) : null
  } catch {
    return null
  }
}

async function moveStage(m: Move): Promise<{ stage: string; error?: string } | null> {
  try {
    const s = await (await daemonFor(m.from_node!)).call<{ stage?: string; error?: string } | null>('GET', `/api/servers/${m.uuid}/transfer`)
    return typeof s?.stage === 'string' ? { stage: s.stage, error: s.error } : { stage: 'unknown' }
  } catch (e) {
    return e instanceof ApiError && e.status !== 503 ? { stage: 'unknown' } : null
  }
}

const MOVE_MAX = 24 * 3600

export async function followTransfers(db: Sql = sql) {
  const rows = (await db`
    select t.id::text, s.id::text as server_id, s.uuid::text, t.from_node::text, t.to_node::text, extract(epoch from now() - coalesce(t.started_at, w.started_at, s.updated_at))::int as age
    from servers s left join server_transfers t on t.server_id = s.id and t.finished_at is null left join server_work w on w.server_id = s.id and w.finished_at is null
    where s.status = 'transferring' order by s.id limit 100`) as Move[]
  let settled = 0
  for (const m of rows) {
    if (m.age < 60) continue
    if (!m.id || !m.from_node || !m.to_node) {
      if (m.age < 300) continue
      await db.begin(async (tx) => {
        await tx`update servers set status = null where id = ${m.server_id} and status = 'transferring'`
        await settleWork(tx as unknown as Sql, m.server_id, 'transferring', false, 'The panel stopped before the move began.')
      })
      settled++
      continue
    }
    const at = await moveStage(m)
    if (at && !['done', 'failed', 'unknown'].includes(at.stage) && m.age < MOVE_MAX) continue
    if (!at && m.age < MOVE_MAX) continue
    const arrived = await onNode(m.to_node, m.uuid)
    if (arrived === null && m.age < MOVE_MAX) continue
    if (arrived) await finishTransfer(m.to_node, m.uuid, true, null)
    else await finishTransfer(m.to_node, m.uuid, false, at?.error?.slice(0, 2000) ?? (at?.stage === 'unknown' ? 'The old node restarted before the move was finished.' : 'The nodes did not finish the move within a day.'))
    settled++
  }
  return settled
}

export async function serverWork(db: Sql = sql) {
  return { ended: await expireWork(db), moved: await followTransfers(db), pruned: await pruneWork(db) }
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
  const round = newRound()
  return { resumed: await resumeBackups(), adopted: await adoptScheduled(), pruned: await pruneBackups(round), cleared: await clearRemovals(round) }
}

export async function schedules(db: Sql = sql) {
  return { stale: await refreshSchedules(db) }
}

export async function usage(db: Sql = sql) {
  return { packed: await compactUsage(db), ...(await pruneNodeData(db)) }
}

export async function broadcasts(db: Sql = sql) {
  return sendBroadcasts(db)
}

export async function dns(db: Sql = sql) {
  return dnsJobs(db)
}

export async function stale(db: Sql = sql) {
  return closeStale(db)
}

export async function databases(db: Sql = sql) {
  return databaseJobs(db)
}

export async function updates(db: Sql = sql) {
  return updateJobs(db)
}

export async function templateStore(db: Sql = sql) {
  return storeJobs(db)
}

export const jobs = { templateStore, syncNodes, serverWork, schedules, broadcasts, stale, usage, dns, updates, backups, databases, liftExpiredBans, deleteExpired, pruneUsage, advanceSchedules, pruneAudit, pluginJobs, pluginSchedules, pluginRevocations, importJobs, accountJobs, notices, webhooks: webhookJobs }

type Job = (db: Sql) => Promise<unknown>
type Name = keyof typeof jobs

const MINUTE = 60_000
export const jobLimits: Partial<Record<Name, number>> = { syncNodes: 2 * MINUTE, backups: 10 * MINUTE, databases: 10 * MINUTE, dns: 10 * MINUTE }
const alone: Name[] = ['backups', 'databases', 'dns', 'broadcasts', 'notices', 'webhooks']
const loops: Name[][] = [(Object.keys(jobs) as Name[]).filter((n) => !alone.includes(n)), ...alone.map((n) => [n])]

const going = new Map<string, Promise<unknown>>()

export async function runJob(name: string, job: Job, db: Sql = sql, limit = MINUTE): Promise<unknown> {
  if (going.has(name)) return { skipped: 'It is still running from last time.' }
  const work = (async () => job(db))()
  going.set(name, work)
  void work.catch(() => {}).finally(() => going.delete(name))
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([work, new Promise((_, no) => (timer = setTimeout(() => no(new Error(`took longer than ${Math.round(limit / 1000)} seconds, so the next jobs went ahead`)), limit)))])
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err)
    console.error(`job ${name} failed: ${error}`)
    return { error }
  } finally {
    clearTimeout(timer)
  }
}

async function runLoop(names: Name[], db: Sql) {
  const out: Record<string, unknown> = {}
  for (const name of names) out[name] = await runJob(name, jobs[name] as Job, db, jobLimits[name])
  return out
}

export async function runJobs(db: Sql = sql): Promise<Record<string, unknown>> {
  return Object.assign({}, ...(await Promise.all(loops.map((names) => runLoop(names, db)))))
}

const REVOKE_MS = 3_000

export function startJobs(everyMs = 60_000) {
  const stops = loops.map((names) => {
    let running = false
    const tick = async () => {
      if (running) return
      running = true
      try {
        await runLoop(names, sql)
      } finally {
        running = false
      }
    }
    const timer = setInterval(tick, everyMs)
    setTimeout(tick, 5_000)
    return () => clearInterval(timer)
  })
  let telling = false
  const revoke = setInterval(async () => {
    if (telling) return
    telling = true
    await sendRevocations().catch((e) => console.error(`SFTP revocations failed: ${e instanceof Error ? e.message : e}`))
    telling = false
  }, REVOKE_MS)
  stops.push(() => clearInterval(revoke))
  return () => stops.forEach((stop) => stop())
}
