import { describe, expect, test } from 'bun:test'
import { adminGame, banIdCommand, clean, permFor, playerCommand, sayCommand } from '../src/lib/gamecmd'
import { sql } from '../src/lib/db'
import { ApiError } from '../src/lib/http'
import { api, calls, reply, signIn, user, world } from './helpers'

const mc = adminGame('minecraft', 'paper')!
const rust = adminGame('rust', 'oxide')!
const fivem = adminGame('fivem', 'txadmin')!
const plain = adminGame('fivem', 'fxserver')!
const gmod = adminGame('gmod', 'darkrp')!

const steve = { name: 'Steve', gameId: '069a79f4-44e9-4726-a5be-fca90e38aaf5', identifiers: {} }

async function member(serverId: string, permissions: string[]) {
  const u = await user()
  await sql`insert into server_members (server_id, user_id, permissions) values (${serverId}, ${u.id}, ${permissions})`
  return signIn(u.id)
}

async function seen(serverId: string, name: string, gameId = name, identifiers: Record<string, string> = {}) {
  const [p] = await sql`insert into game_players (server_id, game_id, name, identifiers) values (${serverId}, ${gameId}, ${name}, ${identifiers}) returning id::text`
  return p.id as string
}

const commands = () => calls.filter((c) => c.path.endsWith('/commands')).flatMap((c) => (c.body as { commands: string[] }).commands)

