export type QueryProtocol = 'minecraft' | 'bedrock' | 'source' | 'cfx' | 'tcp'
export type QueryPlan = { protocol: Exclude<QueryProtocol, 'tcp'>; port: number }

type Asked = { protocol: QueryPlan['protocol']; offset?: number }

const same: Asked = { protocol: 'source' }
const next: Asked = { protocol: 'source', offset: 1 }
const separate: Asked = { protocol: 'source', offset: Number.NaN }

const games: Record<string, Asked> = {
  bedrock: { protocol: 'bedrock' },
  fivem: { protocol: 'cfx' },
  redm: { protocol: 'cfx' },
  rust: same,
  gmod: same,
  garrysmod: same,
  cs2: same,
  csgo: same,
  css: same,
  tf2: same,
  l4d2: same,
  hl2dm: same,
  dods: same,
  srcds: same,
  source: same,
  insurgency: same,
  '7dtd': same,
  zomboid: same,
  projectzomboid: same,
  spaceengineers: same,
  valheim: next,
  arma3: next,
  unturned: { protocol: 'source' },
  ark: separate,
  asa: separate,
  dayz: separate,
  palworld: separate,
  conan: separate,
  vrising: separate,
  squad: separate,
  mordhau: separate,
  theforest: separate,
  sonsoftheforest: separate,
  enshrouded: separate,
  barotrauma: separate,
  hurtworld: separate,
  insurgencysandstorm: separate,
}

export const QUERY_VARS = ['QUERY_PORT', 'SERVER_QUERY_PORT', 'STEAM_QUERY_PORT', 'QUERYPORT', 'STEAMQUERYPORT', 'STEAM_QUERYPORT', 'SOURCE_QUERY_PORT', 'A2S_PORT', 'RCON_QUERY_PORT']

const nukkits = ['bedrock', 'bds', 'nukkit', 'powernukkitx', 'pocketmine']

export function askedOf(game: string, software: string): Asked | null {
  if (game === 'minecraft') return { protocol: nukkits.includes(software) ? 'bedrock' : 'minecraft' }
  return Object.hasOwn(games, game) ? games[game]! : null
}

export function queryPlan(s: { game: string; software: string }, env: Record<string, string>, ports: number[]): QueryPlan | null {
  const main = ports[0]
  const asked = askedOf(s.game, s.software)
  if (!asked || main === undefined) return null
  if (asked.protocol !== 'source') return { protocol: asked.protocol, port: main }
  for (const name of QUERY_VARS) {
    const port = Number(env[name])
    if (Number.isInteger(port) && port > 0) return ports.includes(port) ? { protocol: 'source', port } : null
  }
  if (asked.offset === undefined) return { protocol: 'source', port: main }
  if (Number.isNaN(asked.offset)) return null
  return ports.includes(main + asked.offset) ? { protocol: 'source', port: main + asked.offset } : null
}

export const probeOf = (s: { game: string; software: string }): QueryProtocol => askedOf(s.game, s.software)?.protocol ?? 'tcp'
