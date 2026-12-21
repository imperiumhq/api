import type { ServerTask, TaskKind } from '../../contract/types'
import { sql, type Sql } from './db'
import { ApiError, conflict, notFound } from './http'

type Who = { server: { id: string }; user: { id: string | null; plugin?: string } }
type Waits = 'installing' | 'restoring' | 'transferring'
type Want = { kind: TaskKind; subject?: string; steps?: string[]; status?: Waits }

export const lease = { secs: 60, beat: 15_000 }

const doing: Record<TaskKind, string> = {
  game: 'The server is switching games.',
  version: 'The server is changing version.',
  modpack: 'A modpack is being installed.',
  reinstall: 'The server is being reinstalled.',
  restore: 'A restore is already running on this server.',
  transfer: 'The server is moving to another node.',
}

const statusText: Record<string, string> = {
  installing: 'The server is still installing.',
  restoring: doing.restore,
  transferring: 'This server is already moving.',
  suspended: 'This server is suspended.',
}

const FREE = ['install_failed', 'reinstall_failed']

const heldText = (kind: TaskKind) => `${doing[kind]} Wait for it to finish.`
const busyText = (status: string) => (status === 'suspended' ? statusText.suspended! : `${statusText[status] ?? 'The server is busy.'} Wait for it to finish.`)

const RESTARTED = 'The panel stopped before anything was changed. Start it again.'
const CUT_OFF = 'The panel stopped halfway. Files it removed are in the trash if the node had room for them, and in the backup if you made one. Start it again to finish.'
const SILENT = 'The node did not say how it ended within a day.'

type Stale = { id: string; server_id: string; kind: TaskKind; waits: Waits | null; touched: boolean; status: string | null }

const needsInstall = (kind: TaskKind) => kind === 'game' || kind === 'version'

export async function expireWork(db: Sql = sql, serverId: string | null = null) {
  return db.begin(async (tx) => {
    const rows = (await tx`
      select w.id::text, w.server_id::text, w.kind, w.waits, w.touched, s.status from server_work w join servers s on s.id = w.server_id
      where w.finished_at is null and (${serverId}::bigint is null or w.server_id = ${serverId}::bigint)
        and ((w.lease_until < now() and w.waits is distinct from 'transferring') or (w.waits is not null and s.status is distinct from w.waits and s.status is distinct from 'suspended'))
      order by w.server_id for update of w, s skip locked`) as Stale[]
    for (const r of rows) await settleStale(tx as unknown as Sql, r)
    return rows.length
  })
}

async function settleStale(tx: Sql, r: Stale) {
  if (r.waits && r.status !== r.waits && r.status !== 'suspended') {
    const ok = !FREE.includes(r.status ?? '')
    await tx`update server_work set state = ${ok ? 'done' : 'failed'}, error = ${ok ? null : 'The install did not finish. Check the console for details.'}, step = null, changed_at = now(), finished_at = now() where id = ${r.id}::uuid`
    return
  }
  await tx`update server_work set state = 'failed', error = ${r.waits ? SILENT : r.touched ? CUT_OFF : RESTARTED}, changed_at = now(), finished_at = now() where id = ${r.id}::uuid`
  if (r.waits === 'restoring') await tx`update servers set status = null where id = ${r.server_id} and status = 'restoring'`
  else if (r.waits === 'installing' || (!r.waits && r.touched && needsInstall(r.kind))) await tx`update servers set status = 'reinstall_failed' where id = ${r.server_id} and (status is null or status = 'installing')`
}

