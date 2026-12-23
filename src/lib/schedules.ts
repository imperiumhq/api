import type { ScheduleStep } from '../../contract/types'
import { daemonFor } from '../daemon/client'
import { minutesBetween, utcCron } from './cron'
import { sql, type Sql } from './db'
import { adminGame, sayCommand } from './gamecmd'
import { ApiError, bad, conflict } from './http'
import { featuresOf } from './node-features'

export const MAX_DELAY = 900

export type Plan = { name: string; cron: string; timezone: string; enabled: boolean; onlyWhenOnline: boolean; steps: ScheduleStep[] }
export type Can = { timezone: boolean; deleteFiles: boolean }
export type Home = { id: string; uuid: string; node_id: string; game: string; software: string }

export const NO_BACKUPS = 'This server has no backups on its plan, so this schedule is paused. Take the backup step out, or ask for a plan with backups.'
export const BACKUP_MINUTES = 15
export const TOO_OFTEN = `A schedule with a backup can run at most every ${BACKUP_MINUTES} minutes.`
const HELD_OFTEN = `${TOO_OFTEN} This one runs more often, so it is paused. Pick other times or take the backup step out.`
export const BACKUP_SCHEDULES = 10
export const BACKUP_STEPS = 2

const backupsIn = (steps: Pick<ScheduleStep, 'action'>[]) => steps.filter((s) => s.action === 'backup').length

const tooOften = (cron: string) => minutesBetween(cron) < BACKUP_MINUTES

export async function mayBackUp(serverId: string, { cron, steps }: Pick<Plan, 'cron' | 'steps'>, before: { id: string; cron: string; steps: Pick<ScheduleStep, 'action'>[] } | null, db: Sql) {
  const [now, had] = [backupsIn(steps), backupsIn(before?.steps ?? [])]
  if (now && !(had && before?.cron === cron) && tooOften(cron)) throw bad(TOO_OFTEN, 'cron')
  if (now <= had) return
  const at = `steps.${steps.findIndex((s) => s.action === 'backup')}.action`
  const [s] = await db`
    select s.backup_limit, (select count(*)::int from schedules c where c.server_id = s.id and c.id is distinct from ${before?.id ?? null}::bigint and exists (select 1 from schedule_steps t where t.schedule_id = c.id and t.action = 'backup')) as others
    from servers s where s.id = ${serverId}`
  if (!Number(s?.backup_limit)) throw bad('This server has no backups on its plan, so a schedule can not make one.', at)
  if (now > BACKUP_STEPS) throw bad(`A schedule can make at most ${BACKUP_STEPS} backups.`, at)
  if (!had && s.others >= BACKUP_SCHEDULES) throw conflict(`At most ${BACKUP_SCHEDULES} schedules of a server can make backups.`)
}

export const whyPaused = (cron: string, steps: Pick<ScheduleStep, 'action'>[], limit: number) => (!backupsIn(steps) ? null : !limit ? NO_BACKUPS : tooOften(cron) ? HELD_OFTEN : null)

export async function backupLimit(serverId: string, db: Sql = sql) {
  const [s] = await db`select backup_limit from servers where id = ${serverId}`
  return Number(s?.backup_limit ?? 0)
}

export const patterns = (payload: string) => payload.split(/[\n,]/).map((p) => p.trim().replace(/^\/+/, '')).filter(Boolean)

const say = (home: Pick<Home, 'game' | 'software'>, text: string) => sayCommand(adminGame(home.game, home.software), text)