describe('command builders', () => {
  test('minecraft shapes', () => {
    expect(playerCommand(mc, 'message', steve, { text: 'hi there' })).toBe('tell Steve hi there')
    expect(playerCommand(mc, 'kick', steve, { reason: 'afk' })).toBe('kick Steve afk')
    expect(playerCommand(mc, 'kick', steve, {})).toBe('kick Steve')
    expect(playerCommand(mc, 'ban', steve, { reason: 'grief' })).toBe('ban Steve grief')
    expect(playerCommand(mc, 'unban', steve)).toBe('pardon Steve')
    expect(playerCommand(mc, 'teleport', steve, { where: { x: 10.4, z: -20 } })).toBe('tp Steve 10 80 -20')
    expect(playerCommand(mc, 'teleport', steve, { where: { player: { name: 'Alex', gameId: 'Alex', identifiers: {} } } })).toBe('tp Steve Alex')
    expect(playerCommand(mc, 'heal', steve)).toBe('effect give Steve minecraft:instant_health 1 10')
  })

  test('rust, fivem and gmod shapes', () => {
    const p = { name: 'Gravel', gameId: '76561198000000001', identifiers: {} }
    expect(playerCommand(rust, 'ban', p, { reason: 'esp', duration: 1440 })).toBe('banid 76561198000000001 "Gravel" "esp" 24')
    expect(playerCommand(rust, 'ban', p, { reason: 'esp' })).toBe('banid 76561198000000001 "Gravel" "esp" -1')
    expect(playerCommand(rust, 'ban', { ...p, gameId: 'Gravel' }, { reason: 'esp' })).toBe('ban "Gravel" "esp"')
    expect(playerCommand(rust, 'teleport', p, { where: { x: 1, z: 2 } })).toBe('teleportpos "1,60,2" "Gravel"')
    expect(playerCommand(rust, 'strip', p)).toBe('inventory.clear "Gravel"')
    const f = { name: 'Tony', gameId: 'Tony', identifiers: { license: 'license:abc123', net: '7' } }
    expect(playerCommand(fivem, 'kick', f, { reason: 'rdm' })).toBe('txaKickID 7 "rdm"')
    expect(playerCommand(fivem, 'ban', f, { reason: 'rdm', duration: 360 })).toBe('txaBan license:abc123 6h "rdm"')
    expect(playerCommand(fivem, 'message', f, { text: 'hello' })).toBe('txaSendDM 7 "hello"')
    expect(playerCommand(plain, 'kick', f, { reason: 'x' })).toBe('clientkick 7 "x"')
    const g = { name: 'Hobo Joe', gameId: 'Hobo Joe', identifiers: { steamid: 'STEAM_0:1:1234' } }
    expect(playerCommand(gmod, 'ban', g, { reason: 'prop spam', duration: 60 })).toBe('ulx banid STEAM_0:1:1234 60 "prop spam"')
    expect(playerCommand(gmod, 'slay', g)).toBe('ulx slay "Hobo Joe"')
    expect(playerCommand(gmod, 'teleport', g, { where: { player: { name: 'Mayor', gameId: 'Mayor', identifiers: {} } } })).toBe('ulx send "Hobo Joe" "Mayor"')
  })

  test('refuses what a game cannot do', () => {
    expect(() => playerCommand(mc, 'mute', steve)).toThrow("Minecraft can't mute players")
    expect(() => playerCommand(mc, 'strip', steve)).toThrow()
    expect(() => playerCommand(gmod, 'heal', steve)).toThrow()
    expect(() => playerCommand(plain, 'ban', { ...steve, identifiers: { net: '1' } })).toThrow('Plain FXServer')
    expect(() => playerCommand(fivem, 'kick', { name: 'x', gameId: 'x', identifiers: {} })).toThrow('online')
    expect(() => playerCommand(gmod, 'teleport', steve, { where: { x: 1, z: 1 } })).toThrow()
    expect(() => playerCommand(rust, 'unban', { name: 'nobody', gameId: 'nobody', identifiers: {} })).toThrow('SteamID')
  })

  test('user text cannot start a second command', () => {
    const p = { name: 'Gravel', gameId: '76561198000000001', identifiers: {} }
    const cmd = playerCommand(rust, 'kick', p, { reason: 'bye"; quit; say "x\nquit' })
    expect(cmd).toBe('kick "Gravel" "bye quit say x quit"')
    expect(cmd.includes('\n')).toBe(false)
    expect(playerCommand(mc, 'message', steve, { text: 'hi\nop Steve' })).toBe('tell Steve hi op Steve')
    expect(playerCommand(gmod, 'kick', { name: 'a" ; ulx god "b', gameId: 'q', identifiers: {} }, {})).toBe('ulx kick "a ulx god b" ""')
    expect(() => playerCommand(mc, 'kick', { name: 'Steve\nop me', gameId: 'x', identifiers: {} })).toThrow("can't be used")
    expect(() => banIdCommand(rust, '7656 ; quit', 'x', '', 0)).toThrow()
    expect(sayCommand(fivem, 'restart "now"\r\nquit')).toBe('txaBroadcast "restart now quit"')
    expect(clean('a\u2028b')).toBe('a b')
  })

  test('permission per action', () => {
    expect(permFor('message')).toBe('players.message')
    expect(permFor('mute')).toBe('players.message')
    expect(permFor('kick')).toBe('players.kick')
    expect(permFor('ban')).toBe('players.ban')
    expect(permFor('unban')).toBe('players.ban')
    expect(permFor('teleport')).toBe('map.teleport')
    expect(permFor('heal')).toBe('players.in-game')
    expect(permFor('op')).toBe('players.in-game')
    expect(permFor('whitelist_add')).toBe('players.ban')
    expect(permFor('nope')).toBe('players.read')
  })
})

