import { daemonFor } from '../daemon/client'
import { sql, type Sql } from './db'
import { ApiError } from './http'
import { queryPlan, type QueryPlan } from './query'

export function render(template: string, env: Record<string, string>) {
  return template.replace(/\{\{\s*([^}]*?)\s*\}\}/g, (whole, key: string) => {
    const k = key.replace(/^env\./, '').replace(/^server\.build\.env\./, '')
    return Object.hasOwn(env, k) ? env[k] : whole
  })
}

export function stopMethod(stop: string | null | undefined) {
  const s = (stop ?? '').trim()
  if (s === '^C' || s === '^c') return { type: 'signal', value: 'SIGINT' }
  if (s === '^^C' || s === '^^c') return { type: 'signal', value: 'SIGKILL' }
  if (s === '' || s === '^X' || s === '^x') return { type: 'signal', value: 'SIGTERM' }
  if (/^\^?SIG[A-Z0-9]+$/.test(s)) return { type: 'signal', value: s.replace(/^\^/, '') }
  return { type: 'command', value: s }
}

const done = (v: unknown) => (typeof v === 'string' ? (v ? [v] : []) : Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])

export type ServerSpec = {
  uuid: string
  name: string
  image: string
  startup: string
  env: Record<string, string>
  limits: { memory_mb: number; cpu_percent: number; disk_mb: number; swap_mb: number; io_weight: number; threads: string | null; oom_killer: boolean; pids: number | null }
  ports: { ip: string; port: number; protocol: 'both' }[]
  stop: { method: { type: string; value: string }; timeout_secs: number }
  install: { image: string; entrypoint: string; script: string } | null
  egg: { name: string; done: string[]; strip_ansi: boolean; config_files: unknown; file_denylist: string[]; features: string[]; user: string | null }
  crash: { restart: boolean; clean_exit_is_crash: boolean }
  mounts: { source: string; target: string; read_only: boolean }[]
  suspended: boolean
  query: QueryPlan | null
}

export type SyncedSpec = ServerSpec & { config: { files: unknown; startup: unknown; logs: unknown }; installed: boolean }

type Mount = { id: string; source: string; target: string; read_only: boolean }

function onePerTarget(list: Mount[]) {
  const seen = new Set<string>()
  return list.filter((m) => !seen.has(m.target) && seen.add(m.target))
}

