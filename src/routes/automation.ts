import { Hono } from 'hono'
import type { Schedule, ScheduleStep } from '../../contract/types'
import { CronError, nextRun, normalise, toUtc, validTimezone } from '../lib/cron'
import { sql } from '../lib/db'
import { ApiError, bad, body, bool, conflict, int, notFound, str } from '../lib/http'
import { daemonOf } from '../lib/server-view'
import { access, log, type Access } from '../lib/servers'

export const automation = new Hono()

const actions = ['command', 'power', 'backup', 'delete_files', 'wait', 'announce'] as const
const signals = ['start', 'stop', 'restart', 'kill']
const MAX_STEPS = 20
const MAX_DELAY = 900

type Row = { id: string; daemon_id: string | null; name: string; cron: string; timezone: string; enabled: boolean; only_when_online: boolean; last_run_at: Date | null; next_run_at: Date | null }
type StepRow = { schedule_id: string; action: ScheduleStep['action']; payload: string; delay_secs: number; continue_on_failure: boolean }
type Input = { name: string; cron: string; timezone: string; enabled: boolean; onlyWhenOnline: boolean; steps: ScheduleStep[] }

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null)

const out = (r: Row, steps: StepRow[]): Schedule => ({
  id: r.id,
  name: r.name,
  cron: r.cron,
  timezone: r.timezone,
  enabled: r.enabled,
  onlyWhenOnline: r.only_when_online,
  lastRunAt: iso(r.last_run_at),
  nextRunAt: iso(r.next_run_at),
  steps: steps.filter((s) => s.schedule_id === r.id).map((s) => ({ action: s.action, payload: s.payload, delaySecs: s.delay_secs, continueOnFailure: s.continue_on_failure })),
})

function checkStep(v: unknown, i: number): ScheduleStep {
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
    throw bad(`Step ${i + 1}: deleting files on a schedule is not supported by nodes yet.`, `${f}.action`)
  }
  return { action, payload, delaySecs, continueOnFailure }
}

async function read(c: Parameters<typeof body>[0]): Promise<Input> {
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
  const steps = b.steps.map(checkStep)
  if (!steps.some((s) => s.action !== 'wait')) throw bad('Add at least one step that does something besides waiting.', 'steps')
  daemonTasks(steps)
  return { name, cron, timezone, enabled, onlyWhenOnline, steps }
}

function daemonTasks(steps: ScheduleStep[]) {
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
    else if (s.action === 'announce') tasks.push({ action: 'command', command: `say ${s.payload}`, ...base })
    else if (s.action === 'power') tasks.push({ action: 'power', power: s.payload, ...base })
    else if (s.action === 'backup') tasks.push({ action: 'backup', ignore: s.payload, ...base })
  })
  return tasks
}

const forDaemon = (s: Input) => ({
  name: s.name,
  cron: toUtc(s.cron, s.timezone),
  timezone: s.timezone,
  enabled: s.enabled,
  only_when_online: s.onlyWhenOnline,
  tasks: daemonTasks(s.steps),
})

async function load(a: Access, id?: string) {
  const one = id ?? null
  const rows = (await sql`
    select id::text, daemon_id::text, name, cron, timezone, enabled, only_when_online, last_run_at, next_run_at
    from schedules where server_id = ${a.server.id} and (${one}::bigint is null or id = ${one}::bigint) order by schedules.id`) as Row[]
  const ids = rows.map((r) => r.id)
  const steps = ids.length ? ((await sql`select schedule_id::text, action, payload, delay_secs, continue_on_failure from schedule_steps where schedule_id = any(${sql.array(ids, 'INT8')}) order by schedule_id, sort`) as StepRow[]) : []
  return { rows, steps }
}

async function find(a: Access, ref: string) {
  if (!/^\d+$/.test(ref)) throw notFound('Schedule')
  const { rows, steps } = await load(a, ref)
  if (!rows[0]) throw notFound('Schedule')
  return { row: rows[0], steps }
}

const daemonId = (v: unknown): string | null => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const id = (v as { id?: unknown }).id
  if (typeof id === 'number' && Number.isFinite(id)) return String(id)
  if (typeof id === 'string' && /^[\w.:-]{1,128}$/.test(id)) return id
  return null
}

const next = (s: Input) => (s.enabled ? nextRun(s.cron, s.timezone, new Date()) : null)

automation.get('/servers/:id/schedules', async (c) => {
  const a = await access(c, 'schedules.read')
  const { rows, steps } = await load(a)
  return c.json(rows.map((r) => out(r, steps)))
})

