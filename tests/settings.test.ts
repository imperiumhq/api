import { describe, expect, test } from 'bun:test'
import { sql } from '../src/lib/db'
import { ApiError } from '../src/lib/http'
import { stopping } from '../src/lib/swap'
import { settledWork } from '../src/lib/work'
import { api, calls, reply, signIn, user, world } from './helpers'

async function member(serverId: string, permissions: string[]) {
  const u = await user()
  await sql`insert into server_members (server_id, user_id, permissions) values (${serverId}, ${u.id}, ${permissions})`
  return { ...u, cookie: await signIn(u.id) }
}

const png = (bytes = 100) => `data:image/png;base64,${Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(bytes)]).toString('base64')}`

describe('PATCH /settings', () => {
  test('renames, describes and sets an icon', async () => {
    const w = await world()
    const r = await api('PATCH', '/servers/smp00001/settings', { cookie: w.cookie, body: { name: 'Creative', description: 'Build stuff', icon: png() } })
    expect(r.status).toBe(200)
    expect(r.data.name).toBe('Creative')
    expect(r.data.description).toBe('Build stuff')
    expect(r.data.icon).toStartWith('data:image/png;base64,')
    const [s] = await sql`select name, icon from servers where id = ${w.server.id}`
    expect(s.name).toBe('Creative')
    const cleared = await api('PATCH', '/servers/smp00001/settings', { cookie: w.cookie, body: { icon: null } })
    expect(cleared.data.icon).toBeNull()
    expect(cleared.data.name).toBe('Creative')
    const [act] = await sql`select event from activity where server_id = ${w.server.id} order by id desc limit 1`
    expect(act.event).toBe('server.settings')
  })

  test('validates the name and the icon', async () => {
    const w = await world()
    expect((await api('PATCH', '/servers/smp00001/settings', { cookie: w.cookie, body: { name: '' } })).status).toBe(422)
    expect((await api('PATCH', '/servers/smp00001/settings', { cookie: w.cookie, body: { name: 'x'.repeat(65) } })).status).toBe(422)
    const big = await api('PATCH', '/servers/smp00001/settings', { cookie: w.cookie, body: { icon: png(70 * 1024) } })
    expect(big.status).toBe(422)
    expect(big.data.error.field).toBe('icon')
    const jpeg = await api('PATCH', '/servers/smp00001/settings', { cookie: w.cookie, body: { icon: 'data:image/jpeg;base64,AAAA' } })
    expect(jpeg.status).toBe(422)
    const fake = await api('PATCH', '/servers/smp00001/settings', { cookie: w.cookie, body: { icon: `data:image/png;base64,${Buffer.from('hello world').toString('base64')}` } })
    expect(fake.status).toBe(422)
    expect((await api('PATCH', '/servers/smp00001/settings', { cookie: w.cookie, body: {} })).status).toBe(422)
  })

  test('permissions: member without perm gets 403, stranger 404, signed out 401', async () => {
    const w = await world()
    const m = await member(w.server.id, ['console.read'])
    expect((await api('PATCH', '/servers/smp00001/settings', { cookie: m.cookie, body: { name: 'x' } })).status).toBe(403)
    const s = await user()
    expect((await api('PATCH', '/servers/smp00001/settings', { cookie: await signIn(s.id), body: { name: 'x' } })).status).toBe(404)
    expect((await api('PATCH', '/servers/smp00001/settings', { body: { name: 'x' } })).status).toBe(401)
    const ok = await member(w.server.id, ['settings.rename'])
    expect((await api('PATCH', '/servers/smp00001/settings', { cookie: ok.cookie, body: { name: 'Renamed' } })).status).toBe(200)
  })
})

