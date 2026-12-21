import { readOnly } from '../demo/guard'
import { isDemo } from '../demo/mode'
import type { Permission } from '../../contract/permissions'
import { daemonFor } from '../daemon/client'
import type { Auth } from '../lib/auth'
import { sql } from '../lib/db'
import { ApiError } from '../lib/http'
import { limit } from '../lib/ratelimit'
import { cleanCommand, rcon } from '../lib/rcon'
import { accessFor, log } from '../lib/servers'
import type { PluginRow } from './registry'
import type { ServerFacts } from './scope'
import { rconProfile, type PluginManifest } from './sdk/manifest'

const busy = new Map<string, number>()

const ANY = new Set(['0.0.0.0', '::', '0:0:0:0:0:0:0:0'])

export async function rconTarget(row: PluginRow, f: ServerFacts) {
  const profile = rconProfile(row.manifest as PluginManifest, f.game)
  if (!profile) throw new ApiError(422, 'no_rcon_profile', `${row.manifest.name} has no RCON profile for ${f.game} servers.`)
  const vars = (await sql`select v.env, coalesce(sv.value, v.default_value) as value from servers s join template_variables v on v.template_id = s.template_id
    left join server_variables sv on sv.variable_id = v.id and sv.server_id = s.id where s.id = ${f.pk}`) as { env: string; value: string | null }[]
  const value = (names: string[] | undefined) => {
    for (const n of names ?? []) {
      const v = vars.find((x) => x.env === n)?.value?.trim()
      if (v) return v
    }
    return null
  }
  const allocs = (await sql`select host(a.ip) as ip, a.port, s.allocation_id = a.id as main, n.fqdn from servers s join allocations a on a.server_id = s.id or a.id = s.allocation_id join nodes n on n.id = a.node_id where s.id = ${f.pk} order by (s.allocation_id = a.id) desc, a.port`) as { ip: string; port: number; main: boolean; fqdn: string }[]
  if (!allocs.length) throw new ApiError(409, 'no_rcon_port', 'This server has no ports, so RCON cannot reach it.')
  const named = value(profile.portVar)
  const port = named === null ? allocs[0]!.port : Number(named)
  const alloc = allocs.find((a) => a.port === port)
  if (!Number.isInteger(port) || !alloc) throw new ApiError(403, 'rcon_port', `The RCON port ${named} is not one of this server's ports, so the panel will not connect to it.`)
  const password = value(profile.passwordVar)
  if (!password) throw new ApiError(422, 'no_rcon_password', `Set ${profile.passwordVar.join(' or ')} on the server's startup page to use RCON.`)
  return { protocol: profile.protocol, host: ANY.has(alloc.ip) ? alloc.fqdn : alloc.ip, port, password }
}

export type ProviderGrant = { server: string; perm: Permission }

export const needFor = (f: ServerFacts, grant?: ProviderGrant): Permission => (grant && grant.server === f.id ? grant.perm : 'console.send')

export async function providerCommand(row: PluginRow, f: ServerFacts, params: Record<string, unknown>, auth: Auth, grant: ProviderGrant) {
  if (isDemo()) throw readOnly()
  const command = cleanCommand(params.command)
  const a = await accessFor(auth, f.id, needFor(f, grant))
  limit(`plugin-command:${row.id}:${f.pk}`, 120, 60_000)
  await (await daemonFor(a.server.node_id)).call('POST', `/api/servers/${a.server.uuid}/commands`, { commands: [command] })
  await log(a, 'server.console.command', command.slice(0, 200), { via: 'players', ...(auth.user.plugin ? {} : { plugin: row.id }) })
  return { ok: true }
}

export async function gameRcon(row: PluginRow, f: ServerFacts, params: Record<string, unknown>, auth: Auth, grant?: ProviderGrant) {
  if (isDemo()) throw readOnly()
  const command = cleanCommand(params.command)
  const a = await accessFor(auth, f.id, needFor(f, grant))
  limit(`plugin-rcon:${row.id}:${f.pk}`, 120, 60_000)
  const n = busy.get(row.id) ?? 0
  if (n >= 8) throw new ApiError(429, 'plugin_busy', 'This plugin already has 8 RCON commands running.')
  busy.set(row.id, n + 1)
  try {
    const t = await rconTarget(row, f)
    const r = await rcon(t.protocol, { host: t.host, port: t.port, password: t.password }, command)
    await log(a, 'server.rcon', command.slice(0, 200), { protocol: t.protocol, ...(auth.user.plugin ? {} : { plugin: row.id }) })
    return { ...r, protocol: t.protocol }
  } finally {
    const left = (busy.get(row.id) ?? 1) - 1
    if (left > 0) busy.set(row.id, left)
    else busy.delete(row.id)
  }
}