automation.post('/servers/:id/schedules', async (c) => {
  const a = await access(c, 'schedules.write')
  const s = await read(c)
  const id = await sql.begin(async (tx) => {
    await tx`select id from servers where id = ${a.server.id} for update`
    const [{ n }] = await tx`select count(*)::int as n from schedules where server_id = ${a.server.id}`
    if (n >= 50) throw conflict('A server can have at most 50 schedules.')
    const [r] = await tx`
      insert into schedules (server_id, name, cron, timezone, enabled, only_when_online, next_run_at)
      values (${a.server.id}, ${s.name}, ${s.cron}, ${s.timezone}, ${s.enabled}, ${s.onlyWhenOnline}, ${next(s)}) returning id::text`
    for (const [i, st] of s.steps.entries()) await tx`insert into schedule_steps (schedule_id, sort, action, payload, delay_secs, continue_on_failure) values (${r.id}, ${i}, ${st.action}, ${st.payload}, ${st.delaySecs}, ${st.continueOnFailure})`
    const d = await daemonOf(a)
    const saved = daemonId(await d.call<unknown>('POST', `/api/servers/${a.server.uuid}/schedules`, forDaemon(s)))
    if (saved) await tx`update schedules set daemon_id = ${saved} where id = ${r.id}`
    return r.id as string
  })
  await log(a, 'schedule.create', s.name, { schedule: id })
  const { row, steps } = await find(a, id)
  return c.json(out(row, steps), 201)
})

automation.put('/servers/:id/schedules/:schedule', async (c) => {
  const a = await access(c, 'schedules.write')
  const { row } = await find(a, c.req.param('schedule'))
  const s = await read(c)
  await sql.begin(async (tx) => {
    await tx`update schedules set name = ${s.name}, cron = ${s.cron}, timezone = ${s.timezone}, enabled = ${s.enabled}, only_when_online = ${s.onlyWhenOnline}, next_run_at = ${next(s)} where id = ${row.id}`
    await tx`delete from schedule_steps where schedule_id = ${row.id}`
    for (const [i, st] of s.steps.entries()) await tx`insert into schedule_steps (schedule_id, sort, action, payload, delay_secs, continue_on_failure) values (${row.id}, ${i}, ${st.action}, ${st.payload}, ${st.delaySecs}, ${st.continueOnFailure})`
    const d = await daemonOf(a)
    const payload = forDaemon(s)
    let saved: string | null = null
    let kept = false
    if (row.daemon_id) {
      try {
        saved = daemonId(await d.call<unknown>('PUT', `/api/servers/${a.server.uuid}/schedules/${row.daemon_id}`, payload)) ?? row.daemon_id
        kept = true
      } catch (e) {
        if (!(e instanceof ApiError) || !(e.status === 404 || /no schedule/i.test(e.message))) throw e
      }
    }
    if (!kept) saved = daemonId(await d.call<unknown>('POST', `/api/servers/${a.server.uuid}/schedules`, payload))
    if (saved && saved !== row.daemon_id) await tx`update schedules set daemon_id = ${saved} where id = ${row.id}`
  })
  await log(a, 'schedule.update', s.name, { schedule: row.id })
  const fresh = await find(a, row.id)
  return c.json(out(fresh.row, fresh.steps))
})

automation.delete('/servers/:id/schedules/:schedule', async (c) => {
  const a = await access(c, 'schedules.write')
  const { row } = await find(a, c.req.param('schedule'))
  await sql.begin(async (tx) => {
    await tx`delete from schedules where id = ${row.id}`
    if (row.daemon_id) {
      try {
        const d = await daemonOf(a)
        await d.call('DELETE', `/api/servers/${a.server.uuid}/schedules/${row.daemon_id}`)
      } catch (e) {
        if (!(e instanceof ApiError) || !(e.status === 404 || /no schedule/i.test(e.message))) throw e
      }
    }
  })
  await log(a, 'schedule.delete', row.name, { schedule: row.id })
  return c.json({ ok: true })
})

automation.post('/servers/:id/schedules/:schedule/run', async (c) => {
  const a = await access(c, 'schedules.run')
  const { row, steps } = await find(a, c.req.param('schedule'))
  if (!row.daemon_id) throw conflict('This schedule has not reached the node yet. Save it again, then run it.')
  const d = await daemonOf(a)
  await d.call('POST', `/api/servers/${a.server.uuid}/schedules/${row.daemon_id}/run`)
  const [u] = (await sql`update schedules set last_run_at = now() where id = ${row.id} returning id::text, daemon_id::text, name, cron, timezone, enabled, only_when_online, last_run_at, next_run_at`) as Row[]
  await log(a, 'schedule.run', row.name, { schedule: row.id })
  return c.json(out(u, steps))
})