describe('POST /reinstall', () => {
  test('asks the daemon and marks the server installing', async () => {
    const w = await world()
    const r = await api('POST', '/servers/smp00001/reinstall', { cookie: w.cookie })
    expect(r.status).toBe(202)
    expect(calls.some((c) => c.method === 'POST' && c.path === `/api/servers/${w.server.uuid}/reinstall`)).toBe(true)
    const [s] = await sql`select status from servers where id = ${w.server.id}`
    expect(s.status).toBe('installing')
  })

  test('is refused when the node refuses it, and the server is left as it was', async () => {
    const w = await world()
    reply('POST /api/servers/.*/reinstall', () => {
      throw new ApiError(409, 'daemon_error', 'stop the server before reinstalling it')
    })
    expect((await api('POST', '/servers/smp00001/reinstall', { cookie: w.cookie })).status).toBe(409)
    expect((await sql`select status from servers`)[0].status).toBeNull()
    expect(await sql`select 1 from server_work`).toHaveLength(0)
  })

  test('says so when the server runs, and stops it first when asked', async () => {
    const w = await world()
    let state = 'running'
    reply('GET /api/servers/[0-9a-f-]+', () => ({ state }))
    reply('POST /api/servers/.*/reinstall', () => {
      if (state === 'running') throw new ApiError(409, 'daemon_error', 'stop the server before reinstalling it')
    })
    reply('POST /api/servers/.*/power', () => {
      state = 'offline'
      return { state }
    })
    const no = await api('POST', '/servers/smp00001/reinstall', { cookie: w.cookie })
    expect([no.status, no.data.error.code]).toEqual([409, 'server_running'])
    expect((await sql`select status from servers`)[0].status).toBeNull()
    calls.length = 0
    const m = await member(w.server.id, ['settings.reinstall'])
    expect((await api('POST', '/servers/smp00001/reinstall', { cookie: m.cookie, body: { stop: true } })).status).toBe(403)
    expect((await api('POST', '/servers/smp00001/reinstall', { cookie: w.cookie, body: { stop: true } })).status).toBe(202)
    await settledWork()
    const paths = calls.filter((c) => c.method === 'POST').map((c) => c.path.split('/').pop())
    expect(paths).toEqual(['power', 'reinstall'])
    expect((await sql`select status from servers`)[0].status).toBe('installing')
  })

  test('a server that does not stop is not reinstalled', async () => {
    const w = await world()
    const usual = { ...stopping }
    Object.assign(stopping, { every: 5, most: 30 })
    reply('GET /api/servers/[0-9a-f-]+', { state: 'stopping' })
    await api('POST', '/servers/smp00001/reinstall', { cookie: w.cookie, body: { stop: true } })
    await settledWork()
    Object.assign(stopping, usual)
    expect(calls.some((c) => c.path.endsWith('/reinstall'))).toBe(false)
    expect((await sql`select status from servers`)[0].status).toBeNull()
    expect((await sql`select state from server_work`)[0].state).toBe('failed')
  })

  test('needs settings.reinstall', async () => {
    const w = await world()
    const m = await member(w.server.id, ['startup.read'])
    expect((await api('POST', '/servers/smp00001/reinstall', { cookie: m.cookie })).status).toBe(403)
    expect(calls.length).toBe(0)
  })
})

describe('DELETE /servers/:id', () => {
  test('owner deletes: daemon first, then the row, allocations freed', async () => {
    const w = await world()
    await sql`update allocations set note = 'Game' where id = ${w.allocation}`
    const r = await api('DELETE', '/servers/smp00001', { cookie: w.cookie })
    expect(r.status).toBe(204)
    expect(calls.map((c) => `${c.method} ${c.path}`)).toContain(`DELETE /api/servers/${w.server.uuid}`)
    expect((await sql`select 1 from servers`).length).toBe(0)
    const [a] = await sql`select server_id, note from allocations where id = ${w.allocation}`
    expect(a.server_id).toBeNull()
    expect(a.note).toBe('')
  })

  test('members cannot delete, even with settings.rename', async () => {
    const w = await world()
    const m = await member(w.server.id, ['settings.rename'])
    const r = await api('DELETE', '/servers/smp00001', { cookie: m.cookie })
    expect(r.status).toBe(403)
    expect(calls.length).toBe(0)
    expect((await sql`select 1 from servers`).length).toBe(1)
  })

  test('admins can delete', async () => {
    await world()
    const ad = await user({ admin: true })
    expect((await api('DELETE', '/servers/smp00001', { cookie: await signIn(ad.id) })).status).toBe(204)
  })

  test('a daemon failure keeps the row', async () => {
    const w = await world()
    reply('DELETE /api/servers/.*', () => {
      throw new ApiError(503, 'node_offline', 'The node is not answering right now.')
    })
    const r = await api('DELETE', '/servers/smp00001', { cookie: w.cookie })
    expect(r.status).toBe(503)
    expect((await sql`select 1 from servers`).length).toBe(1)
  })
})