export async function specs(nodeId: string, opts: { uuid?: string; serverId?: string } = {}, db: Sql = sql): Promise<SyncedSpec[]> {
  const servers = await db`
    select s.id::text, s.uuid::text, s.name, s.game, s.software, s.image, s.startup, s.status, s.memory_mib, s.disk_mib, s.cpu_pct, s.swap_mib, s.io_weight, s.threads, s.oom_killer, s.pids_limit, s.crash_restart,
      s.allocation_id::text, s.template_id::text, s.installed_at, t.name as template_name, t.stop, t.config_files, t.config_startup, t.config_logs,
      t.install_image, t.install_entry, t.install_script, t.features, t.file_denylist, t.run_as
    from servers s join templates t on t.id = s.template_id
    where s.node_id = ${nodeId} and (${opts.uuid ?? null}::text is null or s.uuid::text = ${opts.uuid ?? null}) and (${opts.serverId ?? null}::bigint is null or s.id = ${opts.serverId ?? null}::bigint)
    order by s.id`
  if (!servers.length) return []
  const ids = servers.map((s: { id: string }) => s.id)
  const vars = await db`
    select s.id::text as server_id, v.env, coalesce(sv.value, v.default_value) as value
    from servers s join template_variables v on v.template_id = s.template_id
    left join server_variables sv on sv.server_id = s.id and sv.variable_id = v.id
    where s.id::text = any(${ids}) order by v.sort, v.id`
  const allocs = await db`select a.server_id::text, a.id::text, host(a.ip) as ip, a.port from allocations a where a.server_id::text = any(${ids}) order by a.port, a.id`
  const extra = await db`select e.server_id::text, e.variable, a.port from extra_ports e join allocations a on a.id = e.allocation_id where e.server_id::text = any(${ids})`
  const mounts = await db`
    select s.id::text as server_id, m.id::text, m.source, m.target, m.read_only from servers s
    join mount_nodes mn on mn.node_id = s.node_id join mounts m on m.id = mn.mount_id
    where s.id::text = any(${ids})
      and (exists (select 1 from server_mounts sm where sm.server_id = s.id and sm.mount_id = m.id)
        or (not m.user_mountable and exists (select 1 from mount_templates mt where mt.mount_id = m.id and mt.template_id = s.template_id)))
    order by m.id`
  return servers.map((s: any): SyncedSpec => {
    const env: Record<string, string> = {}
    for (const v of vars) if (v.server_id === s.id) env[v.env] = v.value
    for (const e of extra) if (e.server_id === s.id) env[e.variable] = String(e.port)
    const mine = allocs.filter((a: { server_id: string }) => a.server_id === s.id)
    const primary = mine.find((a: { id: string }) => a.id === s.allocation_id) ?? mine[0]
    const ordered = primary ? [primary, ...mine.filter((a: unknown) => a !== primary)] : mine
    if (Number(s.memory_mib) === 0) env.SERVER_MEMORY = '0'
    const full: Record<string, string> = { ...env, SERVER_MEMORY: String(s.memory_mib) }
    if (primary) {
      full.SERVER_IP ??= primary.ip
      full.SERVER_PORT ??= String(primary.port)
    }
    const suspended = s.status === 'suspended'
    return {
      uuid: s.uuid,
      name: s.name,
      image: s.image,
      startup: render(s.startup, full),
      env,
      limits: {
        memory_mb: Number(s.memory_mib),
        cpu_percent: Number(s.cpu_pct),
        disk_mb: Number(s.disk_mib),
        swap_mb: Number(s.swap_mib),
        io_weight: Number(s.io_weight),
        threads: s.threads || null,
        oom_killer: !!s.oom_killer,
        pids: s.pids_limit === null || s.pids_limit === undefined ? null : Number(s.pids_limit),
      },
      ports: ordered.map((a: { ip: string; port: number }) => ({ ip: a.ip, port: Number(a.port), protocol: 'both' as const })),
      stop: { method: stopMethod(s.stop), timeout_secs: 30 },
      install: s.install_script ? { image: s.install_image || 'ghcr.io/pterodactyl/installers:alpine', entrypoint: s.install_entry || (s.install_image ? 'sh' : 'ash'), script: s.install_script } : null,
      egg: { name: s.template_name, done: done(s.config_startup?.done), strip_ansi: !!s.config_startup?.strip_ansi, config_files: s.config_files ?? {}, file_denylist: s.file_denylist ?? [], features: s.features ?? [], user: s.run_as ?? null },
      crash: { restart: !!s.crash_restart && !suspended, clean_exit_is_crash: true },
      mounts: onePerTarget(mounts.filter((m: { server_id: string }) => m.server_id === s.id)).map((m) => ({ source: m.source, target: m.target, read_only: m.read_only })),
      suspended,
      query: queryPlan({ game: s.game, software: s.software }, env, ordered.map((a: { port: number }) => Number(a.port))),
      config: { files: s.config_files ?? {}, startup: s.config_startup ?? {}, logs: s.config_logs ?? {} },
      installed: !!s.installed_at,
    }
  })
}

async function located(serverId: string, db: Sql) {
  const [s] = await db`select node_id::text from servers where id = ${serverId}`
  if (!s) return undefined
  const [full] = await specs(s.node_id, { serverId }, db)
  if (!full) return undefined
  const { config: _c, installed: _i, ...spec } = full
  return { node: s.node_id as string, spec: spec as ServerSpec }
}

export async function specFor(serverId: string, db: Sql = sql) {
  return (await located(serverId, db))?.spec
}

