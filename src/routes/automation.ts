import { Hono } from 'hono'
import type { Schedule, ScheduleStep } from '../../contract/types'
import { CronError, minutesBetween, nextRun, normalise, validTimezone } from '../lib/cron'
import type { Permission } from '../../contract/permissions'
import { sql, type Sql } from '../lib/db'
import { ApiError, bad, body, bool, conflict, int, notFound, str } from '../lib/http'
import { BACKUP_MINUTES, MAX_DELAY, NO_BACKUPS, TOO_OFTEN, backupLimit, canOf, dropSchedule, mayBackUp, nodeTasks, patterns, sendSchedule, whyPaused } from '../lib/schedules'
import { daemonOf } from '../lib/server-view'
import { access, log, type Access } from '../lib/servers'

export const automation = new Hono()

const actions = ['command', 'power', 'backup', 'delete_files', 'wait', 'announce'] as const
const signals = ['start', 'stop', 'restart', 'kill']
const MAX_STEPS = 20

type Row = { id: string; daemon_id: string | null; name: string; cron: string; timezone: string; enabled: boolean; only_when_online: boolean; last_run_at: Date | null; next_run_at: Date | null; last_ok: boolean | null; last_error: string | null; waiting_since: Date | null; wait_error: string | null }
type StepRow = { schedule_id: string; action: ScheduleStep['action']; payload: string; delay_secs: number; continue_on_failure: boolean }
type Input = { name: string; cron: string; timezone: string; enabled: boolean; onlyWhenOnline: boolean; steps: ScheduleStep[] }

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null)

const out = (r: Row, all: StepRow[], limit: number): Schedule => {
  const steps = all.filter((s) => s.schedule_id === r.id)
  const paused = r.enabled ? whyPaused(r.cron, steps, limit) : null
  return {
    id: r.id,
    name: r.name,
    cron: r.cron,
    timezone: r.timezone,
    enabled: r.enabled,
    onlyWhenOnline: r.only_when_online,
    lastRunAt: iso(r.last_run_at),
    nextRunAt: paused ? null : iso(r.next_run_at),
    lastOk: r.last_ok,
    lastError: r.last_ok === false ? r.last_error : null,
    waiting: r.waiting_since ? { since: iso(r.waiting_since)!, reason: r.wait_error } : null,
    paused,
    steps: steps.map((s) => ({ action: s.action, payload: s.payload, delaySecs: s.delay_secs, continueOnFailure: s.continue_on_failure })),
  }
}

function checkStep(v: unknown, i: number, canDelete: boolean): ScheduleStep {
  const f = `steps.${i}`
  if (!v || typeof v !== 'object') throw bad(`Step ${i + 1} is not valid.`, f)
  const s = v as Record<string, unknown>
  const action = s.action as ScheduleStep['action']
  if (!actions.includes(action)) throw bad(`Step ${i + 1} needs an action: command, power, backup, wait or announce.`, `${f}.action`)
  const delaySecs = s.delaySecs === undefined || s.delaySecs === null ? 0 : int(s.delaySecs, `${f}.delaySecs`, { min: 0, max: MAX_DELAY })
  const continueOnFailure = s.continueOnFailure === undefined ? false : bool(s.continueOnFailure, `${f}.continueOnFailure`)
  let payload = ''
  const raw = typeof s.payload === 'number' ? String(s.payload) : s.payload
  if (action === 'command' || action === 'announce') {
    payload = str(raw, `${f}.payload`, { max: action === 'command' ? 2000 : 500 })
    if (/[\r\n\0]/.test(payload)) throw bad(`Step ${i + 1} must be a single line.`, `${f}.payload`)
  } else if (action === 'power') {
    payload = str(raw, `${f}.payload`)
    if (!signals.includes(payload)) throw bad(`Step ${i + 1} must be start, stop, restart or kill.`, `${f}.payload`)
  } else if (action === 'wait') {
    payload = String(int(raw, `${f}.payload`, { min: 1, max: MAX_DELAY }))
  } else if (action === 'backup') {
    payload = str(raw, `${f}.payload`, { max: 4000, optional: true })
    if (payload.includes('\0')) throw bad(`Step ${i + 1} has a character that can't be in a path.`, `${f}.payload`)
  } else if (action === 'delete_files') {
    if (!canDelete) throw bad(`Step ${i + 1}: the daemon on this node is too old to delete files on a schedule. Update the node first.`, `${f}.action`)
    const list = patterns(str(raw, `${f}.payload`, { max: 4000 }))
    if (!list.length || list.length > 50) throw bad(`Step ${i + 1} needs 1 to 50 files or folders.`, `${f}.payload`)
    if (list.some((p) => p.split('/').includes('..') || p === '*' || p === '**' || p === '.' || /[\0\\]/.test(p))) throw bad(`Step ${i + 1} can only delete named files and folders inside the server, like logs/*.gz.`, `${f}.payload`)
    payload = list.join('\n')
  }
  return { action, payload, delaySecs, continueOnFailure }
}

