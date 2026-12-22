import { Hono, type Context } from 'hono'
import { daemonFor } from '../daemon/client'
import { sql } from '../lib/db'
import { actions as knownActions, adminGame, banIdCommand, banIdentifier, clean, permFor, playerCommand, sayCommand, unbanIdCommand, type AdminGame, type CmdPlayer, type Where } from '../lib/gamecmd'
import { ApiError, bad, body, bool, conflict, int, notFound, str } from '../lib/http'
import { allow, raw } from '../lib/server-view'
import { access, log, type Access } from '../lib/servers'
import { playerKey, sameName, takeOver } from '../lib/player-keys'
import { providerAction, providerFor, providerPlayers, type Provider } from '../plugins/providers'
import type { ActionValue, ProviderTarget, ProviderWhere } from '../plugins/sdk/server/protocol'

export const players = new Hono()

type Online = { name: string; id?: string; time?: number; ping?: number; x?: number; y?: number; z?: number; world?: string; identifiers?: Record<string, string> }
type Row = { id: string; game_id: string; name: string; identifiers: Record<string, string>; playtime_secs: string | number; watched: boolean; banned: boolean; last_seen: Date; first_seen: Date }

const protocolOf = (game: string, software: string) => {
  if (game === 'minecraft') return software === 'bedrock' ? 'bedrock' : 'minecraft'
  if (game === 'bedrock') return 'bedrock'
  if (game === 'fivem' || game === 'redm') return 'cfx'
  return 'source'
}

const isCfx = (game: string) => game === 'fivem' || game === 'redm'

const idOf = (game: string, p: Online) => (isCfx(game) ? (playerKey(p.identifiers) ?? sameName(p.name)) : (p.id ?? p.name))

async function queryOnline(a: Access, c?: Context): Promise<Online[] | null> {
  const pv = c ? await providerFor(c, a.server.short_id) : null
  if (pv) {
    try {
      return await providerPlayers(pv, c!.get('auth')!, a.server.short_id)
    } catch {}
  }
  const [al] = await sql`select al.port from servers s join allocations al on al.id = s.allocation_id where s.id = ${a.server.id}`
  if (!al) return null
  try {
    const d = await daemonFor(a.server.node_id)
    const r = await d.call<{ online?: boolean; list?: Online[] }>('POST', `/api/servers/${a.server.uuid}/query`, { protocol: protocolOf(a.server.game, a.server.software), port: al.port })
    if (!r || r.online === false || !Array.isArray(r.list)) return []
    return r.list.filter((p) => p && typeof p.name === 'string' && p.name.length > 0 && p.name.length <= 64)
  } catch (e) {
    if (e instanceof ApiError) return null
    throw e
  }
}

async function sync(a: Access, c?: Context): Promise<{ live: Map<string, Online>; reachable: boolean }> {
  const list = await queryOnline(a, c)
  const live = new Map<string, Online>()
  if (!list) return { live, reachable: false }
  if (isCfx(a.server.game)) await takeOver(a.server.id, list)
  for (const p of list) {
    const gameId = idOf(a.server.game, p).slice(0, 80)
    const identifiers: Record<string, string> = { ...(p.identifiers ?? {}), ...(a.server.game === 'minecraft' && p.id ? { uuid: p.id } : {}) }
    const [r] = await sql`
      insert into game_players (server_id, game_id, name, identifiers) values (${a.server.id}, ${gameId}, ${p.name}, ${identifiers})
      on conflict (server_id, game_id) do update set
        name = excluded.name,
        identifiers = game_players.identifiers || excluded.identifiers,
        playtime_secs = game_players.playtime_secs + case when game_players.last_seen > now() - interval '10 minutes' then extract(epoch from now() - game_players.last_seen)::bigint else 0 end,
        last_seen = now()
      returning id::text`
    live.set(r.id, p)
  }
  return { live, reachable: true }
}

