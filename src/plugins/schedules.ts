import { allPermissions, type Permission } from '../../contract/permissions'
import { readOnly } from '../demo/guard'
import { isDemo } from '../demo/mode'
import type { Auth } from '../lib/auth'
import { nextRun, normalise, validTimezone } from '../lib/cron'
import { sql } from '../lib/db'
import { ApiError } from '../lib/http'
import { accessFor } from '../lib/servers'
import type { PluginRow } from './registry'
import { inScope, scopedServer, serverFacts } from './scope'
import { LIMITS, type PluginSchedule, type ScheduleRun } from './sdk/server/protocol'
import { runSchedule } from './supervisor'

const KEY_RE = /^[a-z0-9][a-z0-9_.-]{0,39}$/

type Row = { id: string; short_id: string; key: string; cron: string; timezone: string; payload: unknown; permission: string | null; created_by: string | null; username: string | null; enabled: boolean; next_run_at: Date; last_run_at: Date | null; last_status: PluginSchedule['lastStatus']; last_error: string | null }

const out = (r: Row): PluginSchedule => ({
  server: r.short_id,
  key: r.key,
  cron: r.cron,
  timezone: r.timezone,
  payload: r.payload,
  permission: r.permission,
  createdBy: r.created_by ? { id: r.created_by, username: r.username ?? '' } : null,
  enabled: r.enabled,
  nextRun: new Date(r.next_run_at).toISOString(),
  lastRun: r.last_run_at ? new Date(r.last_run_at).toISOString() : null,
  lastStatus: r.last_status,
  lastError: r.last_error,
})

const key = (v: unknown) => {
  if (typeof v !== 'string' || !KEY_RE.test(v)) throw new ApiError(422, 'invalid', 'Schedule keys are 1 to 40 lowercase letters, digits, dots, dashes or underscores.', 'key')
  return v
}

const select = sql`select s.id::text, v.short_id, s.key, s.cron, s.timezone, s.payload, s.permission, s.created_by::text, u.username, s.enabled, s.next_run_at, s.last_run_at, s.last_status, s.last_error
  from plugin_schedules s join servers v on v.id = s.server_id left join users u on u.id = s.created_by`

const isUser = (auth: Auth | null): auth is Auth => !!auth && !auth.user.plugin

export async function setSchedule(row: PluginRow, auth: Auth | null, p: Record<string, unknown>) {
  if (isDemo()) throw readOnly()
  const f = await scopedServer(row.manifest, p.server)
  const k = key(p.key)
  if (typeof p.cron !== 'string') throw new ApiError(422, 'invalid', 'cron must be text like "0 4 * * *".', 'cron')
  let cron: string
  try {
    cron = normalise(p.cron)
  } catch (e) {
    throw new ApiError(422, 'invalid', `cron is not valid: ${e instanceof Error ? e.message : String(e)}`, 'cron')
  }
  const tz = p.timezone === undefined || p.timezone === null || p.timezone === '' ? 'UTC' : String(p.timezone)
  if (tz.length > 64 || !validTimezone(tz)) throw new ApiError(422, 'invalid', `${tz.slice(0, 64)} is not a time zone. Use a name like Europe/Berlin.`, 'timezone')
  const permission = p.permission === undefined || p.permission === null ? null : String(p.permission)
  if (permission !== null && !allPermissions.includes(permission as Permission)) throw new ApiError(422, 'invalid', `${permission.slice(0, 40)} is not a server permission.`, 'permission')
  const payload = p.payload === undefined ? null : p.payload
  if (JSON.stringify(payload).length > 16 * 1024) throw new ApiError(422, 'invalid', 'payload must be under 16 KB.', 'payload')
  const next = nextRun(cron, tz)
  if (!next) throw new ApiError(422, 'invalid', 'That schedule never runs.', 'cron')
  const enabled = p.enabled === undefined ? true : p.enabled === true
  const by = isUser(auth) ? (await accessFor(auth, f.id, permission ? (permission as Permission) : undefined)).user.id : null
  const [{ n, has }] = await sql`select count(*)::int as n, bool_or(key = ${k}) as has from plugin_schedules where plugin_id = ${row.id} and server_id = ${f.pk}`
  if (n >= LIMITS.schedulesPerServer && !has) throw new ApiError(422, 'invalid', `A plugin can keep at most ${LIMITS.schedulesPerServer} schedules on one server.`)
  await sql`insert into plugin_schedules (plugin_id, server_id, key, cron, timezone, payload, permission, created_by, by_user, enabled, next_run_at)
    values (${row.id}, ${f.pk}, ${k}, ${cron}, ${tz}, ${JSON.stringify(payload)}::text::jsonb, ${permission}, ${by}, ${by !== null}, ${enabled}, ${next})
    on conflict (plugin_id, server_id, key) do update set cron = excluded.cron, timezone = excluded.timezone, payload = excluded.payload, permission = excluded.permission, enabled = excluded.enabled,
      next_run_at = excluded.next_run_at, updated_at = now(),
      created_by = case when excluded.by_user then excluded.created_by else plugin_schedules.created_by end,
      by_user = excluded.by_user or plugin_schedules.by_user`
  return getSchedule(row, { server: f.id, key: k })
}