const needs = (s: Pick<ScheduleStep, 'action' | 'payload'>): [Permission, string] | null => {
  if (s.action === 'command' || s.action === 'announce') return ['console.send', 'send commands']
  if (s.action === 'power') return [`power.${s.payload}` as Permission, `${s.payload} it`]
  if (s.action === 'backup') return ['backups.create', 'make backups']
  if (s.action === 'delete_files') return ['files.delete', 'delete files']
  return null
}

function mayAdd(a: Access, steps: ScheduleStep[], before: Pick<ScheduleStep, 'action' | 'payload'>[] = []) {
  const had = new Set(before.map((s) => `${s.action} ${s.payload}`))
  steps.forEach((s, i) => {
    const need = needs(s)
    if (need && !had.has(`${s.action} ${s.payload}`) && !a.permissions.includes(need[0])) throw new ApiError(403, 'forbidden', `Step ${i + 1} needs the right to ${need[1]} on this server.`, `steps.${i}.action`)
  })
}

async function read(c: Parameters<typeof body>[0], a: Access): Promise<Input> {
  const b = await body<Record<string, unknown>>(c)
  const name = str(b.name, 'name', { max: 100 })
  let cron: string
  try {
    cron = normalise(str(b.cron, 'cron', { max: 200 }))
  } catch (e) {
    if (e instanceof CronError) throw bad(e.message, 'cron')
    throw e
  }
  const timezone = b.timezone === undefined || b.timezone === null || b.timezone === '' ? 'UTC' : str(b.timezone, 'timezone', { max: 64 })
  if (!validTimezone(timezone)) throw bad('That timezone is not one we know. Use a name like Europe/Berlin.', 'timezone')
  const enabled = b.enabled === undefined ? true : bool(b.enabled, 'enabled')
  const onlyWhenOnline = b.onlyWhenOnline === undefined ? false : bool(b.onlyWhenOnline, 'onlyWhenOnline')
  if (!Array.isArray(b.steps) || !b.steps.length) throw bad('Add at least one step.', 'steps')
  if (b.steps.length > MAX_STEPS) throw bad(`A schedule can have at most ${MAX_STEPS} steps.`, 'steps')
  const { deleteFiles } = await canOf(a.server.node_id)
  const steps = b.steps.map((s, i) => checkStep(s, i, deleteFiles))
  if (!steps.some((s) => s.action !== 'wait')) throw bad('Add at least one step that does something besides waiting.', 'steps')
  nodeTasks(steps, a.server)
  return { name, cron, timezone, enabled, onlyWhenOnline, steps }
}

async function load(a: Access, id?: string) {
  const one = id ?? null
  const rows = (await sql`
    select id::text, daemon_id::text, name, cron, timezone, enabled, only_when_online, last_run_at, next_run_at, last_ok, last_error, waiting_since, wait_error
    from schedules where server_id = ${a.server.id} and (${one}::bigint is null or id = ${one}::bigint) order by schedules.id`) as Row[]
  const ids = rows.map((r) => r.id)
  const steps = ids.length ? ((await sql`select schedule_id::text, action, payload, delay_secs, continue_on_failure from schedule_steps where schedule_id = any(${sql.array(ids, 'INT8')}) order by schedule_id, sort`) as StepRow[]) : []
  return { rows, steps, limit: await backupLimit(a.server.id) }
}

async function find(a: Access, ref: string) {
  if (!/^\d+$/.test(ref)) throw notFound('Schedule')
  const { rows, steps, limit } = await load(a, ref)
  if (!rows[0]) throw notFound('Schedule')
  return { row: rows[0], steps, limit }
}

const next = (s: Input) => (s.enabled ? nextRun(s.cron, s.timezone, new Date()) : null)

automation.get('/servers/:id/schedules', async (c) => {
  const a = await access(c, 'schedules.read')
  const { rows, steps, limit } = await load(a)
  return c.json(rows.map((r) => out(r, steps, limit)))
})

automation.post('/servers/:id/schedules', async (c) => {
  const a = await access(c, 'schedules.write')
  const s = await read(c, a)
  mayAdd(a, s.steps)
  const id = await sql.begin(async (tx) => {
    await tx`select id from servers where id = ${a.server.id} for update`
    const [{ n }] = await tx`select count(*)::int as n from schedules where server_id = ${a.server.id}`
    if (n >= 50) throw conflict('A server can have at most 50 schedules.')
    await mayBackUp(a.server.id, s, null, tx as unknown as Sql)
    const [r] = await tx`
      insert into schedules (server_id, name, cron, timezone, enabled, only_when_online, next_run_at)
      values (${a.server.id}, ${s.name}, ${s.cron}, ${s.timezone}, ${s.enabled}, ${s.onlyWhenOnline}, ${next(s)}) returning id::text`
    for (const [i, st] of s.steps.entries()) await tx`insert into schedule_steps (schedule_id, sort, action, payload, delay_secs, continue_on_failure) values (${r.id}, ${i}, ${st.action}, ${st.payload}, ${st.delaySecs}, ${st.continueOnFailure})`
    await sendSchedule(r.id, null, s, a.server, tx as unknown as Sql)
    return r.id as string
  })
  await log(a, 'schedule.create', s.name, { schedule: id })
  const { row, steps, limit } = await find(a, id)
  return c.json(out(row, steps, limit), 201)
})

