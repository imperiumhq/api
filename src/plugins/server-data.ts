import { open, seal } from '../lib/crypto'
import { sql } from '../lib/db'
import { ApiError, bad } from '../lib/http'
import { serverSettingDefs, type PluginRow } from './registry'
import { checkSetting } from './sdk/manifest'

const KV_MAX = 64 * 1024

function kvKey(v: unknown) {
  if (typeof v !== 'string' || !v || v.length > 200) throw new ApiError(422, 'invalid', 'kv keys are text from 1 to 200 characters.')
  return v
}

export async function serverKvGet(plugin: string, server: string, key: unknown) {
  const [r] = await sql`select value from plugin_server_kv where plugin_id = ${plugin} and server_id = ${server} and key = ${kvKey(key)}`
  return r ? r.value : null
}

export async function serverKvSet(plugin: string, server: string, key: unknown, value: unknown) {
  const k = kvKey(key)
  if (value === undefined) throw new ApiError(422, 'invalid', 'kv values cannot be undefined.')
  if (JSON.stringify(value).length > KV_MAX) throw new ApiError(422, 'invalid', 'kv values must be under 64 KB.')
  const [{ n, has }] = await sql`select count(*)::int as n, bool_or(key = ${k}) as has from plugin_server_kv where plugin_id = ${plugin} and server_id = ${server}`
  if (n >= 1000 && !has) throw new ApiError(422, 'invalid', 'This plugin has stored 1,000 keys for this server already.')
  await sql`insert into plugin_server_kv (plugin_id, server_id, key, value) values (${plugin}, ${server}, ${k}, ${JSON.stringify(value)}::text::jsonb)
    on conflict (plugin_id, server_id, key) do update set value = excluded.value, updated_at = now()`
}

export async function serverKvDelete(plugin: string, server: string, key: unknown) {
  await sql`delete from plugin_server_kv where plugin_id = ${plugin} and server_id = ${server} and key = ${kvKey(key)}`
}

export async function serverKvList(plugin: string, server: string, prefix: unknown) {
  const p = typeof prefix === 'string' ? prefix.slice(0, 200) : ''
  const like = `${p.replace(/[\\%_]/g, (m) => `\\${m}`)}%`
  return (await sql`select key, value from plugin_server_kv where plugin_id = ${plugin} and server_id = ${server} and key like ${like} order by key limit 1000`).map((r: { key: string; value: unknown }) => ({ key: r.key, value: r.value }))
}

type Stored = { key: string; value: unknown; secret_enc: string | null }

async function stored(plugin: string, server: string) {
  return new Map(((await sql`select key, value, secret_enc from plugin_server_settings where plugin_id = ${plugin} and server_id = ${server}`) as Stored[]).map((r) => [r.key, r]))
}

export async function serverSettings(row: PluginRow, server: string, mode: 'plugin' | 'client') {
  const have = await stored(row.id, server)
  const out: Record<string, unknown> = {}
  for (const d of serverSettingDefs(row.manifest)) {
    const r = have.get(d.key)
    if (d.type === 'secret') {
      if (mode === 'client') out[d.key] = { set: !!r?.secret_enc }
      else out[d.key] = r?.secret_enc ? await open(new Uint8Array(Buffer.from(r.secret_enc, 'base64'))) : null
      continue
    }
    out[d.key] = r && r.value !== null ? r.value : 'default' in d ? (d.default ?? null) : null
  }
  return out
}

export async function applyServerSettings(row: PluginRow, server: string, input: unknown, userId: string | null) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw bad('values must be an object.', 'values')
  const defs = new Map(serverSettingDefs(row.manifest).map((d) => [d.key, d]))
  const writes: { key: string; value: unknown; secret: string | null; drop: boolean }[] = []
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    const d = defs.get(k)
    if (!d) throw bad(`${k} is not a server setting of this plugin.`, k)
    if (d.type === 'secret' && v && typeof v === 'object' && !Array.isArray(v) && (v as { set?: unknown }).set === true) continue
    if (v === null || (d.type === 'secret' && v === '')) {
      writes.push({ key: k, value: null, secret: null, drop: true })
      continue
    }
    const r = checkSetting(d, v)
    if (!r.ok) throw bad(r.message, k)
    if (d.type === 'secret') writes.push({ key: k, value: null, secret: Buffer.from(await seal(String(r.value))).toString('base64'), drop: false })
    else writes.push({ key: k, value: r.value, secret: null, drop: false })
  }
  await sql.begin(async (tx) => {
    for (const w of writes) {
      if (w.drop) await tx`delete from plugin_server_settings where plugin_id = ${row.id} and server_id = ${server} and key = ${w.key}`
      else
        await tx`insert into plugin_server_settings (plugin_id, server_id, key, value, secret_enc, updated_by) values (${row.id}, ${server}, ${w.key}, ${w.secret ? null : JSON.stringify(w.value)}::text::jsonb, ${w.secret}, ${userId})
          on conflict (plugin_id, server_id, key) do update set value = excluded.value, secret_enc = excluded.secret_enc, updated_by = excluded.updated_by, updated_at = now()`
    }
  })
}
