import { describe, expect, test } from 'bun:test'
import { open } from '../src/lib/crypto'
import { sql } from '../src/lib/db'
import { api, calls, signIn, user, world } from './helpers'

async function member(serverId: string, permissions: string[]) {
  const u = await user()
  await sql`insert into server_members (server_id, user_id, permissions) values (${serverId}, ${u.id}, ${permissions})`
  return { ...u, cookie: await signIn(u.id) }
}

const gslt = 'ABCDEF0123456789abcdef0123456789'

describe('secrets', () => {
  test('lists keys without values', async () => {
    const w = await world()
    await api('PUT', '/servers/smp00001/secrets/rcon_password', { cookie: w.cookie, body: { value: 'hunter2hunter2' } })
    const r = await api('GET', '/servers/smp00001/secrets', { cookie: w.cookie })
    expect(r.status).toBe(200)
    const rcon = r.data.items.find((i: any) => i.key === 'rcon_password')
    expect(rcon.set).toBe(true)
    expect(r.data.items.find((i: any) => i.key === 'gslt').set).toBe(false)
    expect(JSON.stringify(r.data)).not.toContain('hunter2')
  })

  test('seals the value and pushes mapped variables to the daemon', async () => {
    const w = await world()
    const [v] = await sql`insert into template_variables (template_id, env, name, default_value, user_viewable, user_editable) values (${w.template}, 'STEAM_ACC', 'Steam token', '', false, false) returning id::text`
    const r = await api('PUT', '/servers/smp00001/secrets/gslt', { cookie: w.cookie, body: { value: gslt } })
    expect(r.status).toBe(200)
    expect(r.data).toEqual({ key: 'gslt', label: 'Steam login token', set: true, variable: 'STEAM_ACC' })
    const [row] = await sql`select value_enc from server_secrets`
    expect(await open(row.value_enc)).toBe(gslt.toLowerCase())
    const [sv] = await sql`select value from server_variables where variable_id = ${v.id}`
    expect(sv.value).toBe(gslt.toLowerCase())
    expect((calls.at(-1)!.body as any).env.STEAM_ACC).toBe(gslt.toLowerCase())
    expect(JSON.stringify(r.data)).not.toContain(gslt.toLowerCase())
    expect((await api('DELETE', '/servers/smp00001/secrets/gslt', { cookie: w.cookie })).status).toBe(204)
    expect((await sql`select 1 from server_variables`).length).toBe(0)
    expect((calls.at(-1)!.body as any).env.STEAM_ACC).toBe('')
    expect((await api('DELETE', '/servers/smp00001/secrets/gslt', { cookie: w.cookie })).status).toBe(404)
  })

  test('maps cfx_license and rcon_password, and falls back to similar names', async () => {
    const w = await world()
    await sql`insert into template_variables (template_id, env, name) values (${w.template}, 'FIVEM_LICENSE', 'License'), (${w.template}, 'RCON_PASSWORD', 'RCON')`
    expect((await api('PUT', '/servers/smp00001/secrets/cfx_license', { cookie: w.cookie, body: { value: 'cfxk_abcdefghij1234_xyz' } })).data.variable).toBe('FIVEM_LICENSE')
    expect((await api('PUT', '/servers/smp00001/secrets/rcon_password', { cookie: w.cookie, body: { value: 'longenough!' } })).data.variable).toBe('RCON_PASSWORD')
    const env = (calls.at(-1)!.body as any).env
    expect(env).toEqual({ FIVEM_LICENSE: 'cfxk_abcdefghij1234_xyz', RCON_PASSWORD: 'longenough!' })
    const none = await api('PUT', '/servers/smp00001/secrets/steam_web_key', { cookie: w.cookie, body: { value: 'A'.repeat(32) } })
    expect(none.data.variable).toBeNull()
  })

  test('validates the format of each key', async () => {
    const w = await world()
    const put = (key: string, value: string) => api('PUT', `/servers/smp00001/secrets/${key}`, { cookie: w.cookie, body: { value } })
    expect((await put('gslt', 'short')).status).toBe(422)
    expect((await put('gslt', 'z'.repeat(32))).status).toBe(422)
    expect((await put('cfx_license', 'abcdefghijklmnop')).data.error.message).toContain('cfxk_')
    expect((await put('rcon_password', 'has space here')).status).toBe(422)
    expect((await put('rcon_password', 'short')).status).toBe(422)
    expect((await put('steam_web_key', 'g'.repeat(32))).status).toBe(422)
    expect((await put('nope', 'x')).status).toBe(404)
    expect((await put('gslt', '')).status).toBe(422)
    expect(calls.length).toBe(0)
  })

  test('needs settings.secrets', async () => {
    const w = await world()
    const m = await member(w.server.id, ['settings.game'])
    expect((await api('GET', '/servers/smp00001/secrets', { cookie: m.cookie })).status).toBe(403)
    expect((await api('PUT', '/servers/smp00001/secrets/gslt', { cookie: m.cookie, body: { value: gslt } })).status).toBe(403)
    const s = await user()
    expect((await api('GET', '/servers/smp00001/secrets', { cookie: await signIn(s.id) })).status).toBe(404)
  })
})

describe('game state', () => {
  test('saves and reads allowed keys', async () => {
    const w = await world()
    expect((await api('GET', '/servers/smp00001/game-state/geyser', { cookie: w.cookie })).data).toEqual({ key: 'geyser', value: null, updatedAt: null })
    const put = await api('PUT', '/servers/smp00001/game-state/geyser', { cookie: w.cookie, body: { value: { enabled: true, port: 19132 } } })
    expect(put.status).toBe(200)
    const get = await api('GET', '/servers/smp00001/game-state/geyser', { cookie: w.cookie })
    expect(get.data.value).toEqual({ enabled: true, port: 19132 })
    await api('PUT', '/servers/smp00001/game-state/geyser', { cookie: w.cookie, body: { value: { enabled: false } } })
    expect((await api('GET', '/servers/smp00001/game-state/geyser', { cookie: w.cookie })).data.value).toEqual({ enabled: false })
    expect((await api('PUT', '/servers/smp00001/game-state/workshop', { cookie: w.cookie, body: { value: [1, 2, 3] } })).data.value).toEqual([1, 2, 3])
  })

  test('rejects unknown keys, non-objects and big values', async () => {
    const w = await world()
    expect((await api('GET', '/servers/smp00001/game-state/evil', { cookie: w.cookie })).status).toBe(404)
    expect((await api('PUT', '/servers/smp00001/game-state/evil', { cookie: w.cookie, body: { value: {} } })).status).toBe(404)
    expect((await api('PUT', '/servers/smp00001/game-state/steam', { cookie: w.cookie, body: { value: 'text' } })).status).toBe(422)
    expect((await api('PUT', '/servers/smp00001/game-state/steam', { cookie: w.cookie, body: {} })).status).toBe(422)
    expect((await api('PUT', '/servers/smp00001/game-state/steam', { cookie: w.cookie, body: { value: { blob: 'x'.repeat(33 * 1024) } } })).status).toBe(422)
  })

  test('needs settings.game', async () => {
    const w = await world()
    const m = await member(w.server.id, ['settings.secrets'])
    expect((await api('GET', '/servers/smp00001/game-state/steam', { cookie: m.cookie })).status).toBe(403)
  })
})