export async function getSchedule(row: PluginRow, p: Record<string, unknown>) {
  const f = await scopedServer(row.manifest, p.server)
  const [r] = await sql`${select} where s.plugin_id = ${row.id} and s.server_id = ${f.pk} and s.key = ${key(p.key)}`
  return r ? out(r as Row) : null
}

export async function listSchedules(row: PluginRow, p: Record<string, unknown>) {
  if (p.server === undefined) return ((await sql`${select} where s.plugin_id = ${row.id} order by v.short_id, s.key limit 2000`) as Row[]).map(out)
  const f = await scopedServer(row.manifest, p.server)
  return ((await sql`${select} where s.plugin_id = ${row.id} and s.server_id = ${f.pk} order by s.key`) as Row[]).map(out)
}

export async function deleteSchedule(row: PluginRow, auth: Auth | null, p: Record<string, unknown>) {
  if (isDemo()) throw readOnly()
  const f = await scopedServer(row.manifest, p.server)
  if (isUser(auth)) await accessFor(auth, f.id)
  await sql`delete from plugin_schedules where plugin_id = ${row.id} and server_id = ${f.pk} and key = ${key(p.key)}`
}

type Due = { id: string; plugin_id: string; server_id: string; short_id: string; key: string; cron: string; timezone: string; payload: unknown; permission: string | null; created_by: string | null; by_user: boolean; manifest: PluginRow['manifest'] }

async function creatorProblem(s: Due): Promise<{ reason: string; by: { id: string; username: string } | null }> {
  if (!s.by_user) return { reason: '', by: null }
  if (!s.created_by) return { reason: 'The person who made this schedule no longer has an account.', by: null }
  const [u] = await sql`select id::text, uuid::text, username, email, name, admin, suspended_at is not null as suspended, admin_role_id::text as admin_role_id from users where id = ${s.created_by}`
  if (!u) return { reason: 'The person who made this schedule no longer has an account.', by: null }
  const by = { id: u.id as string, username: u.username as string }
  if (u.suspended) return { reason: `${u.username} is suspended.`, by }
  const auth: Auth = { user: { id: u.id, uuid: u.uuid, username: u.username, email: u.email, name: u.name, admin: u.admin, suspended: false, adminRoleId: u.admin_role_id ?? null }, via: 'session' }
  try {
    await accessFor(auth, s.short_id, s.permission ? (s.permission as Permission) : undefined)
  } catch {
    return { reason: s.permission ? `${u.username} no longer has ${s.permission} on this server.` : `${u.username} no longer has access to this server.`, by }
  }
  return { reason: '', by }
}

export async function runDueSchedules() {
  const due = (await sql`select s.id::text, s.plugin_id, s.server_id::text, v.short_id, s.key, s.cron, s.timezone, s.payload, s.permission, s.created_by::text, s.by_user, p.manifest
    from plugin_schedules s join plugins p on p.id = s.plugin_id join servers v on v.id = s.server_id
    where p.enabled and 'jobs' = any(p.granted) and s.enabled and s.next_run_at <= now() order by s.next_run_at limit 100`) as Due[]
  let ran = 0
  for (const s of due) {
    const next = nextRun(s.cron, s.timezone) ?? new Date(Date.now() + 366 * 86_400_000)
    await sql`update plugin_schedules set next_run_at = ${next} where id = ${s.id}`
    const facts = await serverFacts(s.short_id)
    const { reason, by } = facts && inScope(s.manifest, facts) ? await creatorProblem(s) : { reason: 'The server is no longer one this plugin works on.', by: null }
    if (reason) {
      await sql`update plugin_schedules set last_run_at = now(), last_status = 'skipped', last_error = ${reason} where id = ${s.id}`
      await sql`insert into activity (server_id, actor_id, actor_kind, event, subject, properties) values (${s.server_id}, null, 'plugin', 'plugin.schedule.skipped', ${s.key}, ${{ plugin: s.plugin_id, reason, ...(by ? { by: by.username } : {}) }})`
      continue
    }
    const run: ScheduleRun = { server: s.short_id, key: s.key, payload: s.payload, createdBy: by, at: new Date().toISOString() }
    try {
      await runSchedule(s.plugin_id, run)
      await sql`update plugin_schedules set last_run_at = now(), last_status = 'ok', last_error = null where id = ${s.id}`
      ran++
    } catch (e) {
      await sql`update plugin_schedules set last_run_at = now(), last_status = 'failed', last_error = ${e instanceof Error ? e.message.slice(0, 1000) : String(e)} where id = ${s.id}`
    }
  }
  return ran
}