automation.put('/servers/:id/schedules/:schedule', async (c) => {
  const a = await access(c, 'schedules.write')
  const { row, steps: before } = await find(a, c.req.param('schedule'))
  const s = await read(c, a)
  mayAdd(a, s.steps, before)
  await sql.begin(async (tx) => {
    await tx`select id from servers where id = ${a.server.id} for update`
    await mayBackUp(a.server.id, s, { id: row.id, cron: row.cron, steps: (await tx`select action from schedule_steps where schedule_id = ${row.id}`) as unknown as StepRow[] }, tx as unknown as Sql)
    await tx`update schedules set name = ${s.name}, cron = ${s.cron}, timezone = ${s.timezone}, enabled = ${s.enabled}, only_when_online = ${s.onlyWhenOnline}, next_run_at = ${next(s)} where id = ${row.id}`
    await tx`delete from schedule_steps where schedule_id = ${row.id}`
    for (const [i, st] of s.steps.entries()) await tx`insert into schedule_steps (schedule_id, sort, action, payload, delay_secs, continue_on_failure) values (${row.id}, ${i}, ${st.action}, ${st.payload}, ${st.delaySecs}, ${st.continueOnFailure})`
    await sendSchedule(row.id, row.daemon_id, s, a.server, tx as unknown as Sql)
  })
  await log(a, 'schedule.update', s.name, { schedule: row.id })
  const fresh = await find(a, row.id)
  return c.json(out(fresh.row, fresh.steps, fresh.limit))
})

automation.delete('/servers/:id/schedules/:schedule', async (c) => {
  const a = await access(c, 'schedules.write')
  const { row } = await find(a, c.req.param('schedule'))
  await sql.begin(async (tx) => {
    await tx`delete from schedules where id = ${row.id}`
    if (row.daemon_id) await dropSchedule(a.server, row.daemon_id, tx as unknown as Sql)
  })
  await log(a, 'schedule.delete', row.name, { schedule: row.id })
  return c.json({ ok: true })
})

automation.post('/servers/:id/schedules/:schedule/run', async (c) => {
  const a = await access(c, 'schedules.run')
  const { row, steps, limit } = await find(a, c.req.param('schedule'))
  if (a.server.status === 'suspended') throw conflict('This server is suspended.')
  if (!limit && steps.some((s) => s.action === 'backup')) throw conflict(NO_BACKUPS)
  if (!row.daemon_id) throw conflict('This schedule has not reached the node yet. It is sent as soon as the node answers.')
  const d = await daemonOf(a)
  await d.call('POST', `/api/servers/${a.server.uuid}/schedules/${row.daemon_id}/run`)
  const [u] = (await sql`update schedules set last_run_at = now(), last_ok = null, last_error = null where id = ${row.id} returning id::text, daemon_id::text, name, cron, timezone, enabled, only_when_online, last_run_at, next_run_at, last_ok, last_error, waiting_since, wait_error`) as Row[]
  await log(a, 'schedule.run', row.name, { schedule: row.id })
  return c.json(out(u, steps, limit))
})

automation.get('/servers/:id/schedules/:schedule/runs', async (c) => {
  const a = await access(c, 'schedules.read')
  const { row } = await find(a, c.req.param('schedule'))
  const rows = await sql`select id::text, started_at, finished_at, ok, skipped, error from schedule_runs where schedule_id = ${row.id} order by started_at desc limit 50`
  return c.json({ items: rows.map((r: any) => ({ id: r.id, startedAt: iso(r.started_at), finishedAt: iso(r.finished_at), ok: r.ok, skipped: r.skipped, error: r.error })) })
})

export function checkBackupPlan(v: unknown): { cron: string; timezone: string } {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw bad('backup needs a time, like { "cron": "0 4 * * *" }.', 'backup')
  const o = v as Record<string, unknown>
  let cron: string
  try {
    cron = normalise(str(o.cron, 'backup.cron', { max: 200 }))
  } catch (e) {
    if (e instanceof CronError) throw bad(e.message, 'backup.cron')
    throw e
  }
  const timezone = o.timezone === undefined || o.timezone === null || o.timezone === '' ? 'UTC' : str(o.timezone, 'backup.timezone', { max: 64 })
  if (!validTimezone(timezone)) throw bad('That timezone is not one we know. Use a name like Europe/Berlin.', 'backup.timezone')
  if (minutesBetween(cron) < BACKUP_MINUTES) throw bad(TOO_OFTEN, 'backup.cron')
  return { cron, timezone }
}

export async function firstBackup(tx: Sql, serverId: string, plan: { cron: string; timezone: string }) {
  const [r] = await tx`insert into schedules (server_id, name, cron, timezone, next_run_at, waiting_since) values (${serverId}, 'Backup', ${plan.cron}, ${plan.timezone}, ${nextRun(plan.cron, plan.timezone, new Date())}, now()) returning id::text`
  await tx`insert into schedule_steps (schedule_id, sort, action, payload) values (${r.id}, 0, 'backup', '')`
}