export function nodeTasks(steps: ScheduleStep[], home: Pick<Home, 'game' | 'software'>) {
  const tasks: Record<string, unknown>[] = []
  let carry = 0
  steps.forEach((s, i) => {
    if (s.action === 'wait') {
      carry += Number(s.payload) + s.delaySecs
      return
    }
    const delay = carry + s.delaySecs
    if (delay > MAX_DELAY) throw bad(`Step ${i + 1} waits more than ${MAX_DELAY / 60} minutes in total. Split it into shorter waits between steps.`, `steps.${i}`)
    carry = 0
    const base = { delay_secs: delay, continue_on_failure: s.continueOnFailure }
    if (s.action === 'command') tasks.push({ action: 'command', command: s.payload, ...base })
    else if (s.action === 'announce') tasks.push({ action: 'command', command: say(home, s.payload), ...base })
    else if (s.action === 'power') tasks.push({ action: 'power', power: s.payload, ...base })
    else if (s.action === 'backup') tasks.push({ action: 'backup', ignore: s.payload, ...base })
    else if (s.action === 'delete_files') tasks.push({ action: 'delete_files', files: patterns(s.payload), ...base })
  })
  return tasks
}

export async function canOf(nodeId: string, db: Sql = sql): Promise<Can> {
  const [n] = await db`select facts from nodes where id = ${nodeId}`
  const f = featuresOf(n?.facts) ?? []
  return { timezone: f.includes('schedule-timezone'), deleteFiles: f.includes('schedule-delete-files') }
}

export function cronFor(p: Pick<Plan, 'cron' | 'timezone'>, can: Can, at = new Date()): { cron: string; key: string } | null {
  if (can.timezone) return { cron: p.cron, key: `${p.cron}|${p.timezone}` }
  const cron = utcCron(p.cron, p.timezone, at)
  return cron === null ? null : { cron, key: `${cron}|UTC` }
}

export const TOO_OLD = (tz: string) => `The daemon on this node is too old to run these times in ${tz}. Update the node, or pick UTC.`

function nodeBody(p: Plan, home: Home, can: Can, at = new Date()) {
  const c = cronFor(p, can, at)
  if (!c) throw bad(TOO_OLD(p.timezone), 'timezone')
  if (!can.deleteFiles && p.steps.some((s) => s.action === 'delete_files')) throw bad('The daemon on this node is too old to delete files on a schedule. Update the node first.', 'steps')
  return { key: c.key, body: { name: p.name, cron: c.cron, timezone: p.timezone, enabled: p.enabled, only_when_online: p.onlyWhenOnline, tasks: nodeTasks(p.steps, home) } }
}

const idOf = (v: unknown): string | null => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const id = (v as { id?: unknown }).id
  if (typeof id === 'number' && Number.isFinite(id)) return String(id)
  if (typeof id === 'string' && /^[\w.:-]{1,128}$/.test(id)) return id
  return null
}

const lost = (e: unknown) => e instanceof ApiError && (e.status === 404 || /no schedule/i.test(e.message))
const away = (e: unknown) => e instanceof ApiError && e.status === 503

export async function sendSchedule(id: string, daemonId: string | null, plan: Plan, home: Home, db: Sql = sql): Promise<{ sent: boolean }> {
  const paused = plan.enabled ? whyPaused(plan.cron, plan.steps, await backupLimit(home.id, db)) : null
  const { key, body } = nodeBody(paused ? { ...plan, enabled: false } : plan, home, await canOf(home.node_id, db))
  const path = `/api/servers/${home.uuid}/schedules`
  try {
    const d = await daemonFor(home.node_id)
    let saved = daemonId
    let kept = false
    if (daemonId) {
      try {
        saved = idOf(await d.call<unknown>('PUT', `${path}/${daemonId}`, body)) ?? daemonId
        kept = true
      } catch (e) {
        if (!lost(e)) throw e
      }
    }
    if (!kept) saved = idOf(await d.call<unknown>('POST', path, body))
    if (paused) {
      const title = `${plan.name} is paused on `
      await db`insert into notifications (user_id, server_id, kind, title, body)
        select s.owner_id, s.id, 'update', ${title}::text || s.name, ${paused} from schedules c join servers s on s.id = c.server_id
        where c.id = ${id} and coalesce(c.sent_cron, '') not like '%|paused'
          and (c.sent_cron is not null or c.daemon_id is not null or not exists (select 1 from notifications n where n.server_id = s.id and n.user_id = s.owner_id and n.body = ${paused}))`
    }
    await db`update schedules set daemon_id = ${saved}, sent_cron = ${paused ? `${key}|paused` : key}, waiting_since = null, wait_error = null where id = ${id}`
    return { sent: true }
  } catch (e) {
    if (!away(e)) throw e
    await db`update schedules set waiting_since = coalesce(waiting_since, now()), wait_error = ${(e as Error).message} where id = ${id}`
    return { sent: false }
  }
}

