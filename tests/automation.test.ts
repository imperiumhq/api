import { describe, expect, test } from 'bun:test'
import { nextRun, parse, toUtc } from '../src/lib/cron'
import { sql } from '../src/lib/db'
import { ApiError } from '../src/lib/http'
import { api, calls, reply, signIn, user, world } from './helpers'

async function member(serverId: string, permissions: string[]) {
  const u = await user()
  await sql`insert into server_members (server_id, user_id, permissions) values (${serverId}, ${u.id}, ${sql.array(permissions, 'TEXT')})`
  return { ...u, cookie: await signIn(u.id) }
}

const DAEMON_ID = '6d3c1f0e-8a4b-4c55-9f61-2b9e6f0f7a11'

const restart = {
  name: 'Nightly restart',
  cron: '0 4 * * *',
  timezone: 'UTC',
  steps: [
    { action: 'announce', payload: 'Restarting in 1 minute' },
    { action: 'wait', payload: '60' },
    { action: 'power', payload: 'restart', continueOnFailure: true },
  ],
}

describe('cron', () => {
  test('parses lists, ranges, steps and names', () => {
    const c = parse('*/15 9-17 * jan,jul mon-fri')
    expect(c.minute).toEqual([0, 15, 30, 45])
    expect(c.hour).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17])
    expect(c.month).toEqual([1, 7])
    expect(c.weekday).toEqual([1, 2, 3, 4, 5])
    expect(parse('0 0 * * 7').weekday).toEqual([0])
    expect(parse('5/20 * * * *').minute).toEqual([5, 25, 45])
    expect(parse('@daily').hour).toEqual([0])
  })

  test('rejects bad expressions', () => {
    for (const bad of ['', '* * * *', '60 * * * *', '* 24 * * *', '* * 0 * *', '* * * 13 *', '* * * * 8', '*/0 * * * *', '5-1 * * * *', 'a * * * *', '1,,2 * * * *', '* * * * * *']) expect(() => parse(bad)).toThrow()
  })

  test('next run in UTC', () => {
    const from = new Date('2026-12-20T10:30:00Z')
    expect(nextRun('0 4 * * *', 'UTC', from)!.toISOString()).toBe('2026-12-21T04:00:00.000Z')
    expect(nextRun('*/15 * * * *', 'UTC', from)!.toISOString()).toBe('2026-12-20T10:45:00.000Z')
    expect(nextRun('0 0 1 * *', 'UTC', from)!.toISOString()).toBe('2027-01-01T00:00:00.000Z')
    expect(nextRun('0 12 * * mon', 'UTC', from)!.toISOString()).toBe('2026-12-21T12:00:00.000Z')
    expect(nextRun('0 0 29 2 *', 'UTC', from)!.toISOString()).toBe('2028-02-29T00:00:00.000Z')
    expect(nextRun('0 0 1 * 1', 'UTC', new Date('2026-12-28T12:00:00Z'))!.toISOString()).toBe('2027-01-01T00:00:00.000Z')
  })

  test('next run honours the timezone and daylight saving', () => {
    expect(nextRun('0 4 * * *', 'Europe/Berlin', new Date('2026-12-20T10:30:00Z'))!.toISOString()).toBe('2026-12-21T03:00:00.000Z')
    expect(nextRun('0 4 * * *', 'Europe/Berlin', new Date('2026-07-01T10:30:00Z'))!.toISOString()).toBe('2026-07-02T02:00:00.000Z')
    expect(nextRun('30 2 * * *', 'Europe/Berlin', new Date('2027-03-27T12:00:00Z'))!.toISOString()).toBe('2027-03-29T00:30:00.000Z')
    expect(nextRun('0 9 * * *', 'Asia/Kolkata', new Date('2026-12-20T00:00:00Z'))!.toISOString()).toBe('2026-12-20T03:30:00.000Z')
  })

  test('shifts simple schedules to UTC for the node', () => {
    const winter = new Date('2026-12-20T10:00:00Z')
    expect(toUtc('0 4 * * *', 'UTC', winter)).toBe('0 4 * * *')
    expect(toUtc('0 4 * * *', 'Europe/Berlin', winter)).toBe('0 3 * * *')
    expect(toUtc('0 0 * * mon', 'Europe/Berlin', winter)).toBe('0 23 * * 0')
    expect(toUtc('0 1 * * *', 'America/New_York', winter)).toBe('0 6 * * *')
    expect(toUtc('*/5 * * * *', 'Europe/Berlin', winter)).toBe('*/5 * * * *')
  })
})

