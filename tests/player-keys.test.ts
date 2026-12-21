import { describe, expect, test } from 'bun:test'
import { sql } from '../src/lib/db'
import { playerKey, sameName, samePerson, takeOver } from '../src/lib/player-keys'
import { world } from './helpers'

const A = 'a'.repeat(40)
const B = 'b'.repeat(40)

const add = async (server: string, gameId: string, name: string, identifiers: Record<string, string> = {}, secs = 0) => (await sql`insert into game_players (server_id, game_id, name, identifiers, playtime_secs) values (${server}, ${gameId}, ${name}, ${identifiers}, ${secs}) returning id::text`)[0].id as string
const all = async () => [...(await sql`select id::text, game_id, name, playtime_secs::int as secs, watched from game_players order by game_players.id`)]

describe('player keys', () => {
  test('only a real licence makes a key, and names cannot pose as one', () => {
    expect(playerKey({ license: `license:${A.toUpperCase()}` })).toBe(`license:${A}`)
    expect(playerKey({ license: A })).toBe(`license:${A}`)
    expect(playerKey({ license: 'nope' })).toBeNull()
    expect(playerKey({ steam: '1' })).toBeNull()
    expect(sameName(`license:${A}`)).toBe(`name:license:${A}`)
    expect(sameName('Tony')).toBe('Tony')
  })

  test('who is who', () => {
    expect(samePerson({ license: A }, { license: `license:${A}` })).toBe('yes')
    expect(samePerson({ license: A, discord: '1' }, { license: B, discord: '1' })).toBe('no')
    expect(samePerson({ discord: '1' }, { license: B, discord: 'discord:1' })).toBe('yes')
    expect(samePerson({ steam: '9' }, { license: B })).toBe('no')
    expect(samePerson({ net: '4', ip: '1.2.3.4' }, { license: B, ip: '1.2.3.4' })).toBe('unknown')
  })

  test('a proven row moves to the licence with its history', async () => {
    const { server } = await world()
    const id = await add(server.id, 'Tony', 'Tony', { license: `license:${A}` }, 50)
    await sql`insert into game_player_notes (server_id, player_id, kind, body) values (${server.id}, ${id}, 'note', 'ok')`
    expect(await takeOver(server.id, [{ name: 'Tony', identifiers: { license: A } }])).toBe(1)
    expect(await all()).toMatchObject([{ id, game_id: `license:${A}`, secs: 50 }])
  })

  test('two rows of one person become one', async () => {
    const { server } = await world()
    const old = await add(server.id, 'Tony', 'Tony', { license: A }, 50)
    const now = await add(server.id, `license:${A}`, 'Tony', { license: A }, 7)
    await sql`update game_players set watched = true where id = ${old}`
    await sql`insert into game_player_notes (server_id, player_id, kind, body) values (${server.id}, ${old}, 'warning', 'x')`
    await sql`insert into game_bans (server_id, player_id, identifier) values (${server.id}, ${old}, 'Tony')`
    await takeOver(server.id, [{ name: 'Tony', identifiers: { license: A } }])
    expect(await all()).toMatchObject([{ id: now, secs: 57, watched: true }])
    expect((await sql`select player_id::text from game_player_notes`)[0].player_id).toBe(now)
    expect((await sql`select player_id::text from game_bans`)[0].player_id).toBe(now)
  })

  test('somebody else with the same name inherits nothing', async () => {
    const { server } = await world()
    await add(server.id, 'Tony', 'Tony', { license: B }, 50)
    expect(await takeOver(server.id, [{ name: 'Tony', identifiers: { license: A } }])).toBe(0)
    expect((await all())[0].game_id).toBe('Tony')
  })

  test('an unproven row moves only when it carries no notes, bans or actions', async () => {
    const { server } = await world()
    const clean = await add(server.id, 'Ann', 'Ann', {}, 5)
    const marked = await add(server.id, 'Bob', 'Bob', {}, 5)
    await sql`insert into game_bans (server_id, player_id, identifier) values (${server.id}, ${marked}, 'Bob')`
    await takeOver(server.id, [{ name: 'Ann', identifiers: { license: A } }, { name: 'Bob', identifiers: { license: B } }])
    expect(await all()).toMatchObject([{ id: clean, game_id: `license:${A}` }, { id: marked, game_id: 'Bob' }])
  })

  test('two people online with one name are never guessed at', async () => {
    const { server } = await world()
    await add(server.id, 'Tony', 'Tony', {}, 5)
    expect(await takeOver(server.id, [{ name: 'Tony', identifiers: { license: A } }, { name: 'Tony', identifiers: { license: B } }])).toBe(0)
  })
})