export async function dropSchedule(home: Pick<Home, 'id' | 'uuid' | 'node_id'>, daemonId: string, db: Sql = sql) {
  try {
    await (await daemonFor(home.node_id)).call('DELETE', `/api/servers/${home.uuid}/schedules/${daemonId}`)
    return true
  } catch (e) {
    if (lost(e)) return true
    if (!away(e)) throw e
    await db`insert into schedule_removals (server_id, daemon_id, node_id) values (${home.id}, ${daemonId}, ${home.node_id}) on conflict do nothing`
    return false
  }
}

type Waiting = Home & { schedule: string; daemon_id: string | null; name: string; cron: string; timezone: string; enabled: boolean; only_when_online: boolean }

const stepsOf = async (id: string, db: Sql): Promise<ScheduleStep[]> =>
  (await db`select action, payload, delay_secs, continue_on_failure from schedule_steps where schedule_id = ${id} order by sort`).map((s: any) => ({ action: s.action, payload: s.payload, delaySecs: s.delay_secs, continueOnFailure: s.continue_on_failure }))

export async function deliverSchedules(nodeId: string, db: Sql = sql) {
  const gone = (await db`select r.daemon_id, s.id::text, s.uuid::text, s.node_id::text, r.node_id::text as old_node from schedule_removals r join servers s on s.id = r.server_id where r.node_id = ${nodeId} order by r.created_at limit 200`) as (Home & { daemon_id: string; old_node: string })[]
  for (const g of gone) {
    if (g.node_id === g.old_node && !(await dropSchedule(g, g.daemon_id, db).catch(() => true))) return { sent: 0, left: gone.length }
    await db`delete from schedule_removals where server_id = ${g.id} and daemon_id = ${g.daemon_id}`
  }
  const rows = (await db`
    select c.id::text as schedule, c.daemon_id, c.name, c.cron, c.timezone, c.enabled, c.only_when_online, s.id::text, s.uuid::text, s.node_id::text, s.game, s.software
    from schedules c join servers s on s.id = c.server_id
    where s.node_id = ${nodeId} and c.waiting_since is not null and s.status is distinct from 'transferring' order by c.waiting_since, c.id limit 500`) as Waiting[]
  let sent = 0
  for (const r of rows) {
    try {
      const plan = { name: r.name, cron: r.cron, timezone: r.timezone, enabled: r.enabled, onlyWhenOnline: r.only_when_online, steps: await stepsOf(r.schedule, db) }
      if (!(await sendSchedule(r.schedule, r.daemon_id, plan, r, db)).sent) break
      sent++
    } catch (e) {
      if (!(e instanceof ApiError)) throw e
      await db`update schedules set wait_error = ${e.message} where id = ${r.schedule}`
    }
  }
  return { sent, left: rows.length - sent }
}

export const resendSchedules = (serverId: string, db: Sql = sql) => db`update schedules set daemon_id = null, sent_cron = null, waiting_since = now(), wait_error = null where server_id = ${serverId}`