function out(r: Row, online?: Online) {
  return {
    id: r.id,
    gameId: r.game_id,
    name: r.name,
    online: !!online,
    ping: typeof online?.ping === 'number' ? online.ping : null,
    sessionSecs: typeof online?.time === 'number' ? Math.round(online.time) : null,
    playtimeSecs: Number(r.playtime_secs),
    identifiers: r.identifiers ?? {},
    watched: r.watched,
    banned: r.banned,
    firstSeen: new Date(r.first_seen).toISOString(),
    lastSeen: new Date(r.last_seen).toISOString(),
  }
}

async function playerRow(a: Access, ref: string | undefined): Promise<Row> {
  if (!ref || !/^\d{1,18}$/.test(ref)) throw notFound('Player')
  const [r] = await sql`select p.id::text, p.game_id, p.name, p.identifiers, p.playtime_secs, p.watched, p.first_seen, p.last_seen, exists (select 1 from game_bans b where b.server_id = p.server_id and b.lifted_at is null and (b.expires_at is null or b.expires_at > now()) and (b.player_id = p.id or b.identifier = p.game_id or b.identifier = p.name or b.identifier in (select value from jsonb_each_text(p.identifiers)))) as banned from game_players p where p.id = ${ref} and p.server_id = ${a.server.id}`
  if (!r) throw notFound('Player')
  return r as Row
}

const gameFor = (a: Access): AdminGame => {
  const g = adminGame(a.server.game, a.server.software)
  if (!g) throw new ApiError(422, 'unsupported', "The panel can't run player commands for this game yet.")
  return g
}

async function send(a: Access, commands: string[]) {
  const d = await daemonFor(a.server.node_id)
  await d.call('POST', `/api/servers/${a.server.uuid}/commands`, { commands })
}

const cmdPlayer = (r: Row, online?: Online): CmdPlayer => ({ name: r.name, gameId: r.game_id, identifiers: { ...r.identifiers, ...(online?.id && !r.identifiers.net ? { net: String(online.id) } : {}) } })

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null)

players.get('/servers/:id/players', async (c) => {
  const a = await access(c, 'players.read')
  const scope = c.req.query('scope') === 'all' ? 'all' : 'online'
  const search = (c.req.query('q') ?? '').trim().slice(0, 64)
  const { live, reachable } = await sync(a, c)
  const like = `%${search.replace(/[\\%_]/g, (m) => `\\${m}`)}%`
  const ids = [...live.keys()]
  const rows = (await sql`
    select p.id::text, p.game_id, p.name, p.identifiers, p.playtime_secs, p.watched, p.first_seen, p.last_seen, exists (select 1 from game_bans b where b.server_id = p.server_id and b.lifted_at is null and (b.expires_at is null or b.expires_at > now()) and (b.player_id = p.id or b.identifier = p.game_id or b.identifier = p.name or b.identifier in (select value from jsonb_each_text(p.identifiers)))) as banned
    from game_players p
    where p.server_id = ${a.server.id}
      and (${scope === 'all'} or p.id = any(${ids}::bigint[]))
      and (${search === ''} or p.name ilike ${like} or p.game_id ilike ${like} or p.identifiers::text ilike ${like})
    order by p.last_seen desc
    limit 500`) as Row[]
  const items = rows.map((r) => out(r, live.get(r.id))).sort((x, y) => Number(y.online) - Number(x.online))
  const pv = await providerFor(c, a.server.short_id)
  return c.json({ items, reachable, ...(pv ? { provider: { id: pv.id, actions: pv.actions.filter(known).map((id) => ({ id, inputs: pv.inputs[id] ?? [] })) } } : {}) })
})

type ListEntry = { uuid: string; name: string; level?: number }

async function readList(a: Access, file: string): Promise<Record<string, unknown>[]> {
  let text: string
  try {
    text = await raw(a.server.node_id, 'GET', `/api/servers/${a.server.uuid}/files/contents`, undefined, { file })
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return []
    if (e instanceof ApiError && (e.status === 502 || e.status === 503)) {
      if (/not (exist|found)|no such file/i.test(e.message)) return []
      throw new ApiError(503, 'node_unreachable', "We couldn't reach the node to read the server's lists. Try again in a minute.")
    }
    throw e
  }
  try {
    const v = JSON.parse(text || '[]')
    return Array.isArray(v) ? v.filter((x) => x && typeof x === 'object') : []
  } catch {
    return []
  }
}