export async function claim(a: Who, want: Want): Promise<Work> {
  await expireWork(sql, a.server.id)
  const { id, was } = await sql.begin(async (tx) => {
    const [s] = await tx`select status from servers where id = ${a.server.id} for update`
    if (!s) throw notFound('Server')
    const [held] = await tx`select kind from server_work where server_id = ${a.server.id} and finished_at is null`
    if (held) throw conflict(heldText(held.kind))
    if (s.status && !FREE.includes(s.status)) throw conflict(busyText(s.status))
    const [saving] = await tx`select 1 from backups where server_id = ${a.server.id} and ok is null and completed_at is null and (task is not null or created_at > now() - interval '2 hours')`
    if (saving) throw conflict('A backup of this server is being made. Wait for it to finish.')
    const [importing] = await tx`select 1 from imports where server_id = ${a.server.id} and status in ('queued', 'running') and coalesce(beat_at, started_at) > now() - interval '3 minutes'`
    if (importing) throw conflict('An import is running on this server. Wait for it, or cancel it first.')
    const [deploying] = await tx`select 1 from git_deploys g join git_repos r on r.id = g.repo_id where r.server_id = ${a.server.id} and g.status in ('queued', 'running') and coalesce(g.beat_at, g.started_at) > now() - interval '3 minutes'`
    if (deploying) throw conflict('A deploy from GitHub is running on this server. Wait for it to finish.')
    const [w] = await tx`
      insert into server_work (server_id, kind, subject, actor_id, steps, step, waits, lease_until)
      values (${a.server.id}, ${want.kind}, ${(want.subject ?? '').slice(0, 200)}, ${a.user.plugin ? null : a.user.id}, ${sql.array(want.steps ?? [], 'TEXT')}, ${want.steps?.[0] ?? null}, ${want.status ?? null}, now() + make_interval(secs => ${want.status ? 86_400 : lease.secs}))
      returning id::text`
    if (want.status) await tx`update servers set status = ${want.status}, updated_at = now() where id = ${a.server.id}`
    return { id: w.id as string, was: s.status as string | null }
  })
  return new Work(id, a.server.id, want.kind, want.status ?? null, was)
}

const running = new Set<Promise<unknown>>()

export async function settledWork() {
  while (running.size) await Promise.allSettled([...running])
}

export class Work {
  private timer: ReturnType<typeof setInterval> | undefined

  constructor(
    readonly id: string,
    readonly server: string,
    readonly kind: TaskKind,
    private waits: Waits | null,
    private was: string | null,
  ) {
    if (!waits) this.timer = setInterval(() => void this.beat().catch(() => {}), lease.beat)
  }

  private beat() {
    return sql`update server_work set lease_until = now() + make_interval(secs => ${lease.secs}) where id = ${this.id}::uuid and finished_at is null and waits is null`
  }

  private rest() {
    clearInterval(this.timer)
    this.timer = undefined
  }

  async step(name: string, touches = false) {
    const [mine] = await sql`
      update server_work w set step = ${name}, touched = w.touched or ${touches}, changed_at = now(), lease_until = now() + make_interval(secs => ${lease.secs})
      from servers s where s.id = w.server_id and w.id = ${this.id}::uuid and w.finished_at is null and w.waits is null and (s.status is null or s.status in ('install_failed', 'reinstall_failed')) returning 1 as ok`
    if (mine) return
    const [s] = await sql`select status from servers where id = ${this.server}`
    throw conflict(s?.status === 'suspended' ? 'The server was suspended, so this was stopped.' : 'Something else took over this server, so this was stopped.')
  }

  async hand(status: Waits, step: string, result: Record<string, unknown> | null, tx: Sql) {
    const [s] = await tx`update servers set status = ${status}, updated_at = now() where id = ${this.server} and (status is null or status in ('install_failed', 'reinstall_failed')) returning id`
    const [w] = await tx`
      update server_work set waits = ${status}, step = ${step}, touched = true, result = ${result === null ? null : JSON.stringify(result)}::text::jsonb, changed_at = now(), lease_until = now() + interval '1 day'
      where id = ${this.id}::uuid and finished_at is null and waits is null returning id`
    if (!s || !w) throw conflict('Something else took over this server, so this was stopped.')
    this.waits = status
  }

  async done(result: Record<string, unknown> | null = null) {
    this.rest()
    await sql`update server_work set state = 'done', step = null, result = coalesce(${result === null ? null : JSON.stringify(result)}::text::jsonb, result), changed_at = now(), finished_at = now() where id = ${this.id}::uuid and finished_at is null`
  }

  async fail(error: string) {
    this.rest()
    return sql.begin(async (tx) => {
      const [w] = await tx`update server_work set state = 'failed', error = ${error.slice(0, 2000)}, changed_at = now(), finished_at = now() where id = ${this.id}::uuid and finished_at is null returning touched, waits, subject, actor_id::text`
      if (!w) return
      if (w.waits === 'installing' || (!w.waits && w.touched && needsInstall(this.kind))) await tx`update servers set status = 'reinstall_failed', updated_at = now() where id = ${this.server} and (status is null or status = 'installing')`
      else if (w.waits) await tx`update servers set status = null, updated_at = now() where id = ${this.server} and status = ${w.waits}`
      await tx`insert into notifications (user_id, server_id, kind, title, body) select coalesce(${w.actor_id}::bigint, owner_id), id, 'update', ${failed[this.kind]}::text || ' on ' || name, ${error.slice(0, 1000)}::text from servers where id = ${this.server}`
    })
  }