describe('players', () => {
  test('lists online players from the query and remembers them', async () => {
    const w = await world()
    reply('POST /api/servers/.*/query', { online: true, players: 1, list: [{ name: 'Steve', id: steve.gameId, time: 120, ping: 30 }] })
    const r = await api('GET', `/servers/${w.server.short_id}/players`, { cookie: w.cookie })
    expect(r.status).toBe(200)
    expect(r.data.items).toHaveLength(1)
    expect(r.data.items[0]).toMatchObject({ name: 'Steve', gameId: steve.gameId, online: true, ping: 30, sessionSecs: 120, banned: false, identifiers: { uuid: steve.gameId } })
    const q = calls.find((c) => c.path.endsWith('/query'))!
    expect(q.body).toEqual({ protocol: 'minecraft', port: 25565 })
    reply('POST /api/servers/.*/query', { online: true, list: [] })
    expect((await api('GET', `/servers/${w.server.short_id}/players`, { cookie: w.cookie })).data.items).toHaveLength(0)
    const all = await api('GET', `/servers/${w.server.short_id}/players?scope=all&q=ste`, { cookie: w.cookie })
    expect(all.data.items).toHaveLength(1)
    expect(all.data.items[0].online).toBe(false)
    expect((await api('GET', `/servers/${w.server.short_id}/players?scope=all&q=zzz`, { cookie: w.cookie })).data.items).toHaveLength(0)
  })

  test('an offline node still lists known players', async () => {
    const w = await world()
    await seen(w.server.id, 'Alex')
    reply('POST /api/servers/.*/query', () => {
      throw new ApiError(503, 'node_offline', 'down')
    })
    const r = await api('GET', `/servers/${w.server.short_id}/players?scope=all`, { cookie: w.cookie })
    expect(r.status).toBe(200)
    expect(r.data.reachable).toBe(false)
    expect(r.data.items[0].name).toBe('Alex')
  })

  test('actions check the right permission', async () => {
    const w = await world()
    const id = await seen(w.server.id, 'Steve')
    const talker = await member(w.server.id, ['players.read', 'players.message'])
    const path = `/servers/${w.server.short_id}/players/${id}/actions`
    expect((await api('POST', path, { cookie: talker, body: { action: 'message', text: 'hi' } })).status).toBe(201)
    expect((await api('POST', path, { cookie: talker, body: { action: 'kick' } })).status).toBe(403)
    expect((await api('POST', path, { cookie: talker, body: { action: 'ban' } })).status).toBe(403)
    expect((await api('POST', path, { cookie: talker, body: { action: 'teleport', target: '1,2' } })).status).toBe(403)
    expect((await api('POST', path, { cookie: talker, body: { action: 'heal' } })).status).toBe(403)
    const kicker = await member(w.server.id, ['players.read', 'players.kick'])
    expect((await api('POST', path, { cookie: kicker, body: { action: 'kick', reason: 'afk' } })).status).toBe(201)
    expect((await api('POST', path, { cookie: kicker, body: { action: 'message', text: 'x' } })).status).toBe(403)
    const tp = await member(w.server.id, ['players.read', 'map.teleport'])
    expect((await api('POST', path, { cookie: tp, body: { action: 'teleport', target: { x: 5, z: 6 } } })).status).toBe(201)
    expect(commands()).toEqual(['tell Steve hi', 'kick Steve afk', 'tp Steve 5 80 6'])
    const noRead = await member(w.server.id, ['players.kick'])
    expect((await api('POST', path, { cookie: noRead, body: { action: 'kick' } })).status).toBe(403)
    const stranger = await signIn((await user()).id)
    expect((await api('POST', path, { cookie: stranger, body: { action: 'bogus' } })).status).toBe(404)
    expect((await api('POST', path, { cookie: stranger, body: {} })).status).toBe(404)
  })

  test('minecraft op, deop and whitelist actions', async () => {
    const w = await world()
    const id = await seen(w.server.id, 'Steve')
    const path = `/servers/${w.server.short_id}/players/${id}/actions`
    for (const action of ['op', 'deop', 'whitelist_add', 'whitelist_remove']) expect((await api('POST', path, { cookie: w.cookie, body: { action } })).status).toBe(201)
    expect(commands()).toEqual(['op Steve', 'deop Steve', 'whitelist add Steve', 'whitelist remove Steve'])
    expect((await sql`select action from game_actions order by id`).map((r: { action: string }) => r.action)).toEqual(['op', 'deop', 'whitelist_add', 'whitelist_remove'])
    const banner = await member(w.server.id, ['players.read', 'players.ban'])
    expect((await api('POST', path, { cookie: banner, body: { action: 'whitelist_add' } })).status).toBe(201)
    expect((await api('POST', path, { cookie: banner, body: { action: 'op' } })).status).toBe(403)
    expect(() => playerCommand(rust, 'op', { name: 'x', gameId: '76561198000000001', identifiers: {} })).toThrow()
    expect(() => playerCommand(gmod, 'whitelist_add', { name: 'x', gameId: 'STEAM_0:1:1', identifiers: {} })).toThrow()
  })

  test('operator and whitelist lists come from the server files', async () => {
    const w = await world()
    reply('GET /api/servers/.*/files/contents', (c: { query?: Record<string, string> }) =>
      c.query?.file === 'ops.json' ? JSON.stringify([{ uuid: steve.gameId, name: 'Steve', level: 4, bypassesPlayerLimit: false }, { uuid: 'x', name: 'Alex' }]) : JSON.stringify([{ uuid: 'y', name: 'Notch' }, { nope: true }]),
    )
    const r = await api('GET', `/servers/${w.server.short_id}/players/lists`, { cookie: w.cookie })
    expect(r.status).toBe(200)
    expect(r.data).toEqual({ ops: [{ uuid: steve.gameId, name: 'Steve', level: 4 }, { uuid: 'x', name: 'Alex', level: 4 }], whitelist: [{ uuid: 'y', name: 'Notch' }] })
    reply('GET /api/servers/.*/files/contents', () => {
      throw new ApiError(404, 'daemon_error', 'file not found')
    })
    expect((await api('GET', `/servers/${w.server.short_id}/players/lists`, { cookie: w.cookie })).data).toEqual({ ops: [], whitelist: [] })
    reply('GET /api/servers/.*/files/contents', () => {
      throw new ApiError(503, 'node_offline', 'The node is not answering right now.')
    })
    const down = await api('GET', `/servers/${w.server.short_id}/players/lists`, { cookie: w.cookie })
    expect(down.status).toBe(503)
    expect(down.data.error.code).toBe('node_unreachable')
    const nobody = await member(w.server.id, ['players.message'])
    expect((await api('GET', `/servers/${w.server.short_id}/players/lists`, { cookie: nobody })).status).toBe(403)
    await sql`update servers set game = 'rust', software = 'oxide' where id = ${w.server.id}`
    expect((await api('GET', `/servers/${w.server.short_id}/players/lists`, { cookie: w.cookie })).status).toBe(422)
  })

  test('unsupported actions are 422 and send nothing', async () => {
    const w = await world()
    const id = await seen(w.server.id, 'Steve')
    const r = await api('POST', `/servers/${w.server.short_id}/players/${id}/actions`, { cookie: w.cookie, body: { action: 'mute' } })
    expect(r.status).toBe(422)
    expect(commands()).toEqual([])
    expect((await api('POST', `/servers/${w.server.short_id}/players/${id}/actions`, { cookie: w.cookie, body: { action: 'nope' } })).status).toBe(422)
  })

  test('ban records a ban and an action, unban lifts it', async () => {
    const w = await world()
    const id = await seen(w.server.id, 'Steve')
    const r = await api('POST', `/servers/${w.server.short_id}/players/${id}/actions`, { cookie: w.cookie, body: { action: 'ban', reason: 'x-ray', duration: 1440 } })
    expect(r.status).toBe(201)
    expect(r.data.command).toBe('ban Steve x-ray')
    const bans = await api('GET', `/servers/${w.server.short_id}/bans`, { cookie: w.cookie })
    expect(bans.data).toHaveLength(1)
    expect(bans.data[0]).toMatchObject({ playerId: id, identifier: 'Steve', reason: 'x-ray', by: 'owner' })
    expect(bans.data[0].until).not.toBeNull()
    const p = await api('GET', `/servers/${w.server.short_id}/players/${id}`, { cookie: w.cookie })
    expect(p.data.banned).toBe(true)
    expect(typeof p.data.firstSeen).toBe('string')
    expect(typeof p.data.lastSeen).toBe('string')
    expect(p.data.actions[0].action).toBe('ban')
    await api('POST', `/servers/${w.server.short_id}/players/${id}/actions`, { cookie: w.cookie, body: { action: 'unban' } })
    expect((await api('GET', `/servers/${w.server.short_id}/bans`, { cookie: w.cookie })).data).toHaveLength(0)
    expect((await api('GET', `/servers/${w.server.short_id}/bans?all=1`, { cookie: w.cookie })).data[0].liftedAt).not.toBeNull()
    expect(commands()).toEqual(['ban Steve x-ray', 'pardon Steve'])
  })

  test('ban an id that never joined, then lift it', async () => {
    const w = await world()
    await sql`update servers set game = 'rust', software = 'oxide' where id = ${w.server.id}`
    const r = await api('POST', `/servers/${w.server.short_id}/bans`, { cookie: w.cookie, body: { identifier: '76561198000000009', name: 'Cheater', reason: 'aimbot' } })
    expect(r.status).toBe(201)
    expect((await api('POST', `/servers/${w.server.short_id}/bans`, { cookie: w.cookie, body: { identifier: '76561198000000009' } })).status).toBe(409)
    const del = await api('DELETE', `/servers/${w.server.short_id}/bans/${r.data.id}`, { cookie: w.cookie })
    expect(del.status).toBe(204)
    expect((await api('DELETE', `/servers/${w.server.short_id}/bans/${r.data.id}`, { cookie: w.cookie })).status).toBe(409)
    expect(commands()).toEqual(['banid 76561198000000009 "Cheater" "aimbot" -1', 'unban 76561198000000009'])
    const kicker = await member(w.server.id, ['players.read', 'players.kick'])
    expect((await api('POST', `/servers/${w.server.short_id}/bans`, { cookie: kicker, body: { identifier: '76561198000000010' } })).status).toBe(403)
  })

  test('fivem actions use the live server id', async () => {
    const w = await world()
    await sql`update servers set game = 'fivem', software = 'txadmin' where id = ${w.server.id}`
    const id = await seen(w.server.id, 'Tony', 'Tony', { license: 'license:aa11' })
    reply('POST /api/servers/.*/query', { online: true, list: [{ name: 'Tony', id: '14', ping: 40 }] })
    const r = await api('POST', `/servers/${w.server.short_id}/players/${id}/actions`, { cookie: w.cookie, body: { action: 'kick', reason: 'rdm' } })
    expect(r.status).toBe(201)
    expect(commands()).toEqual(['txaKickID 14 "rdm"'])
    reply('POST /api/servers/.*/query', { online: true, list: [] })
    expect((await api('POST', `/servers/${w.server.short_id}/players/${id}/actions`, { cookie: w.cookie, body: { action: 'kick' } })).status).toBe(422)
  })

  test('teleport to a saved place', async () => {
    const w = await world()
    const id = await seen(w.server.id, 'Steve')
    const put = await api('PUT', `/servers/${w.server.short_id}/map/places`, { cookie: w.cookie, body: { world: 'overworld', places: [{ name: 'Spawn', x: 0, z: 0, kind: 'spawn' }, { name: 'Town', x: 120, z: -40 }] } })
    expect(put.status).toBe(200)
    const town = put.data.find((p: { name: string }) => p.name === 'Town')
    await api('POST', `/servers/${w.server.short_id}/players/${id}/actions`, { cookie: w.cookie, body: { action: 'teleport', target: `place:${town.id}` } })
    expect(commands()).toEqual(['tp Steve 120 80 -40'])
    const map = await api('GET', `/servers/${w.server.short_id}/map`, { cookie: w.cookie })
    expect(map.data.places).toHaveLength(2)
    await api('PUT', `/servers/${w.server.short_id}/map/places`, { cookie: w.cookie, body: { world: 'overworld', places: [] } })
    expect((await api('GET', `/servers/${w.server.short_id}/map`, { cookie: w.cookie })).data.places).toHaveLength(0)
  })

  test('saving places needs the right to change them', async () => {
    const w = await world()
    const u = await user()
    await sql`insert into server_members (server_id, user_id, permissions) values (${w.server.id}, ${u.id}, '{map.read}')`
    const cookie = await signIn(u.id)
    const put = () => api('PUT', `/servers/${w.server.short_id}/map/places`, { cookie, body: { places: [] } })
    expect((await put()).status).toBe(403)
    await sql`update server_members set permissions = '{map.read,map.edit}'`
    expect((await put()).status).toBe(200)
  })

  test('map shows positions when the query has them', async () => {
    const w = await world()
    reply('POST /api/servers/.*/query', { online: true, list: [{ name: 'Steve', id: steve.gameId, x: 10, z: 20 }, { name: 'Alex' }] })
    const r = await api('GET', `/servers/${w.server.short_id}/map`, { cookie: w.cookie })
    expect(r.data.players).toEqual([{ id: expect.any(String), name: 'Steve', x: 10, y: null, z: 20, world: 'overworld' }])
    expect(r.data.online).toBe(2)
  })

  test('notes and watch', async () => {
    const w = await world()
    const id = await seen(w.server.id, 'Steve')
    const base = `/servers/${w.server.short_id}/players/${id}`
    const n = await api('POST', `${base}/notes`, { cookie: w.cookie, body: { kind: 'watch', body: 'Odd recoil' } })
    expect(n.status).toBe(201)
    expect(n.data).toMatchObject({ kind: 'watch', body: 'Odd recoil', by: 'owner' })
    let p = await api('GET', base, { cookie: w.cookie })
    expect(p.data.watched).toBe(true)
    expect(p.data.notes).toHaveLength(1)
    expect((await api('PUT', `${base}/watch`, { cookie: w.cookie, body: { watched: false } })).data.watched).toBe(false)
    expect((await api('DELETE', `${base}/notes/${n.data.id}`, { cookie: w.cookie })).status).toBe(204)
    expect((await api('DELETE', `${base}/notes/${n.data.id}`, { cookie: w.cookie })).status).toBe(404)
    expect((await api('POST', `${base}/notes`, { cookie: w.cookie, body: { kind: 'nope', body: 'x' } })).status).toBe(422)
    const reader = await member(w.server.id, ['players.read'])
    expect((await api('POST', `${base}/notes`, { cookie: reader, body: { body: 'x' } })).status).toBe(403)
  })

  test('moderation log pages newest first and filters', async () => {
    const w = await world()
    const id = await seen(w.server.id, 'Steve')
    for (const t of ['a', 'b', 'c']) await api('POST', `/servers/${w.server.short_id}/players/${id}/actions`, { cookie: w.cookie, body: { action: 'message', text: t } })
    await api('POST', `/servers/${w.server.short_id}/players/${id}/actions`, { cookie: w.cookie, body: { action: 'kick' } })
    const first = await api('GET', `/servers/${w.server.short_id}/moderation?limit=2`, { cookie: w.cookie })
    expect(first.data.items.map((x: { action: string }) => x.action)).toEqual(['kick', 'message'])
    expect(first.data.next).not.toBeNull()
    const second = await api('GET', `/servers/${w.server.short_id}/moderation?limit=2&before=${first.data.next}`, { cookie: w.cookie })
    expect(second.data.items.map((x: { detail: { text: string } }) => x.detail.text)).toEqual(['b', 'a'])
    const kicks = await api('GET', `/servers/${w.server.short_id}/moderation?action=kick`, { cookie: w.cookie })
    expect(kicks.data.items).toHaveLength(1)
    expect(kicks.data.items[0].player.name).toBe('Steve')
  })

  test('broadcasts replace the list and say sends now', async () => {
    const w = await world()
    const path = `/servers/${w.server.short_id}/broadcasts`
    const put = await api('PUT', path, { cookie: w.cookie, body: { broadcasts: [{ message: 'Join our Discord', everyMins: 30 }, { message: 'Wipe Thursday', everyMins: 60, enabled: false }] } })
    expect(put.status).toBe(200)
    expect(put.data).toHaveLength(2)
    expect((await api('GET', path, { cookie: w.cookie })).data[1]).toMatchObject({ message: 'Wipe Thursday', everyMins: 60, enabled: false })
    expect((await api('PUT', path, { cookie: w.cookie, body: { broadcasts: [{ message: 'x', everyMins: 0 }] } })).status).toBe(422)
    expect((await api('PUT', path, { cookie: w.cookie, body: { broadcasts: [{ message: 'x'.repeat(257), everyMins: 5 }] } })).status).toBe(422)
    await api('PUT', path, { cookie: w.cookie, body: { broadcasts: [] } })
    expect((await api('GET', path, { cookie: w.cookie })).data).toEqual([])
    const say = await api('POST', `/servers/${w.server.short_id}/say`, { cookie: w.cookie, body: { text: 'Restart in 5\nstop' } })
    expect(say.status).toBe(201)
    expect(commands()).toEqual(['say Restart in 5 stop'])
    expect((await sql`select action from game_actions`)[0].action).toBe('message')
    const reader = await member(w.server.id, ['players.read'])
    expect((await api('POST', `/servers/${w.server.short_id}/say`, { cookie: reader, body: { text: 'x' } })).status).toBe(403)
  })

  test('players of another server are not found', async () => {
    const w = await world()
    const id = await seen(w.server.id, 'Steve')
    const stranger = await signIn((await user()).id)
    expect((await api('GET', `/servers/${w.server.short_id}/players/${id}`, { cookie: stranger })).status).toBe(404)
    expect((await api('GET', `/servers/${w.server.short_id}/players/999999`, { cookie: w.cookie })).status).toBe(404)
  })
})