const entry = (x: Record<string, unknown>, level: boolean): ListEntry | null => {
  if (typeof x.name !== 'string' || !x.name) return null
  const e: ListEntry = { uuid: typeof x.uuid === 'string' ? x.uuid : '', name: x.name }
  if (level) e.level = typeof x.level === 'number' ? x.level : 4
  return e
}

players.get('/servers/:id/players/lists', async (c) => {
  const a = await access(c, 'players.read')
  if (gameFor(a).game !== 'minecraft') throw new ApiError(422, 'unsupported', 'Only Minecraft servers have operator and whitelist files.')
  const [ops, whitelist] = await Promise.all([readList(a, 'ops.json'), readList(a, 'whitelist.json')])
  return c.json({ ops: ops.map((x) => entry(x, true)).filter(Boolean), whitelist: whitelist.map((x) => entry(x, false)).filter(Boolean) })
})

players.get('/servers/:id/players/:player', async (c) => {
  const a = await access(c, 'players.read')
  const r = await playerRow(a, c.req.param('player'))
  const notes = await sql`select n.id::text, n.kind, n.body, u.username as by, n.created_at from game_player_notes n left join users u on u.id = n.by_user where n.player_id = ${r.id} order by n.created_at desc limit 200`
  const acts = await sql`select g.id::text, g.action, g.reason, g.detail, g.command, u.username as by, g.created_at from game_actions g left join users u on u.id = g.by_user where g.player_id = ${r.id} order by g.created_at desc limit 50`
  const bans = await sql`select b.id::text, b.identifier, b.name, b.reason, u.username as by, b.created_at, b.expires_at, b.lifted_at from game_bans b left join users u on u.id = b.by_user where b.player_id = ${r.id} order by b.created_at desc limit 50`
  return c.json({
    ...out(r),
    notes: notes.map((n: any) => ({ id: n.id, kind: n.kind, body: n.body, by: n.by, at: iso(n.created_at) })),
    actions: acts.map((x: any) => ({ id: x.id, action: x.action, reason: x.reason, detail: x.detail, command: x.command, by: x.by, at: iso(x.created_at) })),
    bans: bans.map((b: any) => ({ id: b.id, identifier: b.identifier, name: b.name, reason: b.reason, by: b.by, at: iso(b.created_at), until: iso(b.expires_at), liftedAt: iso(b.lifted_at) })),
  })
})

players.put('/servers/:id/players/:player/watch', async (c) => {
  const a = await access(c, 'players.notes')
  const r = await playerRow(a, c.req.param('player'))
  const b = await body(c)
  const watched = bool(b.watched, 'watched')
  await sql`update game_players set watched = ${watched} where id = ${r.id}`
  await log(a, watched ? 'player.watch' : 'player.unwatch', r.name)
  return c.json(out({ ...r, watched }))
})

players.post('/servers/:id/players/:player/notes', async (c) => {
  const a = await access(c, 'players.notes')
  const r = await playerRow(a, c.req.param('player'))
  const b = await body(c)
  const kind = b.kind === undefined ? 'note' : str(b.kind, 'kind')
  if (!['note', 'warning', 'watch'].includes(kind)) throw bad('kind must be note, warning or watch.', 'kind')
  const text = str(b.body, 'body', { max: 1000 })
  const note = await sql.begin(async (tx) => {
    const [n] = await tx`insert into game_player_notes (server_id, player_id, kind, body, by_user) values (${a.server.id}, ${r.id}, ${kind}, ${text}, ${a.user.id}) returning id::text, created_at`
    if (kind === 'watch') await tx`update game_players set watched = true where id = ${r.id}`
    await tx`insert into game_actions (server_id, player_id, action, by_user, detail) values (${a.server.id}, ${r.id}, 'note', ${a.user.id}, ${{ kind, body: text }})`
    return n
  })
  return c.json({ id: note.id, kind, body: text, by: a.user.username, at: iso(note.created_at) }, 201)
})

