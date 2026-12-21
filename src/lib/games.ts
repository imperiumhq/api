import type { GameInfo, GameKind } from '../../contract/types'
import { sql, type Sql } from './db'
import { guessGame, slug } from './eggs'

type Known = { name: string; kind?: GameKind; match?: RegExp; memory: number; cpu: number; disk: number }

const g = (name: string, match: RegExp | undefined, memory: number, cpu = 2, disk = 20, kind?: GameKind): Known => ({ name, match, memory, cpu, disk, kind })

export const known: Record<string, Known> = {
  code: g('Your own app', /^(generic (c#|c|java|rust)|(rust|golang|java|deno|dart|elixir|luvit|bun|c#) generic|elixir)$/i, 1, 1, 5, 'app'),
  minecraft: g('Minecraft Java', undefined, 6, 3, 25),
  bedrock: g('Minecraft Bedrock', /\b(bedrock|nukkit\w*|pocketmine\S*|gomint)\b/i, 3, 2, 10),
  rust: g('Rust', undefined, 12, 4, 40),
  fivem: g('FiveM', undefined, 6, 3, 30),
  redm: g('RedM', /\bredm\b/i, 6, 3, 30),
  gmod: g("Garry's Mod", undefined, 4, 2, 20),
  valheim: g('Valheim', undefined, 4, 2, 10),
  terraria: g('Terraria', /\b(terraria|tshock|tmodloader)\b/i, 2, 1, 5),
  palworld: g('Palworld', undefined, 16, 4, 30),
  discord: g('Discord bot', undefined, 1, 1, 5, 'bot'),
  asa: g('ARK: Survival Ascended', /\bark:?\s*survival ascended\b/i, 16, 4, 40),
  ark: g('ARK: Survival Evolved', /\bark\b/i, 10, 3, 60),
  cs2: g('Counter-Strike 2', /\b(cs ?2|counter-?strike:? 2)\b/i, 4, 2, 70),
  csgo: g('Counter-Strike: Global Offensive', /\b(cs:?go|counter-?strike:? global)/i, 4, 2, 40),
  css: g('Counter-Strike: Source', /counter-?strike:? source/i, 2, 2, 15),
  cs: g('Counter-Strike', /counter-?strike/i, 2, 1, 5),
  tf2: g('Team Fortress 2', /\bteam fortress 2\b/i, 4, 2, 30),
  l4d2: g('Left 4 Dead 2', /left 4 dead 2/i, 3, 2, 20),
  '7dtd': g('7 Days to Die', /7 days to die/i, 8, 3, 30),
  zomboid: g('Project Zomboid', /zomboid/i, 8, 3, 15),
  factorio: g('Factorio', /factorio/i, 3, 2, 5),
  satisfactory: g('Satisfactory', /satisfactory/i, 12, 3, 20),
  arma3: g('Arma 3', /\barma ?3\b/i, 8, 4, 60),
  reforger: g('Arma Reforger', /reforger/i, 8, 4, 20),
  dayz: g('DayZ', /\bdayz\b/i, 8, 3, 30),
  conan: g('Conan Exiles', /conan exiles/i, 8, 3, 40),
  vrising: g('V Rising', /\bv ?rising\b/i, 6, 3, 10),
  enshrouded: g('Enshrouded', /enshrouded/i, 8, 4, 15),
  squad: g('Squad', /^squad\b/i, 8, 4, 70),
  unturned: g('Unturned', /unturned/i, 4, 2, 10),
  dontstarve: g("Don't Starve Together", /don'?t starve/i, 2, 1, 5),
  barotrauma: g('Barotrauma', /barotrauma/i, 3, 2, 5),
  hytale: g('Hytale', /hytale/i, 6, 3, 20),
  starbound: g('Starbound', /starbound/i, 3, 2, 5),
  spaceengineers: g('Space Engineers', /space engineers/i, 8, 3, 40),
  assettocorsa: g('Assetto Corsa', /assetto corsa/i, 2, 1, 10),
  samp: g('San Andreas Multiplayer', /\b(sa-?mp|open\.mp)\b/i, 1, 1, 3),
  mta: g('Multi Theft Auto', /multi theft auto/i, 2, 1, 5),
  teamspeak: g('TeamSpeak', /team ?speak|\bts3\b/i, 1, 1, 3, 'voice'),
  mumble: g('Mumble', /mumble|murmur/i, 1, 1, 2, 'voice'),
  database: g('Databases', /\b(postgres\S*|mariadb|mysql|mongo\s?db|redis|cassandra|rethinkdb)\b/i, 2, 1, 10, 'app'),
}

const noise = /\([^)]*\)|\[[^\]]*\]|\b(dedicated|servers?|generic|latest|linux|arm64|amd64|x64|docker|egg)\b/gi

export const shortName = (name: string) => name.replace(noise, ' ').replace(/\s+/g, ' ').trim()

export function gameFor(name: string, features: string[] = []): string {
  for (const [id, k] of Object.entries(known)) if (k.match?.test(name.trim())) return id
  const guess = guessGame(name, features)
  if (guess !== 'generic') return guess
  const short = shortName(name)
  return /[a-z0-9]/i.test(short) ? slug(short) : slug(name) === 'custom' ? 'generic' : slug(name)
}

export const titleOf = (id: string) => (id === 'generic' ? 'Other' : id.split(/[-_]+/).filter(Boolean).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' '))

export const kinds: GameKind[] = ['game', 'voice', 'bot', 'app']

type Row = { id: string; name: string | null; kind: GameKind | null; enabled: boolean | null; sort: number | null; templates: number; servers: number }

const view = (id: string, r?: Row): GameInfo => {
  const k = Object.hasOwn(known, id) ? known[id] : undefined
  return {
    id,
    name: r?.name || k?.name || titleOf(id),
    ownName: !!r?.name,
    kind: r?.kind ?? k?.kind ?? 'game',
    enabled: r?.enabled ?? true,
    order: r?.sort ?? null,
    templates: r?.templates ?? 0,
    servers: r?.servers ?? 0,
    memoryMiB: k ? k.memory * 1024 : null,
    cpuPct: k ? k.cpu * 100 : null,
    diskMiB: k ? k.disk * 1024 : null,
  }
}

export async function gameList(opts: { all?: boolean; hidden?: boolean } = {}, db: Sql = sql): Promise<GameInfo[]> {
  const rows = (await db`
    select coalesce(t.game, g.id) as id, g.name, g.kind, g.enabled, g.sort, coalesce(t.templates, 0)::int as templates, coalesce(s.servers, 0)::int as servers
    from (select game, count(*) filter (where enabled or ${!!opts.hidden}) as templates from templates group by game) t
    full join games g on g.id = t.game
    left join (select game, count(*) as servers from servers group by game) s on s.game = coalesce(t.game, g.id)`) as Row[]
  const used = new Map(rows.map((r) => [r.id, r]))
  const out = rows.filter((r) => r.templates > 0 || opts.all).map((r) => view(r.id, r))
  if (opts.all) for (const id of Object.keys(known)) if (!used.has(id)) out.push(view(id))
  return out.filter((x) => opts.hidden || x.enabled).sort((a, b) => (a.order ?? 1e9) - (b.order ?? 1e9) || a.name.localeCompare(b.name))
}

export async function nameGame(db: Sql, id: string, from: string, kind: GameKind | null = null) {
  if (Object.hasOwn(known, id) || id === 'generic') return
  const name = shortName(from)
  if (slug(name) !== id) return
  await db`insert into games (id, name, kind) values (${id}, ${name.slice(0, 64)}, ${kind}) on conflict (id) do nothing`
}

export async function offered(templateId: string, db: Sql = sql) {
  const [t] = await db`select t.enabled and coalesce(g.enabled, true) as open from templates t left join games g on g.id = t.game where t.id = ${templateId}`
  return !!t?.open
}
