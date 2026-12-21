import { sql } from '../lib/db'
import { ApiError, notFound } from '../lib/http'
import { GAMES, MATCH_KEYS, safePattern, type Manifest, type PluginManifest } from './sdk/manifest'

export type ServerFacts = { pk: string; id: string; uuid: string; name: string; game: string; stored: string; software: string; template: string; image: string; startup: string; features: string[] }

const known = new Set<string>(GAMES)

const refine: [RegExp, string][] = [
  [/bedrock|bedrock_server|pocketmine|nukkit/, 'bedrock'],
  [/\bcs2\b|counter-?strike ?2|counter-?strike: ?2/, 'cs2'],
  [/ark:? survival ascended|\bark ?sa\b|\basa\b/, 'ark-sa'],
]

const profiles: [RegExp, string][] = [
  [/factorio/, 'factorio'],
  [/\b(fivem|redm|cfx)\b|fxserver/, 'fivem'],
  [/\brust\b|rustdedicated/, 'rust'],
  [/7 ?days|7dtd|7daystodie/, '7dtd'],
  [/zomboid/, 'zomboid'],
  [/\bdayz\b|dayzserver/, 'dayz'],
  [/reforger|armareforgerserver/, 'reforger'],
  [/unturned/, 'unturned'],
  [/hytale/, 'hytale'],
  [/valheim/, 'valheim'],
  [/palworld|palserver/, 'palworld'],
  [/\bark\b|shootergame/, 'ark'],
  [/garry|\bgmod\b|garrysmod/, 'gmod'],
  [/srcds|counter-?strike|\bcsgo\b|team fortress|insurgency|left 4 dead|day of defeat|half-life/, 'source'],
  [/terraria|tshock/, 'terraria'],
  [/satisfactory|factoryserver/, 'satisfactory'],
  [/\b(paper|purpur|spigot|bukkit|forge|neoforge|fabric|quilt|minecraft|velocity|bungeecord|waterfall|sponge|folia)\b/, 'minecraft'],
]

const bots = /discord|node\.?js|python|\bbun\b/

export function detectGame(s: { game: string; software: string; template: string; startup: string; image: string; features: string[] }) {
  const hay = `${s.template} ${s.software} ${s.startup} ${s.image}`.toLowerCase().slice(0, 4000)
  const features = s.features.map((f) => f.toLowerCase())
  for (const [re, game] of refine) if (re.test(hay)) return game
  const stored = s.game.toLowerCase()
  if (known.has(stored) && stored !== 'generic') return stored
  if (features.some((f) => f === 'eula' || f === 'minecraft' || f === 'java_version')) return 'minecraft'
  if (features.some((f) => f === 'fivem' || f === 'redm' || f === 'cfx')) return 'fivem'
  for (const [re, game] of profiles) if (re.test(hay)) return game
  if (bots.test(hay) || stored === 'discord') return 'discord'
  return 'generic'
}

type Row = { pk: string; short_id: string; uuid: string; name: string; game: string; software: string; image: string; startup: string; template: string; features: string[] | null }

const facts = (r: Row): ServerFacts => {
  const base = { game: r.game, software: r.software, template: r.template, startup: r.startup, image: r.image, features: r.features ?? [] }
  return { pk: r.pk, id: r.short_id, uuid: r.uuid, name: r.name, stored: r.game, software: r.software, template: r.template, image: r.image, startup: r.startup, features: base.features, game: detectGame(base) }
}

export async function serverFacts(ref: string): Promise<ServerFacts | null> {
  if (typeof ref !== 'string' || !ref || ref.length > 64) return null
  const [r] = await sql`select s.id::text as pk, s.short_id, s.uuid::text, s.name, s.game, s.software, s.image, s.startup, t.name as template, t.features
    from servers s join templates t on t.id = s.template_id where s.short_id = ${ref} or s.uuid::text = ${ref}`
  return r ? facts(r as Row) : null
}

export async function serverFactsMany(refs: string[]): Promise<Map<string, ServerFacts>> {
  const ids = refs.filter((r) => typeof r === 'string' && r.length <= 64)
  if (!ids.length) return new Map()
  const rows = await sql`select s.id::text as pk, s.short_id, s.uuid::text, s.name, s.game, s.software, s.image, s.startup, t.name as template, t.features
    from servers s join templates t on t.id = s.template_id where s.short_id = any(${ids})`
  return new Map((rows as Row[]).map((r) => [r.short_id, facts(r)]))
}

export const scoped = (m: Manifest) => m.kind === 'plugin' && (!!m.games?.length || !!m.match)

export function inScope(m: Manifest, s: ServerFacts) {
  if (m.kind !== 'plugin') return false
  const p = m as PluginManifest
  if (p.games?.length && !p.games.includes(s.game as never)) return false
  if (p.match) {
    const fields = { egg: s.template, image: s.image, startup: s.startup }
    for (const k of MATCH_KEYS) {
      const pattern = p.match[k]
      if (pattern === undefined) continue
      const re = safePattern(pattern)
      if (!re || !re.test(fields[k].slice(0, 2000))) return false
    }
  }
  return true
}

export function scopeLabel(m: Manifest) {
  const p = m as PluginManifest
  return p.games?.length ? `${p.games.join(', ')} servers` : 'the servers it was made for'
}

export async function scopedServer(m: Manifest, ref: unknown): Promise<ServerFacts> {
  const s = typeof ref === 'string' ? await serverFacts(ref) : null
  if (!s) throw notFound('Server')
  if (!inScope(m, s)) throw new ApiError(403, 'plugin_scope', `${m.name} only works on ${scopeLabel(m)}.`)
  return s
}