players.delete('/servers/:id/players/:player/notes/:note', async (c) => {
  const a = await access(c, 'players.notes')
  const r = await playerRow(a, c.req.param('player'))
  const id = c.req.param('note')
  if (!/^\d{1,18}$/.test(id)) throw notFound('Note')
  const gone = await sql`delete from game_player_notes where id = ${id} and player_id = ${r.id} and server_id = ${a.server.id} returning id`
  if (!gone.length) throw notFound('Note')
  return c.body(null, 204)
})

function parseTarget(v: unknown): { kind: 'player' | 'place'; id: string } | Where | undefined {
  if (v === undefined || v === null || v === '') return undefined
  if (typeof v === 'object' && !Array.isArray(v)) {
    const o = v as Record<string, unknown>
    if (typeof o.player === 'string') return { kind: 'player', id: o.player }
    if (typeof o.place === 'string') return { kind: 'place', id: o.place }
    if (typeof o.x === 'number' && typeof o.z === 'number') return { x: o.x, z: o.z, ...(typeof o.y === 'number' ? { y: o.y } : {}) }
    throw bad('target is not valid.', 'target')
  }
  if (typeof v !== 'string') throw bad('target is not valid.', 'target')
  const m = v.match(/^(player|place|p|m):(\d{1,18})$/)
  if (m) return { kind: m[1] === 'player' || m[1] === 'p' ? 'player' : 'place', id: m[2]! }
  const n = v.split(',').map((s) => Number(s.trim()))
  if ((n.length === 2 || n.length === 3) && n.every((x) => Number.isFinite(x))) return n.length === 2 ? { x: n[0]!, z: n[1]! } : { x: n[0]!, y: n[1]!, z: n[2]! }
  throw bad('target is not valid.', 'target')
}

async function resolveWhere(a: Access, t: ReturnType<typeof parseTarget>, live: Map<string, Online>): Promise<Where | undefined> {
  if (!t) return undefined
  if ('kind' in t) {
    if (t.kind === 'place') {
      const [pl] = await sql`select x, z from map_places where id = ${t.id} and server_id = ${a.server.id}`
      if (!pl) throw notFound('Place')
      return { x: pl.x, z: pl.z }
    }
    const r = await playerRow(a, t.id)
    return { player: cmdPlayer(r, live.get(r.id)) }
  }
  return t
}

const known = (action: string) => (knownActions as string[]).includes(action)

const targetOf = (p: CmdPlayer): ProviderTarget => ({ name: p.name, gameId: p.gameId, identifiers: p.identifiers })

const whereOf = (w: Where): ProviderWhere => ('player' in w ? { player: targetOf(w.player) } : w)

async function readInputs(a: Access, pv: Provider, action: string, raw: unknown, live: Map<string, Online>) {
  const fields = pv.inputs[action] ?? []
  if (raw !== undefined && raw !== null && (typeof raw !== 'object' || Array.isArray(raw))) throw bad('inputs must be an object.', 'inputs')
  const given = (raw ?? {}) as Record<string, unknown>
  for (const k of Object.keys(given)) if (!fields.some((f) => f.key === k)) throw bad(`${k} is not something ${action} asks for.`, `inputs.${k}`)
  const out: Record<string, ActionValue> = {}
  const shown: Record<string, unknown> = {}
  for (const f of fields) {
    const v = given[f.key]
    const at = `inputs.${f.key}`
    if (v === undefined || v === null || v === '') {
      if (f.required) throw bad(`${f.label} is required.`, at)
      continue
    }
    shown[f.key] = v
    if (f.type === 'text') out[f.key] = clean(str(v, at, { max: 256 }))
    else if (f.type === 'toggle') out[f.key] = bool(v, at)
    else if (f.type === 'number') {
      if (typeof v !== 'number' || !Number.isFinite(v) || (f.min !== undefined && v < f.min) || (f.max !== undefined && v > f.max)) throw bad(`${f.label} must be a number${f.min !== undefined ? ` from ${f.min}` : ''}${f.max !== undefined ? ` up to ${f.max}` : ''}.`, at)
      out[f.key] = v
    } else if (f.type === 'select') {
      if (!f.options?.some((o) => o.value === v)) throw bad(`${f.label} must be one of its choices.`, at)
      out[f.key] = v as string
    } else if (f.type === 'player') {
      const r = await playerRow(a, typeof v === 'string' ? v.replace(/^(player|p):/, '') : undefined)
      out[f.key] = targetOf(cmdPlayer(r, live.get(r.id)))
    } else out[f.key] = whereOf((await resolveWhere(a, parseTarget(v), live))!)
  }
  return { inputs: out, shown }
}

