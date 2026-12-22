import { emit } from '../plugins/events'
import { sql } from './db'
import { diagnose, exceptionOf } from './server-view'

export type CrashInput = { file: string; at: Date; reason: string; exitCode: number | null; oomKilled: boolean; console: string[]; exception: string | null; diagnoses: unknown[] | null; log: string | null; restarting: boolean | null }

const pick = (o: Record<string, any>, ...keys: string[]) => keys.map((k) => o[k]).find((v) => v !== undefined)

function plain(v: unknown): unknown {
  if (typeof v === 'string') return v.replaceAll('\0', '')
  if (Array.isArray(v)) return v.map(plain)
  return v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k.replaceAll('\0', ''), plain(x)])) : v
}

export function crashInput(raw: Record<string, any>): CrashInput {
  const x = plain(raw) as Record<string, any>
  const at = pick(x, 'at', 'timestamp')
  const time = typeof at === 'number' ? new Date(at < 1e12 ? at * 1000 : at) : typeof at === 'string' ? new Date(at) : new Date()
  const exit = pick(x, 'exitCode', 'exit_code')
  return {
    file: typeof x.file === 'string' && x.file ? x.file.slice(0, 500) : typeof at === 'number' ? String(at) : 'crash',
    at: Number.isNaN(time.getTime()) || time.getTime() > Date.now() + 300_000 ? new Date() : time,
    reason: typeof x.reason === 'string' ? x.reason.slice(0, 500) : '',
    exitCode: typeof exit === 'number' && Number.isFinite(exit) ? Math.round(exit) : null,
    oomKilled: pick(x, 'oomKilled', 'oom_killed') === true,
    console: Array.isArray(x.console) ? x.console.filter((l: unknown): l is string => typeof l === 'string').slice(-200) : [],
    exception: typeof x.exception === 'string' ? x.exception.slice(0, 4000) : null,
    diagnoses: Array.isArray(x.diagnoses) ? x.diagnoses.slice(0, 50) : null,
    log: typeof x.log === 'string' ? x.log.slice(-65536) : null,
    restarting: typeof x.restarting === 'boolean' ? x.restarting : null,
  }
}

const titleOf = (list: unknown[]) => list.map((d) => (d && typeof d === 'object' ? (d as { title?: unknown }).title : null)).find((t): t is string => typeof t === 'string')

export function crashText(r: CrashInput, diagnoses: unknown[], exception: string) {
  const hint = (titleOf(diagnoses) ?? (r.reason || exception.split('\n')[0] || 'Open the crash report to see what happened.')).slice(0, 300)
  if (r.restarting === null) return hint
  return `${hint.replace(/\.+$/, '')}. ${r.restarting ? 'It is starting again.' : 'It stays off until someone starts it.'}`
}

type Crashed = { uuid: string; server: { id: string; owner_id: string; name: string; short_id: string; game: string }; report: CrashInput }

export async function saveCrashes(list: Crashed[]) {
  const ids: string[] = []
  const events: Parameters<typeof emit<'server.crashed'>>[1][] = []
  await sql.begin(async (tx) => {
    for (const { uuid, server: s, report: r } of list) {
      const exception = r.exception ?? exceptionOf(r.console).slice(0, 4000)
      const diagnoses = r.diagnoses ?? (r.console.length || r.oomKilled ? diagnose(s.game, { console: r.console, oom_killed: r.oomKilled, reason: r.reason }) : [])
      const log = r.log ?? r.console.join('\n').slice(-65536)
      const [row] = await tx`insert into crash_reports (server_id, file, exception, diagnoses, log, reason, exit_code, oom_killed, created_at)
        values (${s.id}, ${r.file}, ${exception}, ${diagnoses}, ${log}, ${r.reason}, ${r.exitCode}, ${r.oomKilled}, ${r.at})
        on conflict (server_id, file) do update set exception = excluded.exception, diagnoses = excluded.diagnoses, log = excluded.log, reason = excluded.reason, exit_code = excluded.exit_code, oom_killed = excluded.oom_killed
        returning id::text, (xmax = 0) as fresh`
      ids.push(row.id)
      if (!row.fresh) continue
      events.push({ server: s.short_id, uuid, name: s.name, report: row.id, file: r.file, reason: r.reason || null, exitCode: r.exitCode, oomKilled: r.oomKilled })
      await tx`insert into activity (server_id, actor_kind, event, subject, properties) values (${s.id}, 'daemon', 'server.crashed', ${r.file}, ${{ report: row.id }})`
      await tx`insert into notifications (user_id, server_id, kind, title, body) values (${s.owner_id}, ${s.id}, 'crash', ${`${s.name} crashed`}, ${crashText(r, diagnoses, exception)})`
    }
  })
  for (const e of events) emit('server.crashed', e)
  return ids
}