  async drop() {
    this.rest()
    await sql.begin(async (tx) => {
      const [w] = await tx`delete from server_work where id = ${this.id}::uuid and finished_at is null returning 1 as ok`
      if (w && this.waits) await tx`update servers set status = ${this.was}, updated_at = now() where id = ${this.server} and status = ${this.waits}`
    })
  }

  run(job: () => Promise<void>) {
    const p = job()
      .catch(async (e) => {
        if (!(e instanceof ApiError)) console.error(`${this.kind} failed: ${e instanceof Error ? e.message : e}`)
        await this.fail(e instanceof ApiError ? e.message : 'The panel could not finish this. Try again.')
      })
      .catch((e) => console.error(`${this.kind} could not be closed: ${e instanceof Error ? e.message : e}`))
      .finally(() => this.rest())
    running.add(p)
    void p.finally(() => running.delete(p))
  }
}

const failed: Record<TaskKind, string> = {
  game: 'The game switch failed',
  version: 'The version change failed',
  modpack: 'The modpack install failed',
  reinstall: 'The reinstall failed',
  restore: 'The restore failed',
  transfer: 'The move failed',
}

export async function settleWork(db: Sql, serverId: string, waits: Waits, ok: boolean, error: string | null) {
  await db`update server_work set state = ${ok ? 'done' : 'failed'}, error = ${ok ? null : (error ?? 'It did not finish.')}, step = null, changed_at = now(), finished_at = now()
    where server_id = ${serverId} and waits = ${waits} and finished_at is null`
}

export async function ensureFree(serverId: string, opts: { writes?: boolean; except?: string | null } = {}, db: Sql = sql) {
  const [r] = await db`
    select s.status, w.kind, w.waits from servers s left join server_work w on w.server_id = s.id and w.finished_at is null and (w.waits = s.status or (w.waits is null and w.lease_until > now())) and w.id is distinct from ${opts.except ?? null}::uuid
    where s.id = ${serverId}`
  if (r?.kind && !(opts.writes && r.waits === 'installing')) throw conflict(heldText(r.kind))
  if (r?.status === 'restoring' || r?.status === 'transferring') throw conflict(busyText(r.status))
}

type Row = { id: string; kind: TaskKind; subject: string; state: ServerTask['state']; steps: string[]; step: string | null; result: Record<string, unknown> | null; error: string | null; started_at: Date; finished_at: Date | null }

const columns = sql`id::text, kind, subject, state, steps, step, result, error, started_at, finished_at`

const view = (r: Row): ServerTask => ({
  id: r.id,
  kind: r.kind,
  subject: r.subject,
  state: r.state,
  steps: [...r.steps],
  step: r.step,
  result: r.result,
  error: r.error,
  startedAt: new Date(r.started_at).toISOString(),
  finishedAt: r.finished_at ? new Date(r.finished_at).toISOString() : null,
})

export async function currentWork(serverId: string): Promise<ServerTask | null> {
  const [r] = await sql`select ${columns} from server_work where server_id = ${serverId} and finished_at is null
    and (waits = (select status from servers where id = ${serverId}) or (waits is null and lease_until > now()))`
  return r ? view(r as Row) : null
}

export async function recentWork(serverId: string, limit = 10): Promise<ServerTask[]> {
  await expireWork(sql, serverId)
  return ((await sql`select ${columns} from server_work where server_id = ${serverId} order by (finished_at is null) desc, started_at desc limit ${limit}`) as Row[]).map(view)
}

export async function readWork(serverId: string, id: string): Promise<ServerTask | null> {
  await expireWork(sql, serverId)
  const [r] = await sql`select ${columns} from server_work where id = ${id}::uuid and server_id = ${serverId}`
  return r ? view(r as Row) : null
}

export const pruneWork = async (db: Sql = sql) => (await db`delete from server_work where finished_at < now() - interval '30 days' returning 1`).length