players.post('/servers/:id/players/:player/actions', async (c) => {
  const a = await access(c, 'players.read')
  const b = await body(c)
  const action = typeof b.action === 'string' ? b.action : ''
  allow(c, a, permFor(action))
  if (!action) throw bad('action is required.', 'action')
  if (action === 'note') throw bad('Add notes with the notes endpoint.', 'action')
  const pv = await providerFor(c, a.server.short_id)
  const viaProvider = !!pv && pv.actions.includes(action)
  if (viaProvider && !known(action)) throw new ApiError(422, 'unsupported', `The panel has no player action called ${action}.`)
  const g = viaProvider ? null : gameFor(a)
  const r = await playerRow(a, c.req.param('player'))
  const reason = b.reason === undefined ? '' : str(b.reason, 'reason', { optional: true, max: 256 })
  const text = b.text === undefined ? '' : str(b.text, 'text', { optional: true, max: 256 })
  const duration = b.duration === undefined || b.duration === null ? 0 : int(b.duration, 'duration', { min: 0, max: 525600 })
  const target = parseTarget(b.target)
  const needLive = viaProvider || g?.game === 'fivem' || (target && 'kind' in target && target.kind === 'player')
  const live = needLive ? (await sync(a, c)).live : new Map<string, Online>()
  const p = cmdPlayer(r, live.get(r.id))
  let command: string
  const detail: Record<string, unknown> = {}
  if (viaProvider) {
    const where = await resolveWhere(a, target, live)
    const { inputs, shown } = await readInputs(a, pv!, action, b.inputs, live)
    if (Object.keys(shown).length) detail.inputs = shown
    command = (await providerAction(pv!, c.get('auth')!, a.server.short_id, { action, player: targetOf(p), ...(reason ? { reason: clean(reason) } : {}), ...(text ? { text: clean(text) } : {}), ...(duration ? { duration } : {}), ...(where ? { target: whereOf(where) } : {}), ...(Object.keys(inputs).length ? { inputs } : {}) })).command
  } else {
    const where = await resolveWhere(a, target, live)
    command = playerCommand(g!, action, p, { reason, text, duration, where })
    await send(a, [command])
  }
  if (text) detail.text = clean(text)
  if (duration) detail.duration = duration
  if (target) detail.target = b.target
  const entry = await sql.begin(async (tx) => {
    const [e] = await tx`insert into game_actions (server_id, player_id, action, by_user, reason, detail, command) values (${a.server.id}, ${r.id}, ${action}, ${a.user.id}, ${reason || null}, ${detail}, ${command}) returning id::text, created_at`
    if (action === 'ban') {
      await tx`insert into game_bans (server_id, player_id, identifier, name, reason, by_user, expires_at) values (${a.server.id}, ${r.id}, ${g ? banIdentifier(g, p) : r.game_id}, ${r.name}, ${reason}, ${a.user.id}, ${duration ? new Date(Date.now() + duration * 60_000) : null})`
    }
    if (action === 'unban') await tx`update game_bans set lifted_at = now(), lifted_by = ${a.user.id} where server_id = ${a.server.id} and lifted_at is null and (player_id = ${r.id} or identifier = ${r.game_id} or identifier = ${r.name})`
    if (action === 'warn' && reason) await tx`insert into game_player_notes (server_id, player_id, kind, body, by_user) values (${a.server.id}, ${r.id}, 'warning', ${reason}, ${a.user.id})`
    return e
  })
  await log(a, `player.${action}`, r.name, { reason: reason || undefined, duration: duration || undefined })
  return c.json({ id: entry.id, action, player: { id: r.id, name: r.name }, by: a.user.username, reason: reason || null, detail, command, at: iso(entry.created_at) }, 201)
})

