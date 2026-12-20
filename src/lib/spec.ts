import { daemonFor } from '../daemon/client'
import { sql, type Sql } from './db'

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
  limits: { memory_mb: number; cpu_percent: number; disk_mb: number }
  ports: { ip: string; port: number; protocol: 'both' }[]
  stop: { method: { type: string; value: string }; timeout_secs: number }
  install: { image: string; entrypoint: string; script: string } | null
  egg: { name: string; done: string[]; strip_ansi: boolean; config_files: unknown; file_denylist: string[]; features: string[] }
  crash: { restart: boolean; clean_exit_is_crash: boolean }
  mounts: { source: string; target: string; read_only: boolean }[]
}

export type SyncedSpec = ServerSpec & { config: { files: unknown; startup: unknown; logs: unknown }; suspended: boolean; installed: boolean }

export async function specs(nodeId: string, opts: { uuid?: string; serverId?: string } = {}, db: Sql = sql): Promise<SyncedSpec[]> {
  const servers = await db`
    select s.id::text, s.uuid::text, s.name, s.image, s.startup, s.status, s.memory_mib, s.disk_mib, s.cpu_pct, s.crash_restart,
      s.allocation_id::text, s.template_id::text, s.installed_at, t.name as template_name, t.stop, t.config_files, t.config_startup, t.config_logs,
      t.install_image, t.install_entry, t.install_script, t.features, t.file_denylist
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
    select mt.template_id::text, m.source, m.target, m.read_only from mounts m
    join mount_templates mt on mt.mount_id = m.id join mount_nodes mn on mn.mount_id = m.id and mn.node_id = ${nodeId}
    order by m.id`
  return servers.map((s: any): SyncedSpec => {
    const env: Record<string, string> = {}
    for (const v of vars) if (v.server_id === s.id) env[v.env] = v.value
    for (const e of extra) if (e.server_id === s.id) env[e.variable] = String(e.port)
    const mine = allocs.filter((a: { server_id: string }) => a.server_id === s.id)
    const primary = mine.find((a: { id: string }) => a.id === s.allocation_id) ?? mine[0]
    const ordered = primary ? [primary, ...mine.filter((a: unknown) => a !== primary)] : mine
    const full = { ...env }
    if (Number(s.memory_mib) > 0) full.SERVER_MEMORY = String(s.memory_mib)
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
      limits: { memory_mb: Number(s.memory_mib), cpu_percent: Number(s.cpu_pct), disk_mb: Number(s.disk_mib) },
      ports: ordered.map((a: { ip: string; port: number }) => ({ ip: a.ip, port: Number(a.port), protocol: 'both' as const })),
      stop: { method: stopMethod(s.stop), timeout_secs: 30 },
      install: s.install_script ? { image: s.install_image || 'ghcr.io/pterodactyl/installers:alpine', entrypoint: s.install_entry || (s.install_image ? 'sh' : 'ash'), script: s.install_script } : null,
      egg: { name: s.template_name, done: done(s.config_startup?.done), strip_ansi: !!s.config_startup?.strip_ansi, config_files: s.config_files ?? {}, file_denylist: s.file_denylist ?? [], features: s.features ?? [] },
      crash: { restart: !!s.crash_restart && !suspended, clean_exit_is_crash: true },
      mounts: mounts.filter((m: { template_id: string }) => m.template_id === s.template_id).map((m: { source: string; target: string; read_only: boolean }) => ({ source: m.source, target: m.target, read_only: m.read_only })),
      config: { files: s.config_files ?? {}, startup: s.config_startup ?? {}, logs: s.config_logs ?? {} },
      suspended,
      installed: !!s.installed_at,
    }
  })
}

async function located(serverId: string, db: Sql) {
  const [s] = await db`select node_id::text from servers where id = ${serverId}`
  if (!s) return undefined
  const [full] = await specs(s.node_id, { serverId }, db)
  if (!full) return undefined
  const { config: _c, suspended: _s, installed: _i, ...spec } = full
  return { node: s.node_id as string, spec: spec as ServerSpec }
}

export async function specFor(serverId: string, db: Sql = sql) {
  return (await located(serverId, db))?.spec
}

export async function pushSpec(serverId: string, db: Sql = sql) {
  const found = await located(serverId, db)
  if (!found) return undefined
  await (await daemonFor(found.node)).call('PUT', `/api/servers/${found.spec.uuid}`, found.spec)
  return found.spec
}

export async function createOnDaemon(serverId: string, db: Sql = sql) {
  const found = await located(serverId, db)
  if (!found) return undefined
  await (await daemonFor(found.node)).call('POST', '/api/servers', found.spec)
  return found.spec
}