const markSent = (serverId: string, db: Sql) => db`update servers set spec_dirty_at = null, spec_next_at = null, spec_tries = 0, spec_error = null where id = ${serverId} and spec_dirty_at is not null`

export async function pushSpec(serverId: string, db: Sql = sql): Promise<ServerSpec | undefined> {
  if (db === sql) return sql.begin((tx) => pushSpec(serverId, tx as unknown as Sql))
  const [mine] = await db`select 1 from servers where id = ${serverId} for no key update`
  if (!mine) return undefined
  const found = await located(serverId, db)
  if (!found) return undefined
  await (await daemonFor(found.node)).call('PUT', `/api/servers/${found.spec.uuid}`, found.spec)
  await markSent(serverId, db)
  return found.spec
}

export async function createOnDaemon(serverId: string, db: Sql = sql) {
  const found = await located(serverId, db)
  if (!found) return undefined
  await (await daemonFor(found.node)).call('POST', '/api/servers', found.spec)
  return found.spec
}

export type Sent = { synced: boolean; error: string | null }

const away = (e: unknown) => e instanceof ApiError && e.status === 503

export const queueSpec = (serverId: string, error: string | null = null, db: Sql = sql) =>
  db`update servers set spec_dirty_at = coalesce(spec_dirty_at, now()), spec_next_at = null, spec_tries = 0, spec_error = ${error} where id = ${serverId}`

export async function sendSpec(serverId: string, db: Sql = sql, opts: { anyError?: boolean } = {}): Promise<Sent> {
  try {
    await pushSpec(serverId, db)
    return { synced: true, error: null }
  } catch (e) {
    if (!(e instanceof ApiError) || (!away(e) && !opts.anyError)) throw e
    await queueSpec(serverId, e.message, db)
    return { synced: false, error: e.message }
  }
}

export async function queueSpecs(where: { node?: string; template?: string; mount?: string }, db: Sql = sql) {
  if (!where.node && !where.template && !where.mount) return 0
  const rows = await db`
    update servers s set spec_dirty_at = coalesce(spec_dirty_at, now()), spec_next_at = null, spec_tries = 0
    where (${where.node ?? null}::bigint is null or s.node_id = ${where.node ?? null}::bigint) and (${where.template ?? null}::bigint is null or s.template_id = ${where.template ?? null}::bigint)
      and (${where.mount ?? null}::bigint is null or exists (select 1 from server_mounts sm where sm.mount_id = ${where.mount ?? null}::bigint and sm.server_id = s.id)
        or exists (select 1 from mount_templates mt join mount_nodes mn on mn.mount_id = mt.mount_id where mt.mount_id = ${where.mount ?? null}::bigint and mt.template_id = s.template_id and mn.node_id = s.node_id))
    returning 1`
  return rows.length
}

export const retryMins = (tries: number) => Math.min(60, 2 ** Math.min(tries, 6))

export async function deliverSpecs(nodeId: string, db: Sql = sql): Promise<{ sent: number; left: number }> {
  const waiting = (await db`
    select id::text from servers where node_id = ${nodeId} and spec_dirty_at is not null and (spec_next_at is null or spec_next_at <= now()) and status is distinct from 'transferring'
    order by spec_dirty_at, servers.id limit 200`) as { id: string }[]
  let sent = 0
  for (const w of waiting) {
    const go = await db.begin(async (tx) => {
      const [s] = await tx`select spec_tries from servers where id = ${w.id} and node_id = ${nodeId} and spec_dirty_at is not null and status is distinct from 'transferring' for no key update skip locked`
      if (!s) return true
      try {
        await pushSpec(w.id, tx as unknown as Sql)
        sent++
        return true
      } catch (e) {
        if (!(e instanceof ApiError)) throw e
        if (away(e)) return false
        await tx`update servers set spec_error = ${e.message}, spec_tries = spec_tries + 1, spec_next_at = now() + make_interval(mins => ${retryMins(Number(s.spec_tries))}) where id = ${w.id}`
        return true
      }
    })
    if (!go) break
  }
  return { sent, left: waiting.length - sent }
}