const banOut = (b: any) => ({ id: b.id, playerId: b.player_id ?? null, identifier: b.identifier, name: b.name, reason: b.reason, by: b.by, at: iso(b.created_at), until: iso(b.expires_at) })

players.get('/servers/:id/bans', async (c) => {
  const a = await access(c, 'players.read')
  const all = c.req.query('all') === '1' || c.req.query('all') === 'true'
  const rows = await sql`
    select b.id::text, b.player_id::text, b.identifier, b.name, b.reason, u.username as by, b.created_at, b.expires_at, b.lifted_at
    from game_bans b left join users u on u.id = b.by_user
    where b.server_id = ${a.server.id} and (${all} or (b.lifted_at is null and (b.expires_at is null or b.expires_at > now())))
    order by b.created_at desc limit 500`
  return c.json(rows.map((b: any) => (all ? { ...banOut(b), liftedAt: iso(b.lifted_at) } : banOut(b))))
})

players.post('/servers/:id/bans', async (c) => {
  const a = await access(c, 'players.ban')
  const g = gameFor(a)
  const b = await body(c)
  const identifier = str(b.identifier, 'identifier', { max: 80 })
  const name = b.name === undefined ? '' : str(b.name, 'name', { optional: true, max: 64 })
  const reason = b.reason === undefined ? '' : str(b.reason, 'reason', { optional: true, max: 256 })
  const duration = b.duration === undefined || b.duration === null ? 0 : int(b.duration, 'duration', { min: 0, max: 525600 })
  const [dupe] = await sql`select 1 from game_bans where server_id = ${a.server.id} and identifier = ${identifier} and lifted_at is null and (expires_at is null or expires_at > now())`
  if (dupe) throw conflict('That ID is already banned.')
  const command = banIdCommand(g, identifier, name || identifier, reason, duration)
  await send(a, [command])
  const [p] = await sql`select id::text from game_players where server_id = ${a.server.id} and (game_id = ${identifier} or name = ${identifier} or ${identifier} in (select value from jsonb_each_text(identifiers))) limit 1`
  const ban = await sql.begin(async (tx) => {
    const [row] = await tx`insert into game_bans (server_id, player_id, identifier, name, reason, by_user, expires_at) values (${a.server.id}, ${p?.id ?? null}, ${identifier}, ${name || identifier}, ${reason}, ${a.user.id}, ${duration ? new Date(Date.now() + duration * 60_000) : null}) returning id::text, player_id::text, identifier, name, reason, created_at, expires_at`
    await tx`insert into game_actions (server_id, player_id, action, by_user, reason, detail, command) values (${a.server.id}, ${p?.id ?? null}, 'ban', ${a.user.id}, ${reason || null}, ${{ identifier, name: name || identifier, ...(duration ? { duration } : {}) }}, ${command})`
    return row
  })
  await log(a, 'player.ban', name || identifier, { identifier, duration: duration || undefined })
  return c.json(banOut({ ...ban, by: a.user.username }), 201)
})

