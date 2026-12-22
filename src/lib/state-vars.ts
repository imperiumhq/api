import { check } from './rules'
import { open } from './crypto'
import type { Sql } from './db'
import { sendSpec } from './spec'

export const STATE_VARS: Record<string, Record<string, string[]>> = {
  steam: {
    branch: ['STEAM_BRANCH', 'SRCDS_BETAID', 'BETA_BRANCH', 'BRANCH'],
    autoUpdate: ['AUTO_UPDATE', 'AUTOUPDATE', 'UPDATE'],
    validate: ['VALIDATE', 'STEAM_VALIDATE'],
  },
  geyser: {
    enabled: ['GEYSER', 'GEYSER_ENABLED', 'ENABLE_GEYSER'],
    port: ['GEYSER_PORT', 'BEDROCK_PORT'],
  },
  workshop: {
    collection: ['HOST_WORKSHOP_COLLECTION', 'WORKSHOP_COLLECTION', 'WORKSHOP_COLLECTION_ID'],
  },
  cfx: {
    txadmin: ['TXADMIN_ENABLE', 'TXADMIN_ENABLED', 'ENABLE_TXADMIN', 'TXADMIN'],
    database: ['MYSQL_CONNECTION_STRING', 'MYSQL_CONNECTION', 'DATABASE_URL', 'DB_CONNECTION_STRING'],
  },
}

const NESTED = ['steam', 'fivem', 'cfx', 'geyser', 'workshop', 'rust']

export function fieldsOf(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const out = { ...(value as Record<string, unknown>) }
  for (const k of NESTED) {
    const inner = out[k]
    if (!inner || typeof inner !== 'object' || Array.isArray(inner)) continue
    delete out[k]
    Object.assign(out, inner)
  }
  return out
}

type Var = { id: string; env: string; name: string; rules: string }

function text(v: unknown, rules: string): string | null {
  if (typeof v === 'boolean') return /in:[^|]*\btrue\b/.test(rules) ? String(v) : v ? '1' : '0'
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  if (typeof v === 'string') return v.trim()
  if (v === null) return ''
  return null
}

async function databaseUrl(db: Sql, serverId: string, name: unknown) {
  if (name === null || name === '') return ''
  if (typeof name !== 'string') return null
  const [d] = await db`
    select d.name, d.username, d.password_enc, coalesce(h.public_host, h.host) as host, coalesce(h.public_port, h.port) as port
    from server_databases d join database_hosts h on h.id = d.host_id where d.server_id = ${serverId} and d.name = ${name} and d.state = 'ready'`
  if (!d) return null
  const host = String(d.host).includes(':') ? `[${d.host}]` : d.host
  return `mysql://${encodeURIComponent(d.username)}:${encodeURIComponent(await open(new Uint8Array(d.password_enc)))}@${host}:${d.port}/${d.name}?charset=utf8mb4`
}

export type StateSync = { variables: string[]; applied: Record<string, string | null>; synced: boolean }

export async function syncStateVars(db: Sql, serverId: string, key: string, value: unknown, opts: { passwords?: boolean } = {}): Promise<StateSync> {
  const out: StateSync = { variables: [], applied: {}, synced: true }
  const map = STATE_VARS[key]
  if (!map) return out
  const given = fieldsOf(value)
  const vars = (await db`select v.id::text, v.env, v.name, v.rules from template_variables v join servers s on s.template_id = v.template_id where s.id = ${serverId}`) as Var[]
  for (const [field, envs] of Object.entries(map)) {
    if (!Object.hasOwn(given, field)) continue
    out.applied[field] = null
    if (key === 'cfx' && field === 'database' && !opts.passwords) continue
    const v = envs.map((e) => vars.find((x) => x.env === e)).find(Boolean)
    if (!v) continue
    const t = key === 'cfx' && field === 'database' ? await databaseUrl(db, serverId, given[field]) : text(given[field], v.rules)
    if (t === null || check(t, v.rules, v.name)) continue
    await db`insert into server_variables (server_id, variable_id, value) values (${serverId}, ${v.id}, ${t}) on conflict (server_id, variable_id) do update set value = excluded.value`
    out.variables.push(v.env)
    out.applied[field] = v.env
  }
  if (out.variables.length) out.synced = (await sendSpec(serverId, db)).synced
  return out
}

export async function currentState(db: Sql, serverId: string, key: string): Promise<Record<string, string> | null> {
  const map = STATE_VARS[key]
  if (!map) return null
  const rows = (await db`
    select v.env, coalesce(sv.value, v.default_value) as value from servers s join template_variables v on v.template_id = s.template_id left join server_variables sv on sv.variable_id = v.id and sv.server_id = s.id
    where s.id = ${serverId}`) as { env: string; value: string }[]
  const out: Record<string, string> = {}
  for (const [field, envs] of Object.entries(map)) {
    if (key === 'cfx' && field === 'database') continue
    const hit = envs.map((e) => rows.find((r) => r.env === e)).find(Boolean)
    if (hit) out[field] = hit.value
  }
  return Object.keys(out).length ? out : null
}

export function changedOnly(key: string, value: unknown, was: unknown, fields: string[] | null): Record<string, unknown> {
  const now = fieldsOf(value)
  if (fields) return Object.fromEntries(Object.entries(now).filter(([k]) => fields.includes(k)))
  const before = fieldsOf(was)
  if (key === 'steam' && Object.hasOwn(before, 'branch') && before.branch === now.branch) delete now.branch
  return now
}

export async function relinkDatabase(serverId: string, name: string, db: Sql) {
  const [r] = await db`select value from server_game_state where server_id = ${serverId} and key = 'cfx'`
  if (fieldsOf(r?.value).database === name) await syncStateVars(db, serverId, 'cfx', { database: name }, { passwords: true })
}
