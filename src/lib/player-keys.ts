import { sql } from './db'

const PROOF = ['license', 'license2', 'fivem', 'discord', 'steam', 'xbl', 'live']

const bare = (kind: string, v: unknown) => (typeof v === 'string' ? v.trim().toLowerCase().replace(new RegExp(`^${kind}:`), '') : '')

export function playerKey(ids: Record<string, string> | undefined): string | null {
  const v = bare('license', ids?.license)
  return /^[0-9a-f]{16,64}$/.test(v) ? `license:${v}` : null
}

export const sameName = (name: string) => (/^(license|name):/i.test(name) ? `name:${name}` : name)

export function samePerson(a: Record<string, string>, b: Record<string, string>): 'yes' | 'no' | 'unknown' {
  let shared = false
  for (const k of PROOF) {
    const x = bare(k, a[k])
    const y = bare(k, b[k])
    if (!x || !y) continue
    if (x === y) shared = true
    else if (k === 'license') return 'no'
  }
  if (shared) return 'yes'
  return PROOF.some((k) => bare(k, a[k])) ? 'no' : 'unknown'
}

type Seen = { name: string; identifiers?: Record<string, string> }

export async function takeOver(serverId: string, list: Seen[]) {
  const byName = new Map<string, Seen[]>()
  for (const p of list) if (playerKey(p.identifiers)) byName.set(sameName(p.name), [...(byName.get(sameName(p.name)) ?? []), p])
  if (!byName.size) return 0
  const old = (await sql`select id::text, game_id, identifiers from game_players where server_id = ${serverId} and game_id = any(${[...byName.keys()]})`) as { id: string; game_id: string; identifiers: Record<string, string> }[]
  let moved = 0
  for (const row of old) {
    const seen = byName.get(row.game_id) ?? []
    const match = seen.find((p) => samePerson(row.identifiers ?? {}, p.identifiers!) === 'yes')
    const guess = !match && seen.length === 1 && samePerson(row.identifiers ?? {}, seen[0]!.identifiers!) === 'unknown' ? seen[0] : undefined
    const who = match ?? guess
    if (who && (await merge(serverId, row.id, playerKey(who.identifiers)!, !match))) moved++
  }
  return moved
}

async function merge(serverId: string, oldId: string, key: string, onlyIfClean: boolean) {
  return sql.begin(async (tx) => {
    const rows = (await tx`select id::text, game_id from game_players where server_id = ${serverId} and (id = ${oldId} or game_id = ${key}) order by game_players.id for update`) as { id: string; game_id: string }[]
    if (!rows.some((r) => r.id === oldId)) return false
    if (onlyIfClean) {
      const [{ marked }] = await tx`select p.watched or exists (select 1 from game_player_notes n where n.player_id = p.id) or exists (select 1 from game_bans b where b.player_id = p.id) or exists (select 1 from game_actions x where x.player_id = p.id) as marked from game_players p where p.id = ${oldId}`
      if (marked) return false
    }
    const into = rows.find((r) => r.game_id === key && r.id !== oldId)
    if (!into) {
      await tx`update game_players set game_id = ${key} where id = ${oldId}`
      return true
    }
    await tx`update game_player_notes set player_id = ${into.id} where player_id = ${oldId}`
    await tx`update game_bans set player_id = ${into.id} where player_id = ${oldId}`
    await tx`update game_actions set player_id = ${into.id} where player_id = ${oldId}`
    await tx`update game_players n set
        first_seen = least(n.first_seen, o.first_seen),
        last_seen = greatest(n.last_seen, o.last_seen),
        playtime_secs = n.playtime_secs + o.playtime_secs,
        watched = n.watched or o.watched,
        identifiers = o.identifiers || n.identifiers
      from game_players o where n.id = ${into.id} and o.id = ${oldId}`
    await tx`delete from game_players where id = ${oldId}`
    return true
  })
}
