import type { Permission } from '../../contract/permissions'
import type { GameAction } from '../../contract/types'
import { ApiError } from './http'

export type AdminGame = { game: 'minecraft' | 'rust' | 'fivem' | 'gmod'; plain: boolean }
export type CmdPlayer = { name: string; gameId: string; identifiers: Record<string, string> }
export type Where = { x: number; y?: number; z: number } | { player: CmdPlayer }
export type Values = { reason?: string; text?: string; duration?: number; where?: Where }

export const actions: GameAction[] = ['message', 'warn', 'mute', 'unmute', 'kick', 'ban', 'unban', 'teleport', 'heal', 'freeze', 'unfreeze', 'kill', 'strip', 'revive', 'slay', 'respawn', 'op', 'deop', 'whitelist_add', 'whitelist_remove']

export function permFor(action: string): Permission {
  if (!(actions as string[]).includes(action)) return 'players.read'
  if (action === 'message' || action === 'warn' || action === 'mute' || action === 'unmute') return 'players.message'
  if (action === 'kick') return 'players.kick'
  if (action === 'ban' || action === 'unban' || action === 'whitelist_add' || action === 'whitelist_remove') return 'players.ban'
  if (action === 'teleport') return 'map.teleport'
  return 'players.in-game'
}

export function adminGame(game: string, software: string): AdminGame | null {
  if (game === 'minecraft' && software !== 'bedrock') return { game: 'minecraft', plain: false }
  if (game === 'rust') return { game: 'rust', plain: false }
  if (game === 'gmod' || game === 'garrysmod') return { game: 'gmod', plain: false }
  if (game === 'fivem' || game === 'redm') return { game: 'fivem', plain: software === 'fxserver' }
  return null
}

const names: Record<AdminGame['game'], string> = { minecraft: 'Minecraft', rust: 'Rust', fivem: 'FiveM', gmod: "Garry's Mod" }

const unsupported = (g: AdminGame, what: string) => new ApiError(422, 'unsupported', `${g.plain ? 'Plain FXServer' : names[g.game]} can't ${what} from the panel.`)