players.delete('/servers/:id/bans/:ban', async (c) => {
  const a = await access(c, 'players.ban')
  const pv = await providerFor(c, a.server.short_id)
  const g = pv?.actions.includes('unban') ? null : gameFor(a)
  const id = c.req.param('ban')
  if (!/^\d{1,18}$/.test(id)) throw notFound('Ban')
  const [ban] = await sql`select id::text, player_id::text, identifier, name, lifted_at from game_bans where id = ${id} and server_id = ${a.server.id}`
  if (!ban) throw notFound('Ban')
  if (ban.lifted_at) throw conflict('That ban was already lifted.')
  let command: string
  if (g) {
    command = unbanIdCommand(g, ban.identifier)
    await send(a, [command])
  } else {
    const [p] = ban.player_id ? await sql`select identifiers from game_players where id = ${ban.player_id}` : []
    command = (await providerAction(pv!, c.get('auth')!, a.server.short_id, { action: 'unban', player: { name: ban.name, gameId: ban.identifier, identifiers: p?.identifiers ?? {} } })).command
  }
  await sql.begin(async (tx) => {
    await tx`update game_bans set lifted_at = now(), lifted_by = ${a.user.id} where id = ${id}`
    await tx`insert into game_actions (server_id, player_id, action, by_user, detail, command) values (${a.server.id}, ${ban.player_id}, 'unban', ${a.user.id}, ${{ identifier: ban.identifier, name: ban.name }}, ${command})`
  })
  await log(a, 'player.unban', ban.name, { identifier: ban.identifier })
  return c.body(null, 204)
})

players.get('/servers/:id/moderation', async (c) => {
  const a = await access(c, 'players.read')
  const action = c.req.query('action') ?? ''
  const before = c.req.query('before') ?? ''
  if (before && !/^\d{1,18}$/.test(before)) throw bad('before must be an id.', 'before')
  const limit = c.req.query('limit') ? int(c.req.query('limit'), 'limit', { min: 1, max: 200 }) : 50
  const rows = await sql`
    select g.id::text, g.action, g.reason, g.detail, g.command, g.created_at, u.username as by, p.id::text as player_id, p.name as player_name
    from game_actions g left join users u on u.id = g.by_user left join game_players p on p.id = g.player_id
    where g.server_id = ${a.server.id}
      and (${action === ''} or g.action = ${action})
      and (${before === ''} or g.id < ${before || '0'}::bigint)
    order by g.id desc limit ${limit}`
  const items = rows.map((r: any) => ({ id: r.id, action: r.action, player: r.player_id ? { id: r.player_id, name: r.player_name } : r.detail?.name ? { id: null, name: r.detail.name } : null, by: r.by, reason: r.reason, detail: r.detail, command: r.command, at: iso(r.created_at) }))
  return c.json({ items, next: items.length === limit ? items[items.length - 1]!.id : null })
})

const broadcastOut = (r: any) => ({ id: r.id, message: r.message, everyMins: r.every_mins, enabled: r.enabled })

players.get('/servers/:id/broadcasts', async (c) => {
  const a = await access(c, 'players.read')
  const rows = await sql`select id::text, message, every_mins, enabled from broadcasts where server_id = ${a.server.id} order by broadcasts.id`
  return c.json(rows.map(broadcastOut))
})

players.put('/servers/:id/broadcasts', async (c) => {
  const a = await access(c, 'players.message')
  const b = await body(c)
  if (!Array.isArray(b.broadcasts)) throw bad('broadcasts must be a list.', 'broadcasts')
  if (b.broadcasts.length > 20) throw bad('You can have up to 20 timed messages.', 'broadcasts')
  const list = (b.broadcasts as unknown[]).map((x, i) => {
    if (!x || typeof x !== 'object') throw bad(`Message ${i + 1} is not valid.`, 'broadcasts')
    const o = x as Record<string, unknown>
    const message = clean(str(o.message, 'message', { max: 256 }))
    if (!message) throw bad('message is required.', 'message')
    return { message, every: int(o.everyMins, 'everyMins', { min: 1, max: 10080 }), enabled: o.enabled === undefined ? true : bool(o.enabled, 'enabled') }
  })
  const rows = await sql.begin(async (tx) => {
    const old = await tx`delete from broadcasts where server_id = ${a.server.id} returning message, every_mins, enabled, last_sent_at`
    const lastOf = (x: { message: string; every: number }) => old.find((o: { message: string; every_mins: number; enabled: boolean }) => o.enabled && o.message === x.message && o.every_mins === x.every)?.last_sent_at ?? new Date()
    const made = []
    for (const x of list) made.push((await tx`insert into broadcasts (server_id, message, every_mins, enabled, last_sent_at) values (${a.server.id}, ${x.message}, ${x.every}, ${x.enabled}, ${lastOf(x)}) returning id::text, message, every_mins, enabled`)[0])
    return made
  })
  await log(a, 'broadcasts.update', '', { count: list.length })
  return c.json(rows.map(broadcastOut))
})

