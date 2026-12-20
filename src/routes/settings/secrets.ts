import { Hono } from 'hono'
import { seal } from '../../lib/crypto'
import { sql } from '../../lib/db'
import { bad, body, notFound, str } from '../../lib/http'
import { access, log, type Access } from '../../lib/servers'
import { pushSpec } from '../../lib/spec'
import { ip, iso, type Db } from './common'

export const secrets = new Hono()

type Spec = { label: string; shape: RegExp; hint: string; env: string[]; like?: RegExp }

export const secretKeys: Record<string, Spec> = {
  gslt: { label: 'Steam login token', shape: /^[0-9a-fA-F]{32}$/, hint: 'A Steam login token is 32 letters and numbers, from steamcommunity.com/dev/managegameservers.', env: ['STEAM_ACC', 'GSLT', 'STEAM_GSLT', 'SRCDS_TOKEN', 'STEAM_TOKEN'], like: /GSLT|STEAM_?ACC|LOGIN_?TOKEN/ },
  cfx_license: { label: 'FiveM license key', shape: /^cfxk_[A-Za-z0-9_]{10,200}$/, hint: 'A FiveM license key starts with cfxk_. Get one from portal.cfx.re.', env: ['FIVEM_LICENSE', 'CFX_LICENSE', 'LICENSE_KEY', 'SV_LICENSEKEY'], like: /CFX_?LICEN|FIVEM_?LICEN/ },
  rcon_password: { label: 'RCON password', shape: /^[\x21-\x7e]{8,128}$/, hint: 'Use 8 to 128 characters with no spaces.', env: ['RCON_PASS', 'RCON_PASSWORD'], like: /^RCON_?PASS/ },
  rustmaps_key: { label: 'RustMaps API key', shape: /^[A-Za-z0-9-]{16,64}$/, hint: 'A RustMaps key is 16 to 64 letters, numbers and dashes.', env: ['RUSTMAPS_KEY', 'RUSTMAPS_API_KEY'] },
  companion_token: { label: 'Companion token', shape: /^[A-Za-z0-9_.-]{16,256}$/, hint: 'A companion token is 16 to 256 letters, numbers, dots, dashes and underscores.', env: [] },
  steam_web_key: { label: 'Steam Web API key', shape: /^[0-9A-Fa-f]{32}$/, hint: 'A Steam Web API key is 32 letters and numbers, from steamcommunity.com/dev/apikey.', env: ['STEAM_WEB_API_KEY', 'STEAM_API_KEY', 'STEAM_WEBAPI_KEY'] },
  curseforge_key: { label: 'CurseForge API key', shape: /^[\x21-\x7e]{20,128}$/, hint: 'A CurseForge key is 20 to 128 characters with no spaces, from console.curseforge.com.', env: ['CF_API_KEY', 'CURSEFORGE_API_KEY', 'CURSEFORGE_KEY'] },
}

function keyOf(raw: string | undefined) {
  if (!raw || !Object.hasOwn(secretKeys, raw)) throw notFound('Secret')
  return raw
}

async function variableFor(db: Db, serverId: string, key: string) {
  const s = secretKeys[key]!
  const vars = await db`select v.id::text, v.env from template_variables v join servers s on s.template_id = v.template_id where s.id = ${serverId}`
  const exact = s.env.map((e) => vars.find((v: { env: string }) => v.env === e)).find(Boolean)
  return (exact ?? (s.like ? vars.find((v: { env: string }) => s.like!.test(v.env)) : undefined)) as { id: string; env: string } | undefined
}

async function setVariable(db: Db, a: Access, key: string, value: string | null) {
  const v = await variableFor(db, a.server.id, key)
  if (!v) return null
  if (value === null) await db`delete from server_variables where server_id = ${a.server.id} and variable_id = ${v.id}`
  else await db`insert into server_variables (server_id, variable_id, value) values (${a.server.id}, ${v.id}, ${value}) on conflict (server_id, variable_id) do update set value = excluded.value`
  await pushSpec(a.server.id, db)
  return v.env
}

secrets.get('/servers/:id/secrets', async (c) => {
  const a = await access(c, 'settings.secrets')
  const rows = await sql`select key, updated_at from server_secrets where server_id = ${a.server.id}`
  const items = []
  for (const [key, s] of Object.entries(secretKeys)) {
    const r = rows.find((x: { key: string }) => x.key === key)
    items.push({ key, label: s.label, set: !!r, updatedAt: r ? iso(r.updated_at) : null, variable: (await variableFor(sql, a.server.id, key))?.env ?? null })
  }
  return c.json({ items })
})

secrets.put('/servers/:id/secrets/:key', async (c) => {
  const a = await access(c, 'settings.secrets')
  const key = keyOf(c.req.param('key'))
  const spec = secretKeys[key]!
  const b = await body(c)
  let value = str(b.value, 'value', { max: 512 })
  if (key === 'gslt') value = value.toLowerCase()
  if (!spec.shape.test(value)) throw bad(spec.hint, 'value')
  const env = await sql.begin(async (tx) => {
    await tx`insert into server_secrets (server_id, key, value_enc) values (${a.server.id}, ${key}, ${await seal(value)}) on conflict (server_id, key) do update set value_enc = excluded.value_enc, updated_at = now()`
    return setVariable(tx, a, key, value)
  })
  await log(a, 'secret.set', key, { variable: env }, ip(c))
  return c.json({ key, label: spec.label, set: true, variable: env })
})

secrets.delete('/servers/:id/secrets/:key', async (c) => {
  const a = await access(c, 'settings.secrets')
  const key = keyOf(c.req.param('key'))
  const env = await sql.begin(async (tx) => {
    const gone = await tx`delete from server_secrets where server_id = ${a.server.id} and key = ${key} returning key`
    if (!gone.length) throw notFound('Secret')
    return setVariable(tx, a, key, null)
  })
  await log(a, 'secret.remove', key, { variable: env }, ip(c))
  return c.body(null, 204)
})