export function clean(text: string | undefined, max = 256): string {
  return (text ?? '')
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ')
    .replace(/["\\;`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
}

const q = (s: string) => `"${clean(s)}"`

function token(v: string | undefined, what: string): string {
  if (!v || !/^[A-Za-z0-9:_.\-]{1,80}$/.test(v)) throw new ApiError(422, 'invalid', `That ${what} can't be used in a command.`)
  return v
}

function mcName(p: CmdPlayer) {
  if (!/^[A-Za-z0-9_.*]{1,32}$/.test(p.name)) throw new ApiError(422, 'invalid', "That player name can't be used in a command.")
  return p.name
}

const steamId64 = (p: CmdPlayer) => {
  const v = p.identifiers.steam ?? p.identifiers.steamid ?? p.identifiers.steam64 ?? (/^7656\d{13}$/.test(p.gameId) ? p.gameId : undefined)
  return v && /^\d{17}$/.test(v) ? v : undefined
}

const steamLegacy = (p: CmdPlayer) => {
  const v = p.identifiers.steamid ?? p.identifiers.steam ?? (/^STEAM_\d:\d:\d+$/.test(p.gameId) ? p.gameId : undefined)
  return v && /^STEAM_\d:\d:\d+$/.test(v) ? v : undefined
}

const cfxId = (p: CmdPlayer) => {
  for (const k of ['license', 'license2', 'fivem', 'steam', 'discord']) {
    const v = p.identifiers[k]
    if (v) return token(v.includes(':') ? v : `${k}:${v}`, 'player id')
  }
  return undefined
}

function netId(p: CmdPlayer) {
  const v = p.identifiers.net
  if (!v || !/^\d{1,6}$/.test(v)) throw new ApiError(422, 'offline', `${clean(p.name, 64)} has to be online for that.`)
  return v
}

const mins = (v: Values) => Math.max(0, Math.floor(v.duration ?? 0))

function coords(w: Where | undefined): { x: number; y?: number; z: number } | null {
  if (!w || 'player' in w) return null
  const ok = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) < 1e7
  if (!ok(w.x) || !ok(w.z) || (w.y !== undefined && !ok(w.y))) throw new ApiError(422, 'invalid', 'Those coordinates are not valid.', 'target')
  return { x: Math.round(w.x), y: w.y === undefined ? undefined : Math.round(w.y), z: Math.round(w.z) }
}

function needText(v: Values) {
  const t = clean(v.text)
  if (!t) throw new ApiError(422, 'invalid', 'Write a message first.', 'text')
  return t
}

function needWhere(v: Values) {
  if (!v.where) throw new ApiError(422, 'invalid', 'Pick where to send them.', 'target')
  return v.where
}

export function playerCommand(g: AdminGame, action: string, p: CmdPlayer, v: Values = {}): string {
  const reason = clean(v.reason)
  if (g.game === 'minecraft') {
    const n = mcName(p)
    switch (action) {
      case 'message':
        return `tell ${n} ${needText(v)}`
      case 'kick':
        return `kick ${n} ${reason}`.trim()
      case 'ban':
        return `ban ${n} ${reason}`.trim()
      case 'unban':
        return `pardon ${n}`
      case 'heal':
        return `effect give ${n} minecraft:instant_health 1 10`
      case 'op':
        return `op ${n}`
      case 'deop':
        return `deop ${n}`
      case 'whitelist_add':
        return `whitelist add ${n}`
      case 'whitelist_remove':
        return `whitelist remove ${n}`
      case 'teleport': {
        const w = needWhere(v)
        if ('player' in w) return `tp ${n} ${mcName(w.player)}`
        const c = coords(w)!
        return `tp ${n} ${c.x} ${c.y ?? 80} ${c.z}`
      }
    }
    throw unsupported(g, actionVerb(action))
  }
  if (g.game === 'rust') {
    const id = steamId64(p)
    switch (action) {
      case 'message':
        return `say ${q(`@${p.name} ${needText(v)}`)}`
      case 'warn':
        return `say ${q(`${p.name}, warning: ${reason}`)}`
      case 'mute':
        return `mute ${id ?? q(p.name)}`
      case 'unmute':
        return `unmute ${id ?? q(p.name)}`
      case 'kick':
        return `kick ${q(p.name)} ${q(reason)}`
      case 'ban':
        return id ? `banid ${id} ${q(p.name)} ${q(reason)} ${mins(v) ? Math.max(1, Math.round(mins(v) / 60)) : -1}` : `ban ${q(p.name)} ${q(reason)}`
      case 'unban':
        if (!id) throw new ApiError(422, 'no_id', `We don't know ${clean(p.name, 64)}'s SteamID yet, so we can't unban them.`)
        return `unban ${id}`
      case 'teleport': {
        const w = needWhere(v)
        if ('player' in w) return `teleport ${q(p.name)} ${q(w.player.name)}`
        const c = coords(w)!
        return `teleportpos "${c.x},${c.y ?? 60},${c.z}" ${q(p.name)}`
      }
      case 'heal':
        return `heal ${q(p.name)}`
      case 'freeze':
        return `freeze ${q(p.name)}`
      case 'unfreeze':
        return `unfreeze ${q(p.name)}`
      case 'kill':
        return `kill ${q(p.name)}`
      case 'strip':
        return `inventory.clear ${q(p.name)}`
    }
    throw unsupported(g, actionVerb(action))
  }
  if (g.game === 'fivem') {
    if (g.plain) {
      if (action === 'kick') return `clientkick ${netId(p)} ${q(reason)}`
      throw unsupported(g, actionVerb(action))
    }
    switch (action) {
      case 'message':
        return `txaSendDM ${netId(p)} ${q(needText(v))}`
      case 'warn':
        return `txaWarnID ${netId(p)} ${q(reason)}`
      case 'mute':
        return `mute ${netId(p)}`
      case 'unmute':
        return `unmute ${netId(p)}`
      case 'kick':
        return `txaKickID ${netId(p)} ${q(reason)}`
      case 'ban':
        return `txaBan ${cfxId(p) ?? netId(p)} ${mins(v) ? `${Math.max(1, Math.round(mins(v) / 60))}h` : 'perm'} ${q(reason)}`
      case 'unban': {
        const id = cfxId(p)
        if (!id) throw new ApiError(422, 'no_id', `We don't know ${clean(p.name, 64)}'s license yet, so we can't unban them.`)
        return `txaUnban ${id}`
      }
      case 'teleport': {
        const w = needWhere(v)
        if ('player' in w) throw new ApiError(422, 'unsupported', 'FiveM can only teleport to a spot on the map.', 'target')
        const c = coords(w)!
        return `tp ${netId(p)} ${c.x} ${c.z} ${c.y ?? 30}`
      }
      case 'revive':
        return `revive ${netId(p)}`
      case 'heal':
        return `heal ${netId(p)}`
      case 'freeze':
      case 'unfreeze':
        return `freeze ${netId(p)}`
    }
    throw unsupported(g, actionVerb(action))
  }
  const sid = steamLegacy(p)
  switch (action) {
    case 'message':
      return `ulx psay ${q(p.name)} ${q(needText(v))}`
    case 'warn':
      return `ulx warn ${q(p.name)} ${q(reason)}`
    case 'mute':
      return `ulx mute ${q(p.name)}`
    case 'unmute':
      return `ulx unmute ${q(p.name)}`
    case 'kick':
      return `ulx kick ${q(p.name)} ${q(reason)}`
    case 'ban':
      return sid ? `ulx banid ${sid} ${mins(v)} ${q(reason)}` : `ulx ban ${q(p.name)} ${mins(v)} ${q(reason)}`
    case 'unban':
      if (!sid) throw new ApiError(422, 'no_id', `We don't know ${clean(p.name, 64)}'s SteamID yet, so we can't unban them.`)
      return `ulx unban ${sid}`
    case 'teleport': {
      const w = needWhere(v)
      if (!('player' in w)) throw new ApiError(422, 'unsupported', "Garry's Mod can only send a player to another player.", 'target')
      return `ulx send ${q(p.name)} ${q(w.player.name)}`
    }
    case 'freeze':
      return `ulx freeze ${q(p.name)}`
    case 'unfreeze':
      return `ulx unfreeze ${q(p.name)}`
    case 'slay':
      return `ulx slay ${q(p.name)}`
    case 'respawn':
      return `ulx respawn ${q(p.name)}`
  }
  throw unsupported(g, actionVerb(action))
}

export function banIdCommand(g: AdminGame, identifier: string, name: string, reason: string, minutes: number): string {
  const r = clean(reason)
  const m = Math.max(0, Math.floor(minutes))
  if (g.game === 'minecraft') return `ban ${mcName({ name: identifier, gameId: identifier, identifiers: {} })} ${r}`.trim()
  const id = token(identifier, 'player id')
  if (g.game === 'rust') return `banid ${id} ${q(name)} ${q(r)} ${m ? Math.max(1, Math.round(m / 60)) : -1}`
  if (g.game === 'fivem') {
    if (g.plain) throw unsupported(g, 'ban')
    return `txaBan ${id} ${m ? `${Math.max(1, Math.round(m / 60))}h` : 'perm'} ${q(r)}`
  }
  return `ulx banid ${id} ${m} ${q(r)}`
}

export function unbanIdCommand(g: AdminGame, identifier: string): string {
  if (g.game === 'minecraft') return `pardon ${mcName({ name: identifier, gameId: identifier, identifiers: {} })}`
  const id = token(identifier, 'player id')
  if (g.game === 'rust') return `unban ${id}`
  if (g.game === 'fivem') {
    if (g.plain) throw unsupported(g, 'unban')
    return `txaUnban ${id}`
  }
  return `ulx unban ${id}`
}

export function sayCommand(g: AdminGame | null, text: string): string {
  const t = clean(text)
  if (!t) throw new ApiError(422, 'invalid', 'Write a message first.', 'text')
  if (!g) return `say ${t}`
  if (g.game === 'minecraft') return `say ${t}`
  if (g.game === 'fivem' && !g.plain) return `txaBroadcast "${t}"`
  if (g.game === 'gmod') return `ulx tsay "${t}"`
  return `say "${t}"`
}

export function banIdentifier(g: AdminGame, p: CmdPlayer): string {
  if (g.game === 'minecraft') return p.name
  if (g.game === 'rust') return steamId64(p) ?? p.name
  if (g.game === 'fivem') return (() => {
    for (const k of ['license', 'license2', 'fivem', 'steam', 'discord']) if (p.identifiers[k]) return p.identifiers[k]!.includes(':') ? p.identifiers[k]! : `${k}:${p.identifiers[k]}`
    return p.gameId
  })()
  return steamLegacy(p) ?? p.name
}

function actionVerb(a: string) {
  const v: Record<string, string> = { message: 'message players', warn: 'warn players', mute: 'mute players', unmute: 'unmute players', kick: 'kick players', ban: 'ban players', unban: 'unban players', teleport: 'teleport players', heal: 'heal players', freeze: 'freeze players', unfreeze: 'unfreeze players', kill: 'kill players', strip: 'clear inventories', revive: 'revive players', slay: 'slay players', respawn: 'respawn players', op: 'make players operators', deop: 'remove operators', whitelist_add: 'manage a whitelist', whitelist_remove: 'manage a whitelist' }
  return v[a] ?? 'do that'
}