describe('a delete that did not finish', () => {
  const silent = () => {
    throw new ApiError(503, 'node_offline', 'The node is not answering right now.')
  }

  test('says so when the node was there', async () => {
    const w = await world()
    reply('DELETE /api/servers/.*', silent)
    const r = await api('DELETE', '/servers/smp00001', { cookie: w.cookie })
    expect([r.status, r.data.error.code]).toEqual([503, 'delete_unfinished'])
  })

  test('a node that is away means nothing happened', async () => {
    const w = await world()
    reply('DELETE /api/servers/.*', silent)
    reply('GET /api/system', silent)
    expect((await api('DELETE', '/servers/smp00001', { cookie: w.cookie })).data.error.code).toBe('node_offline')
  })

  test('names the splits that are gone', async () => {
    const w = await world()
    await sql`insert into servers (owner_id, node_id, template_id, parent_id, name, game, software, memory_mib, disk_mib, startup, image, short_id) values (${w.owner.id}, ${w.node}, ${w.template}, ${w.server.id}, 'Lobby', 'minecraft', 'paper', 1, 1, 'x', 'y', 'lob00001')`
    reply('GET /api/system', silent)
    reply(`DELETE /api/servers/${w.server.uuid}`, silent)
    const r = await api('DELETE', '/servers/smp00001', { cookie: w.cookie })
    expect(r.data.error.code).toBe('delete_unfinished')
    expect(r.data.error.message).toContain('Lobby is deleted')
    expect((await sql`select 1 from servers`).length).toBe(2)
  })
})

describe('GET /activity', () => {
  test('pages newest first with a cursor and filters by event prefix', async () => {
    const w = await world()
    for (let i = 0; i < 5; i++) await sql`insert into activity (server_id, actor_id, event, subject) values (${w.server.id}, ${w.owner.id}, ${i % 2 ? 'files.write' : 'power.start'}, ${`n${i}`})`
    await sql`insert into activity (server_id, actor_kind, event, subject) values (${w.server.id}, 'schedule', 'power.restart', 'nightly')`
    const first = await api('GET', '/servers/smp00001/activity?limit=4', { cookie: w.cookie })
    expect(first.status).toBe(200)
    expect(first.data.items.length).toBe(4)
    expect(first.data.items[0].subject).toBe('nightly')
    expect(first.data.items[0].actor).toEqual({ kind: 'schedule', name: 'schedule' })
    expect(first.data.items[1].actor).toEqual({ kind: 'user', name: 'owner' })
    expect(first.data.next).toBe(first.data.items[3].id)
    const second = await api('GET', `/servers/smp00001/activity?limit=4&before=${first.data.next}`, { cookie: w.cookie })
    expect(second.data.items.map((x: any) => x.subject)).toEqual(['n1', 'n0'])
    expect(second.data.next).toBeNull()
    const power = await api('GET', '/servers/smp00001/activity?event=power.', { cookie: w.cookie })
    expect(power.data.items.every((x: any) => x.event.startsWith('power.'))).toBe(true)
    expect(power.data.items.length).toBe(4)
    expect((await api('GET', '/servers/smp00001/activity?before=abc', { cookie: w.cookie })).status).toBe(422)
  })

  test('needs activity.read', async () => {
    const w = await world()
    const m = await member(w.server.id, ['console.read'])
    expect((await api('GET', '/servers/smp00001/activity', { cookie: m.cookie })).status).toBe(403)
  })
})

describe('GET /usage', () => {
  test('buckets samples', async () => {
    const w = await world()
    const now = Date.now()
    const bucket = Math.floor(now / 300000) * 300000
    const at = (ms: number) => new Date(ms).toISOString()
    await sql`insert into usage_samples (server_id, at, cpu_pct, cpu_peak, mem_mib, disk_mib, rx_bytes, tx_bytes, players) values
      (${w.server.id}, ${at(bucket + 1000)}, 10, 20, 1000, 500, 100, 200, 3),
      (${w.server.id}, ${at(bucket + 2000)}, 30, 50, 2000, 600, 50, 25, 5)`
    const r = await api('GET', '/servers/smp00001/usage?range=24h', { cookie: w.cookie })
    expect(r.status).toBe(200)
    expect(r.data.stepSecs).toBe(300)
    expect(r.data.points.length).toBe(288)
    const last = r.data.points[r.data.points.length - 1]
    expect(last.t).toBe(new Date(bucket).toISOString())
    expect(last).toMatchObject({ cpu: 20, cpuPeak: 50, mem: 1500, disk: 600, rx: 150, tx: 225, players: 5 })
    expect(r.data.points[0].cpu).toBeNull()
    const week = await api('GET', '/servers/smp00001/usage?range=7d', { cookie: w.cookie })
    expect(week.data.points.length).toBe(168)
    expect(week.data.points.at(-1).players).toBe(5)
    const month = await api('GET', '/servers/smp00001/usage?range=30d', { cookie: w.cookie })
    expect(month.data.points.length).toBe(120)
    expect((await api('GET', '/servers/smp00001/usage?range=1y', { cookie: w.cookie })).status).toBe(422)
  })

  test('needs usage.read', async () => {
    const w = await world()
    const m = await member(w.server.id, ['console.read'])
    expect((await api('GET', '/servers/smp00001/usage', { cookie: m.cookie })).status).toBe(403)
  })
})