players.post('/servers/:id/say', async (c) => {
  const a = await access(c, 'players.message')
  const b = await body(c)
  const text = str(b.text ?? b.message, 'text', { max: 256 })
  const command = sayCommand(adminGame(a.server.game, a.server.software), text)
  await send(a, [command])
  await sql`insert into game_actions (server_id, action, by_user, detail, command) values (${a.server.id}, 'message', ${a.user.id}, ${{ text: clean(text) }}, ${command})`
  await log(a, 'player.say', '', { text: clean(text) })
  return c.json({ command }, 201)
})

const placeOut = (p: any) => ({ id: p.id, world: p.world, name: p.name, x: p.x, z: p.z, kind: p.kind })

players.get('/servers/:id/map', async (c) => {
  const a = await access(c, 'map.read')
  const world = c.req.query('world') ?? ''
  const { live, reachable } = await sync(a, c)
  const ids = [...live.keys()]
  const rows: { id: string; name: string }[] = ids.length ? await sql`select id::text, name from game_players where id = any(${ids}::bigint[])` : []
  const people = rows
    .map((r) => ({ r, o: live.get(r.id)! }))
    .filter(({ o }) => typeof o.x === 'number' && typeof o.z === 'number' && (!world || (o.world ?? 'overworld') === world))
    .map(({ r, o }) => ({ id: r.id, name: r.name, x: o.x, y: typeof o.y === 'number' ? o.y : null, z: o.z, world: o.world ?? 'overworld' }))
  const places = await sql`select id::text, world, name, x, z, kind from map_places where server_id = ${a.server.id} and (${world === ''} or world = ${world}) order by world, name`
  return c.json({ players: people, places: places.map(placeOut), online: live.size, reachable })
})

players.put('/servers/:id/map/places', async (c) => {
  const a = await access(c, 'map.edit')
  const b = await body(c)
  const world = b.world === undefined ? 'overworld' : str(b.world, 'world', { max: 64 })
  if (!/^[A-Za-z0-9_\-:. ]+$/.test(world)) throw bad('world has characters we do not allow.', 'world')
  if (!Array.isArray(b.places)) throw bad('places must be a list.', 'places')
  if (b.places.length > 200) throw bad('A world can have up to 200 places.', 'places')
  const list = (b.places as unknown[]).map((x, i) => {
    if (!x || typeof x !== 'object') throw bad(`Place ${i + 1} is not valid.`, 'places')
    const o = x as Record<string, unknown>
    const num = (v: unknown, f: string) => {
      if (typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > 1e7) throw bad(`${f} must be a number.`, f)
      return v
    }
    const kind = o.kind === undefined ? 'place' : str(o.kind, 'kind', { max: 24 })
    if (!/^[a-z_]+$/.test(kind)) throw bad('kind must be a plain word.', 'kind')
    return { name: str(o.name, 'name', { max: 64 }), x: num(o.x, 'x'), z: num(o.z, 'z'), kind }
  })
  const rows = await sql.begin(async (tx) => {
    await tx`delete from map_places where server_id = ${a.server.id} and world = ${world}`
    const made = []
    for (const p of list) made.push((await tx`insert into map_places (server_id, world, name, x, z, kind) values (${a.server.id}, ${world}, ${p.name}, ${p.x}, ${p.z}, ${p.kind}) returning id::text, world, name, x, z, kind`)[0])
    return made
  })
  await log(a, 'map.places', world, { count: list.length })
  return c.json(rows.map(placeOut))
})
