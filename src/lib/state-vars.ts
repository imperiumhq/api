import { check } from './rules'
import { pushSpec } from './spec'
import type { Sql } from './db'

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
}

type Var = { id: string; env: string; name: string; rules: string }

function text(v: unknown, rules: string): string | null {
  if (typeof v === 'boolean') return /in:[^|]*\btrue\b/.test(rules) ? String(v) : v ? '1' : '0'
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  if (typeof v === 'string') return v.trim()
  if (v === null) return ''
  return null
}

export async function syncStateVars(db: Sql, serverId: string, key: string, value: unknown): Promise<string[]> {
  const map = STATE_VARS[key]
  if (!map || !value || typeof value !== 'object' || Array.isArray(value)) return []
  const vars = (await db`select v.id::text, v.env, v.name, v.rules from template_variables v join servers s on s.template_id = v.template_id where s.id = ${serverId}`) as Var[]
  const synced: string[] = []
  for (const [field, envs] of Object.entries(map)) {
    if (!(field in (value as Record<string, unknown>))) continue
    const v = envs.map((e) => vars.find((x) => x.env === e)).find(Boolean)
    if (!v) continue
    const t = text((value as Record<string, unknown>)[field], v.rules)
    if (t === null || check(t, v.rules, v.name)) continue
    await db`insert into server_variables (server_id, variable_id, value) values (${serverId}, ${v.id}, ${t}) on conflict (server_id, variable_id) do update set value = excluded.value`
    synced.push(v.env)
  }
  if (synced.length) await pushSpec(serverId, db)
  return synced
}
