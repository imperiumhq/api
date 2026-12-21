import type { Context } from 'hono'
import type { Auth } from '../lib/auth'
import { SKIP_PROVIDER } from './panel'
import { inScope, scoped, serverFacts } from './scope'
import type { ActionField, PlayerActionInput, ProviderPlayer } from './sdk/server/protocol'
import { playerProviders, providePlayerAction, providePlayers } from './supervisor'

export type Provider = { id: string; actions: string[]; inputs: Record<string, ActionField[]> }

export async function providerFor(c: Context, server: string): Promise<Provider | null> {
  if ((c.env as Record<symbol, unknown> | undefined)?.[SKIP_PROVIDER]) return null
  return providerOn(server)
}

export async function providerOn(server: string): Promise<Provider | null> {
  const list = playerProviders()
  if (!list.length) return null
  const f = await serverFacts(server)
  if (!f) return null
  const hit = list.find((p) => scoped(p.manifest) && inScope(p.manifest, f))
  return hit ? { id: hit.id, actions: hit.actions, inputs: hit.inputs } : null
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const text = (v: unknown, max: number) => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : undefined)

export function cleanPlayer(raw: unknown): ProviderPlayer | null {
  if (!raw || typeof raw !== 'object') return null
  const p = raw as Record<string, unknown>
  const name = text(p.name, 64)
  if (!name) return null
  const ids: Record<string, string> = {}
  if (p.identifiers && typeof p.identifiers === 'object' && !Array.isArray(p.identifiers))
    for (const [k, v] of Object.entries(p.identifiers as Record<string, unknown>).slice(0, 12)) if (/^[a-z0-9_]{1,24}$/.test(k) && text(v, 128)) ids[k] = v as string
  const id = typeof p.id === 'number' ? String(p.id) : text(p.id, 80)
  return { name, ...(id ? { id } : {}), ping: num(p.ping), time: num(p.time), x: num(p.x), y: num(p.y), z: num(p.z), world: text(p.world, 64), identifiers: ids }
}

export async function providerPlayers(pv: Provider, auth: Auth, server: string) {
  return (await providePlayers(pv.id, auth, server)).map(cleanPlayer).filter((p): p is ProviderPlayer => !!p)
}

export async function providerAction(pv: Provider, auth: Auth, server: string, input: PlayerActionInput) {
  const r = await providePlayerAction(pv.id, auth, server, input)
  return { command: typeof r.command === 'string' && r.command ? r.command.slice(0, 500) : `plugin:${pv.id}` }
}
