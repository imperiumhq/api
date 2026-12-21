import type { Row, Tables, Want } from './dump'

const ROWS = 2_000_000
export const ACTIVITY_MAX = 200_000
export const ACTIVITY_DAYS = 90

export const wanted: Record<string, Want> = {
  locations: { max: 10_000 },
  nodes: { max: 10_000 },
  allocations: { max: ROWS },
  nests: { max: 10_000 },
  eggs: { max: 50_000 },
  egg_variables: { max: ROWS },
  users: { max: ROWS },
  user_ssh_keys: { max: ROWS },
  roles: { max: 10_000 },
  model_has_roles: { max: ROWS },
  servers: { max: 500_000 },
  server_variables: { max: ROWS * 2 },
  server_transfers: { max: ROWS },
  subusers: { max: ROWS },
  schedules: { max: ROWS },
  tasks: { max: ROWS },
  databases: { max: ROWS },
  database_hosts: { max: 10_000 },
  database_host_node: { max: 100_000 },
  mounts: { max: 10_000 },
  egg_mount: { max: 100_000 },
  mount_node: { max: 100_000 },
  mount_server: { max: ROWS },
  mountables: { max: ROWS },
  backups: { max: ROWS },
  api_keys: { max: ROWS },
  activity_logs: { max: ACTIVITY_MAX, tail: true },
  activity_log_subjects: { max: ACTIVITY_MAX * 2, tail: true },
}

export const needed = ['users', 'nodes', 'allocations', 'eggs', 'egg_variables', 'servers']

export const secret = new Set(['remember_token', 'mfa_app_recovery_codes', 'admin_sso_subject', 'appearance', 'customization', 'oauth'])

export type Flavour = 'pterodactyl' | 'pelican'

export const flavourOf = (t: Tables): Flavour => (t.nests || Object.hasOwn(t.eggs?.[0] ?? {}, 'nest_id') ? 'pterodactyl' : 'pelican')

export const num = (v: string | null | undefined, fallback = 0) => {
  const n = Number(v)
  return v === null || v === undefined || v === '' || !Number.isFinite(n) ? fallback : Math.trunc(n)
}

export const yes = (v: string | null | undefined) => v === '1' || v === 'true' || v === '\x01'

export function json(v: string | null | undefined): unknown {
  if (!v) return null
  try {
    const x = JSON.parse(v)
    return typeof x === 'string' ? (JSON.parse(x) as unknown) : x
  } catch {
    return null
  }
}

export function when(v: string | null | undefined): Date | null {
  if (!v || v.startsWith('0000')) return null
  const d = new Date(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d/.test(v) ? `${v.replace(' ', 'T')}Z` : v)
  return Number.isNaN(d.getTime()) ? null : d
}

export const byId = (rows: Row[] | undefined, key = 'id') => new Map((rows ?? []).filter((r) => r[key]).map((r) => [r[key]!, r]))

export function group(rows: Row[] | undefined, key: string) {
  const out = new Map<string, Row[]>()
  for (const r of rows ?? []) {
    const k = r[key]
    if (!k) continue
    const list = out.get(k)
    if (list) list.push(r)
    else out.set(k, [r])
  }
  return out
}

export function slim(t: Tables): Tables {
  for (const rows of Object.values(t)) for (const r of rows) for (const k of secret) if (k in r) delete r[k]
  return t
}