export async function refreshSchedules(db: Sql = sql, now = new Date()) {
  const rows = await db`
    select c.id::text, c.cron, c.timezone, c.sent_cron, n.facts, b.makes, s.backup_limit
    from schedules c join servers s on s.id = c.server_id join nodes n on n.id = s.node_id cross join lateral (select exists (select 1 from schedule_steps t where t.schedule_id = c.id and t.action = 'backup') as makes) b
    where c.enabled and c.waiting_since is null and c.daemon_id is not null and (c.timezone not in ('UTC', 'Etc/UTC') or b.makes) order by c.id limit 20000`
  const stale: string[] = []
  for (const r of rows) {
    const paused = !!whyPaused(r.cron, r.makes ? [{ action: 'backup' }] : [], Number(r.backup_limit))
    const utc = r.timezone === 'UTC' || r.timezone === 'Etc/UTC'
    if (utc && paused === String(r.sent_cron).endsWith('|paused')) continue
    const f = featuresOf(r.facts) ?? []
    const want = cronFor(r as Plan, { timezone: f.includes('schedule-timezone'), deleteFiles: true }, now)
    if (want && (paused ? `${want.key}|paused` : want.key) !== r.sent_cron) stale.push(r.id)
  }
  if (stale.length) await db`update schedules set waiting_since = now() where id = any(${stale}::bigint[])`
  return stale.length
}

export type RunReport = { serverId: string; daemonId: string; startedAt: Date; finishedAt: Date | null; ok: boolean; skipped: boolean; error: string | null }

export async function saveRuns(runs: RunReport[], db: Sql = sql) {
  let stored = 0
  for (const r of runs) {
    const fresh = await db.begin(async (tx) => {
      const [s] = await tx`select c.id::text, c.name, c.last_ok, c.last_run_at, v.name as server, v.owner_id::text from schedules c join servers v on v.id = c.server_id where c.server_id = ${r.serverId} and c.daemon_id = ${r.daemonId} for update of c`
      if (!s) return false
      const [made] = await tx`insert into schedule_runs (schedule_id, started_at, finished_at, ok, skipped, error) values (${s.id}, ${r.startedAt}, ${r.finishedAt}, ${r.ok}, ${r.skipped}, ${r.error}) on conflict do nothing returning id`
      if (!made) return false
      if (r.skipped) return true
      const [last] = await tx`update schedules set last_run_at = greatest(last_run_at, ${r.startedAt}::timestamptz), last_ok = ${r.ok}, last_error = ${r.error} where id = ${s.id}
        and not exists (select 1 from schedule_runs x where x.schedule_id = ${s.id} and not x.skipped and x.started_at > ${r.startedAt}::timestamptz) returning 1 as ok`
      if (last && !r.ok && s.last_ok !== false)
        await tx`insert into notifications (user_id, server_id, kind, title, body) values (${s.owner_id}, ${r.serverId}, 'update', ${`${s.name} failed on ${s.server}`}, ${(r.error ?? 'The node did not say why.').slice(0, 1000)})`
      return true
    })
    if (fresh) stored++
  }
  return stored
}

type NodeSchedule = { id?: unknown; last_run?: { started_at?: unknown; finished_at?: unknown; ok?: unknown; error?: unknown } | null }

export function lastRunOf(serverId: string, s: NodeSchedule): RunReport | null {
  const id = idOf(s)
  const r = s.last_run
  if (!id || !r || typeof r.started_at !== 'number' || typeof r.ok !== 'boolean') return null
  return { serverId, daemonId: id, startedAt: new Date(r.started_at * 1000), finishedAt: typeof r.finished_at === 'number' ? new Date(r.finished_at * 1000) : null, ok: r.ok, skipped: false, error: typeof r.error === 'string' && r.error ? r.error.slice(0, 1000) : null }
}

export async function readRuns(nodeId: string, db: Sql = sql) {
  const rows = (await db`select distinct s.id::text, s.uuid::text from servers s join schedules c on c.server_id = s.id where s.node_id = ${nodeId} and c.enabled and c.daemon_id is not null order by 1 limit 500`) as { id: string; uuid: string }[]
  const d = rows.length ? await daemonFor(nodeId) : null
  const runs: RunReport[] = []
  for (const r of rows) {
    try {
      const list = await d!.call<NodeSchedule[]>('GET', `/api/servers/${r.uuid}/schedules`, undefined, undefined, 10_000)
      if (Array.isArray(list)) for (const x of list) runs.push(...[lastRunOf(r.id, x)].filter((v): v is RunReport => !!v))
    } catch (e) {
      if (!(e instanceof ApiError)) throw e
      if (away(e)) break
    }
  }
  return saveRuns(runs, db)
}