describe('schedules', () => {
  test('create stores steps, computes next run and pushes to the daemon', async () => {
    const w = await world()
    reply('POST /api/servers/.*/schedules', { id: DAEMON_ID })
    const r = await api('POST', '/servers/smp00001/schedules', { cookie: w.cookie, body: restart })
    expect(r.status).toBe(201)
    expect(r.data).toMatchObject({ name: 'Nightly restart', cron: '0 4 * * *', timezone: 'UTC', enabled: true, onlyWhenOnline: false, lastRunAt: null })
    expect(r.data.steps).toEqual([
      { action: 'announce', payload: 'Restarting in 1 minute', delaySecs: 0, continueOnFailure: false },
      { action: 'wait', payload: '60', delaySecs: 0, continueOnFailure: false },
      { action: 'power', payload: 'restart', delaySecs: 0, continueOnFailure: true },
    ])
    expect(new Date(r.data.nextRunAt).getUTCHours()).toBe(4)
    expect(calls.at(-1)).toMatchObject({
      method: 'POST',
      path: `/api/servers/${w.server.uuid}/schedules`,
      body: {
        name: 'Nightly restart',
        cron: '0 4 * * *',
        enabled: true,
        only_when_online: false,
        tasks: [
          { action: 'command', command: 'say Restarting in 1 minute', delay_secs: 0, continue_on_failure: false },
          { action: 'power', power: 'restart', delay_secs: 60, continue_on_failure: true },
        ],
      },
    })
    expect((await sql`select daemon_id::text from schedules`)[0].daemon_id).toBe(DAEMON_ID)
    expect((await api('GET', '/servers/smp00001/schedules', { cookie: w.cookie })).data).toHaveLength(1)
  })

  test('pushes the UTC cron for other timezones', async () => {
    const w = await world()
    await api('POST', '/servers/smp00001/schedules', { cookie: w.cookie, body: { ...restart, timezone: 'Asia/Tokyo' } })
    expect((calls.at(-1)!.body as any).cron).toBe('0 19 * * *')
  })

  test('validates cron, timezone and steps', async () => {
    const w = await world()
    const bad = async (body: Record<string, unknown>, field: string) => {
      const r = await api('POST', '/servers/smp00001/schedules', { cookie: w.cookie, body: { ...restart, ...body } })
      expect(r.status).toBe(422)
      expect(r.data.error.field).toBe(field)
    }
    await bad({ cron: '61 * * * *' }, 'cron')
    await bad({ cron: '* * *' }, 'cron')
    await bad({ timezone: 'Mars/Olympus' }, 'timezone')
    await bad({ steps: [] }, 'steps')
    await bad({ steps: Array.from({ length: 21 }, () => ({ action: 'command', payload: 'list' })) }, 'steps')
    await bad({ steps: [{ action: 'dance', payload: '' }] }, 'steps.0.action')
    await bad({ steps: [{ action: 'power', payload: 'explode' }] }, 'steps.0.payload')
    await bad({ steps: [{ action: 'wait', payload: '30' }] }, 'steps')
    await bad({ steps: [{ action: 'wait', payload: '900' }, { action: 'command', payload: 'list', delaySecs: 10 }] }, 'steps.1')
    await bad({ steps: [{ action: 'command', payload: 'a\nb' }] }, 'steps.0.payload')
    await bad({ steps: [{ action: 'delete_files', payload: '/logs' }] }, 'steps.0.action')
    expect(calls).toHaveLength(0)
  })

  test('a failed push rolls the schedule back', async () => {
    const w = await world()
    reply('POST /api/servers/.*/schedules', () => {
      throw new ApiError(503, 'node_offline', 'The node is not answering right now.')
    })
    expect((await api('POST', '/servers/smp00001/schedules', { cookie: w.cookie, body: restart })).status).toBe(503)
    expect((await sql`select count(*)::int as n from schedules`)[0].n).toBe(0)
  })

  test('update replaces steps and pushes with PUT', async () => {
    const w = await world()
    reply('POST /api/servers/.*/schedules', { id: DAEMON_ID })
    const { data } = await api('POST', '/servers/smp00001/schedules', { cookie: w.cookie, body: restart })
    const r = await api('PUT', `/servers/smp00001/schedules/${data.id}`, { cookie: w.cookie, body: { name: 'Backup', cron: '0 */6 * * *', enabled: false, steps: [{ action: 'backup', payload: 'logs' }] } })
    expect(r.status).toBe(200)
    expect(r.data).toMatchObject({ name: 'Backup', enabled: false, nextRunAt: null, steps: [{ action: 'backup', payload: 'logs', delaySecs: 0, continueOnFailure: false }] })
    expect(calls.at(-1)).toMatchObject({ method: 'PUT', path: `/api/servers/${w.server.uuid}/schedules/${DAEMON_ID}`, body: { enabled: false, tasks: [{ action: 'backup', ignore: 'logs' }] } })
  })

  test('update re-creates the schedule if the node lost it', async () => {
    const w = await world()
    reply('POST /api/servers/.*/schedules', { id: DAEMON_ID })
    const { data } = await api('POST', '/servers/smp00001/schedules', { cookie: w.cookie, body: restart })
    reply('PUT /api/servers/.*/schedules/.*', () => {
      throw new ApiError(502, 'daemon_error', `no schedule ${DAEMON_ID}`)
    })
    reply('POST /api/servers/.*/schedules', { id: '11111111-2222-4333-8444-555555555555' })
    expect((await api('PUT', `/servers/smp00001/schedules/${data.id}`, { cookie: w.cookie, body: restart })).status).toBe(200)
    expect((await sql`select daemon_id::text from schedules`)[0].daemon_id).toBe('11111111-2222-4333-8444-555555555555')
  })

  test('any daemon id shape is stored, and odd replies never fail the save', async () => {
    const w = await world()
    reply('POST /api/servers/.*/schedules', { id: 'sched-7' })
    const made = await api('POST', '/servers/smp00001/schedules', { cookie: w.cookie, body: restart })
    expect(made.status).toBe(201)
    expect((await sql`select daemon_id from schedules`)[0].daemon_id).toBe('sched-7')
    reply('PUT /api/servers/.*/schedules/.*', { id: 42 })
    expect((await api('PUT', `/servers/smp00001/schedules/${made.data.id}`, { cookie: w.cookie, body: restart })).status).toBe(200)
    expect((await sql`select daemon_id from schedules`)[0].daemon_id).toBe('42')
    reply('PUT /api/servers/.*/schedules/.*', 'ok')
    expect((await api('PUT', `/servers/smp00001/schedules/${made.data.id}`, { cookie: w.cookie, body: restart })).status).toBe(200)
    expect((await sql`select daemon_id from schedules`)[0].daemon_id).toBe('42')
    reply('POST /api/servers/.*/schedules', [1, 2])
    const odd = await api('POST', '/servers/smp00001/schedules', { cookie: w.cookie, body: { ...restart, name: 'Second' } })
    expect(odd.status).toBe(201)
    reply('POST /api/servers/.*/schedules', { id: { nested: true } })
    expect((await api('POST', '/servers/smp00001/schedules', { cookie: w.cookie, body: { ...restart, name: 'Third' } })).status).toBe(201)
    expect((await sql`select daemon_id from schedules order by id`).map((r: { daemon_id: string | null }) => r.daemon_id)).toEqual(['42', null, null])
  })

  test('delete removes it from the panel and the node', async () => {
    const w = await world()
    reply('POST /api/servers/.*/schedules', { id: DAEMON_ID })
    const { data } = await api('POST', '/servers/smp00001/schedules', { cookie: w.cookie, body: restart })
    expect((await api('DELETE', `/servers/smp00001/schedules/${data.id}`, { cookie: w.cookie })).status).toBe(200)
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', path: `/api/servers/${w.server.uuid}/schedules/${DAEMON_ID}` })
    expect((await sql`select count(*)::int as n from schedule_steps`)[0].n).toBe(0)
    expect((await api('DELETE', `/servers/smp00001/schedules/${data.id}`, { cookie: w.cookie })).status).toBe(404)
  })

  test('run now forwards to the daemon', async () => {
    const w = await world()
    reply('POST /api/servers/.*/schedules', { id: DAEMON_ID })
    const { data } = await api('POST', '/servers/smp00001/schedules', { cookie: w.cookie, body: restart })
    const r = await api('POST', `/servers/smp00001/schedules/${data.id}/run`, { cookie: w.cookie })
    expect(r.status).toBe(200)
    expect(r.data.lastRunAt).toBeTruthy()
    expect(calls.at(-1)).toMatchObject({ method: 'POST', path: `/api/servers/${w.server.uuid}/schedules/${DAEMON_ID}/run` })
    expect((await sql`select event from activity order by id`).map((x: { event: string }) => x.event)).toEqual(['schedule.create', 'schedule.run'])
  })

  test('permissions', async () => {
    const w = await world()
    reply('POST /api/servers/.*/schedules', { id: DAEMON_ID })
    const { data } = await api('POST', '/servers/smp00001/schedules', { cookie: w.cookie, body: restart })
    const reader = await member(w.server.id, ['schedules.read'])
    expect((await api('GET', '/servers/smp00001/schedules', { cookie: reader.cookie })).status).toBe(200)
    expect((await api('POST', '/servers/smp00001/schedules', { cookie: reader.cookie, body: restart })).status).toBe(403)
    expect((await api('PUT', `/servers/smp00001/schedules/${data.id}`, { cookie: reader.cookie, body: restart })).status).toBe(403)
    expect((await api('DELETE', `/servers/smp00001/schedules/${data.id}`, { cookie: reader.cookie })).status).toBe(403)
    expect((await api('POST', `/servers/smp00001/schedules/${data.id}/run`, { cookie: reader.cookie })).status).toBe(403)
    const runner = await member(w.server.id, ['schedules.run'])
    expect((await api('POST', `/servers/smp00001/schedules/${data.id}/run`, { cookie: runner.cookie })).status).toBe(200)
    const u = await user()
    expect((await api('GET', '/servers/smp00001/schedules', { cookie: await signIn(u.id) })).status).toBe(404)
  })
})
