import { describe, expect, test } from 'bun:test'
import { minutesBetween, nextRun, parse, toUtc, utcCron } from '../src/lib/cron'
import { sql } from '../src/lib/db'
import { ApiError } from '../src/lib/http'
import { deliverSchedules, refreshSchedules, resendSchedules, saveRuns } from '../src/lib/schedules'
import { firstBackup } from '../src/routes/automation'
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

  test('half hour zones move minutes too, and what can not be said in UTC is refused', () => {
    const at = new Date('2026-12-20T10:00:00Z')
    expect(utcCron('0 4 * * *', 'Asia/Kolkata', at)).toBe('30 22 * * *')
    expect(utcCron('0 9 * * *', 'Asia/Kathmandu', at)).toBe('15 3 * * *')
    expect(utcCron('0 * * * *', 'Asia/Kolkata', at)).toBe('30 * * * *')
    expect(utcCron('*/15 * * * *', 'Asia/Kolkata', at)).toBe('0,15,30,45 * * * *')
    expect(utcCron('0,30 9 * * *', 'Asia/Kolkata', at)).toBeNull()
    expect(utcCron('0 4 * * mon', 'Asia/Kolkata', at)).toBe('30 22 * * 0')
    expect(utcCron('0 4 1 * *', 'Asia/Kolkata', at)).toBeNull()
    expect(utcCron('0 0,12 * * mon', 'Europe/Berlin', at)).toBeNull()
    expect(utcCron('0 0,12 * * *', 'Europe/Berlin', at)).toBe('0 11,23 * * *')
    for (const [cron, tz] of [['0 4 * * *', 'Asia/Kolkata'], ['45 23 * * fri', 'Asia/Kathmandu'], ['10 1 * * *', 'America/St_Johns'], ['0 0,12 * * *', 'Europe/Berlin']] as const) {
      const utc = utcCron(cron, tz, at)!
      let a: Date = at
      let b: Date = at
      for (let i = 0; i < 10; i++) {
        a = nextRun(cron, tz, a)!
        b = nextRun(utc, 'UTC', b)!
        expect(b.toISOString()).toBe(a.toISOString())
      }
    }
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

  test('a refused schedule is not kept, one for a node that is away waits for it', async () => {
    const w = await world()
    reply('POST /api/servers/.*/schedules', () => {
      throw new ApiError(502, 'daemon_error', 'task delays go up to 900s')
    })
    expect((await api('POST', '/servers/smp00001/schedules', { cookie: w.cookie, body: restart })).status).toBe(502)
    expect((await sql`select count(*)::int as n from schedules`)[0].n).toBe(0)
    let up = false
    reply('POST /api/servers/.*/schedules', () => {
      if (!up) throw new ApiError(503, 'node_offline', 'The node is not answering right now.')
      return { id: DAEMON_ID }
    })
    const r = await api('POST', '/servers/smp00001/schedules', { cookie: w.cookie, body: restart })
    expect(r.status).toBe(201)
    expect(r.data.waiting).toMatchObject({ reason: 'The node is not answering right now.' })
    expect((await api('POST', `/servers/smp00001/schedules/${r.data.id}/run`, { cookie: w.cookie })).status).toBe(409)
    expect(await deliverSchedules(w.node)).toEqual({ sent: 0, left: 1 })
    up = true
    expect(await deliverSchedules(w.node)).toEqual({ sent: 1, left: 0 })
    expect((await api('GET', '/servers/smp00001/schedules', { cookie: w.cookie })).data[0].waiting).toBeNull()
  })

  test('a deleted schedule is taken off the node when it is back', async () => {
    const w = await world()
    reply('POST /api/servers/.*/schedules', { id: DAEMON_ID })
    const { data } = await api('POST', '/servers/smp00001/schedules', { cookie: w.cookie, body: restart })
    let up = false
    reply('DELETE /api/servers/.*/schedules/.*', () => {
      if (!up) throw new ApiError(503, 'node_offline', 'away')
      return null
    })
    expect((await api('DELETE', `/servers/smp00001/schedules/${data.id}`, { cookie: w.cookie })).status).toBe(200)
    expect((await sql`select daemon_id from schedule_removals`)[0].daemon_id).toBe(DAEMON_ID)
    await deliverSchedules(w.node)
    expect((await sql`select 1 from schedule_removals`).length).toBe(1)
    up = true
    await deliverSchedules(w.node)
    expect((await sql`select 1 from schedule_removals`).length).toBe(0)
  })

  test('nodes that know timezones get local times, and it is sent again when the clocks change', async () => {
    const w = await world()
    reply('POST /api/servers/.*/schedules', { id: DAEMON_ID })
    await api('POST', '/servers/smp00001/schedules', { cookie: w.cookie, body: { ...restart, timezone: 'Europe/Berlin' } })
    await sql`update schedules set sent_cron = '0 3 * * *|UTC'`
    expect(await refreshSchedules(sql, new Date('2027-01-10T00:00:00Z'))).toBe(0)
    expect(await refreshSchedules(sql, new Date('2027-07-10T00:00:00Z'))).toBe(1)
    await sql`update schedules set waiting_since = null`
    await sql`update nodes set facts = ${{ features: ['schedule-timezone', 'schedule-delete-files'] }}`
    expect(await refreshSchedules()).toBe(1)
    await deliverSchedules(w.node)
    expect(calls.at(-1)).toMatchObject({ method: 'PUT', body: { cron: '0 4 * * *', timezone: 'Europe/Berlin' } })
    expect(await refreshSchedules()).toBe(0)
    const files = (payload: string) => api('POST', '/servers/smp00001/schedules', { cookie: w.cookie, body: { ...restart, steps: [{ action: 'delete_files', payload }] } })
    expect((await files('/logs/*.gz, cache')).status).toBe(201)
    expect((calls.at(-1)!.body as any).tasks).toEqual([{ action: 'delete_files', files: ['logs/*.gz', 'cache'], delay_secs: 0, continue_on_failure: false }])
    for (const bad of ['*', '../x', '**', 'a/../../b']) expect((await files(bad)).status).toBe(422)
  })

  test('an old node refuses times it can not run instead of running them at the wrong hour', async () => {
    const w = await world()
    const r = await api('POST', '/servers/smp00001/schedules', { cookie: w.cookie, body: { ...restart, cron: '0 4 1 * *', timezone: 'Asia/Kolkata' } })
    expect(r.data.error.field).toBe('timezone')
    expect((await sql`select 1 from schedules`).length).toBe(0)
  })

  test('results are kept once, shown, and the first failure tells the owner', async () => {
    const w = await world()
    reply('POST /api/servers/.*/schedules', { id: DAEMON_ID })
    const { data } = await api('POST', '/servers/smp00001/schedules', { cookie: w.cookie, body: restart })
    const run = (minute: number, ok: boolean, error: string | null = null) => ({ serverId: w.server.id, daemonId: DAEMON_ID, startedAt: new Date(Date.UTC(2026, 11, 20, 4, minute)), finishedAt: null, ok, skipped: false, error })
    expect(await saveRuns([run(0, true), run(1, false, 'no room'), run(1, false, 'no room'), run(2, false, 'no room')])).toBe(3)
    const [s] = (await api('GET', '/servers/smp00001/schedules', { cookie: w.cookie })).data
    expect(s).toMatchObject({ lastOk: false, lastError: 'no room', lastRunAt: '2026-12-20T04:02:00.000Z' })
    expect((await api('GET', `/servers/smp00001/schedules/${data.id}/runs`, { cookie: w.cookie })).data.items.map((x: { ok: boolean }) => x.ok)).toEqual([false, false, true])
    expect(await sql`select title, body from notifications`).toEqual([{ title: 'Nightly restart failed on Survival SMP', body: 'no room' }])
    expect(await saveRuns([run(-60, false)])).toBe(1)
    expect((await sql`select last_run_at from schedules`)[0].last_run_at.toISOString()).toBe('2026-12-20T04:02:00.000Z')
  })

  test('update replaces steps and pushes with PUT', async () => {
    const w = await world()
    await sql`update servers set backup_limit = 1`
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

test('a step needs the right to do the same thing by hand', async () => {
  const w = await world()
  await sql`update servers set backup_limit = 1`
  await sql`update nodes set facts = ${{ features: ['schedule-timezone', 'schedule-delete-files'] }}`
  reply('POST /api/servers/.*/schedules', { id: DAEMON_ID })
  const some = await member(w.server.id, ['schedules.read', 'schedules.write', 'power.restart'])
  const save = (steps: object[], id?: string) => api(id ? 'PUT' : 'POST', `/servers/smp00001/schedules${id ? `/${id}` : ''}`, { cookie: some.cookie, body: { ...restart, steps } })
  const reboot = { action: 'power', payload: 'restart' }
  const say = { action: 'command', payload: 'say hi' }
  for (const step of [say, { action: 'announce', payload: 'hi' }, { action: 'power', payload: 'kill' }, { action: 'backup', payload: '' }, { action: 'delete_files', payload: 'logs' }]) {
    const r = await save([reboot, step])
    expect([step.action, r.status, r.data.error.field]).toEqual([step.action, 403, 'steps.1.action'])
  }
  expect((await save([reboot])).status).toBe(201)
  const { data } = await api('POST', '/servers/smp00001/schedules', { cookie: w.cookie, body: { ...restart, steps: [say] } })
  expect((await save([say, reboot], data.id)).status).toBe(200)
  expect((await save([{ ...say, payload: 'op me' }], data.id)).status).toBe(403)
})

test('servers made with a nightly backup keep it after an update', async () => {
  const w = await world()
  const more = async (name: string, selfMade = false) => (await sql`insert into servers (owner_id, node_id, template_id, name, game, software, memory_mib, disk_mib, cpu_pct, startup, image, self_made) select owner_id, node_id, template_id, ${name}, game, software, 1024, 1024, 100, startup, image, ${selfMade} from servers limit 1 returning id::text`)[0].id as string
  const [wizard, own, later] = [await more('wizard'), await more('own', true), await more('later')]
  for (const id of [wizard, own, later]) await firstBackup(sql, id, { cron: '0 4 * * *', timezone: 'UTC' })
  const [made] = await sql`select id::text from schedules where server_id = ${later}`
  await sql`insert into activity (server_id, actor_kind, event, subject, properties) values (${later}, 'user', 'schedule.create', 'Backup', ${{ schedule: made.id }})`
  await sql.unsafe(await Bun.file(`${import.meta.dir}/../db/migrations/0068_first_backups.sql`).text())
  expect((await sql`select id::text, backup_limit from servers where backup_limit > 0 and id <> ${w.server.id}`).map((s: any) => [s.id, s.backup_limit])).toEqual([[wizard, 1]])
})

describe('schedules that make backups', () => {
  const backup = (n = 1) => ({ ...restart, name: 'Night', steps: [...Array.from({ length: n }, () => ({ action: 'backup', payload: '' })), { action: 'delete_files', payload: 'cache' }] })
  const at = '/servers/smp00001/schedules'
  async function ready(limit: number) {
    const w = await world()
    await sql`update servers set backup_limit = ${limit}`
    await sql`update nodes set facts = ${{ features: ['schedule-timezone', 'schedule-delete-files'] }}`
    reply('POST /api/servers/.*/schedules', () => ({ id: crypto.randomUUID() }))
    return { ...w, add: (body: object) => api('POST', at, { cookie: w.cookie, body }), put: (id: string, body: object) => api('PUT', `${at}/${id}`, { cookie: w.cookie, body }), list: async () => (await api('GET', at, { cookie: w.cookie })).data }
  }

  test('are refused on a server without backups', async () => {
    const w = await ready(0)
    const r = await w.add(backup())
    expect([r.status, r.data.error.field]).toEqual([422, 'steps.0.action'])
    expect(await sql`select 1 from schedules`).toHaveLength(0)
    expect(calls.some((c) => c.path.endsWith('/schedules'))).toBe(false)
    const plain = await w.add(restart)
    expect([plain.status, plain.data.paused]).toEqual([201, null])
    expect((await w.put(plain.data.id, backup())).status).toBe(422)
    expect((await w.list())[0].steps).toHaveLength(3)
  })

  test('have a most for each schedule and each server, and older ones over it can still be changed', async () => {
    const w = await ready(3)
    expect((await w.add(backup(3))).status).toBe(422)
    const made = []
    for (let i = 0; i < 10; i++) made.push((await w.add(backup(i ? 1 : 2))).data.id)
    expect((await w.add(backup())).status).toBe(409)
    const plain = (await w.add(restart)).data.id
    expect((await w.put(plain, backup())).status).toBe(409)
    expect((await w.put(made[0], { ...backup(2), name: 'Later' })).status).toBe(200)
    for (let i = 0; i < 3; i++) await sql`insert into schedule_steps (schedule_id, sort, action, payload) values (${made[0]}, ${10 + i}, 'backup', '')`
    expect((await w.put(made[0], backup(4))).status).toBe(200)
    expect((await w.put(made[0], backup(5))).status).toBe(422)
  })

  test('are paused with a reason when the server loses its backups, and go on when it has them again', async () => {
    const w = await ready(2)
    const id = (await w.add(backup())).data.id
    await w.add(restart)
    await sql`update servers set backup_limit = 0`
    expect(await refreshSchedules()).toBe(1)
    await deliverSchedules(w.node)
    expect(calls.at(-1)).toMatchObject({ method: 'PUT', body: { name: 'Night', enabled: false } })
    expect((await w.list()).map((s: any) => [s.name, s.enabled, !!s.paused, !!s.nextRunAt])).toEqual([['Night', true, true, false], ['Nightly restart', true, false, true]])
    expect((await sql`select title, body from notifications`)[0]).toMatchObject({ title: 'Night is paused on Survival SMP', body: expect.stringContaining('no backups on its plan') })
    expect(await refreshSchedules()).toBe(0)
    expect((await api('POST', `${at}/${id}/run`, { cookie: w.cookie })).status).toBe(409)
    expect((await w.put(id, { ...backup(), name: 'Renamed' })).data).toMatchObject({ name: 'Renamed', paused: expect.any(String) })
    await resendSchedules(w.server.id)
    await deliverSchedules(w.node)
    expect(await sql`select 1 from notifications`).toHaveLength(1)
    await sql`update servers set backup_limit = 2`
    expect(await refreshSchedules()).toBe(1)
    await deliverSchedules(w.node)
    expect(calls.at(-1)).toMatchObject({ body: { name: 'Renamed', enabled: true } })
    expect((await w.list())[0].paused).toBeNull()
  })
  test('run at most every 15 minutes, and older ones that run more often are paused with a reason', async () => {
    const w = await ready(2)
    const fast = (cron: string) => w.add({ ...backup(), cron })
    for (const cron of ['* * * * *', '*/14 * * * *', '0,10 4 * * *', '0-59/20,5 * * * *', '55,5 0,23 * * *']) {
      const r = await fast(cron)
      expect([cron, r.status, r.data.error?.field, r.data.error?.message]).toEqual([cron, 422, 'cron', 'A schedule with a backup can run at most every 15 minutes.'])
    }
    expect((await fast('*/15 * * * *')).status).toBe(201)
    expect((await w.add({ ...restart, cron: '* * * * *' })).status).toBe(201)
    const id = (await w.add({ ...backup(), name: 'Old' })).data.id
    expect((await w.put(id, { ...backup(), cron: '*/5 * * * *' })).status).toBe(422)
    expect(await refreshSchedules()).toBe(0)
    await sql`update schedules set cron = '*/5 * * * *', sent_cron = '*/5 * * * *|UTC' where id = ${id}`
    expect(await refreshSchedules()).toBe(1)
    await deliverSchedules(w.node)
    expect(calls.at(-1)).toMatchObject({ method: 'PUT', body: { name: 'Old', enabled: false } })
    const old = async () => (await w.list()).find((s: any) => s.id === id)
    expect(await old()).toMatchObject({ enabled: true, nextRunAt: null, paused: expect.stringContaining('at most every 15 minutes') })
    expect((await sql`select title, body from notifications`)[0]).toMatchObject({ title: 'Old is paused on Survival SMP', body: expect.stringContaining('at most every 15 minutes') })
    await sql`delete from notifications`
    await sql`update schedules set sent_cron = null where id = ${id}`
    expect(await refreshSchedules()).toBe(1)
    await deliverSchedules(w.node)
    expect(await sql`select title from notifications`).toHaveLength(1)
    expect(await refreshSchedules()).toBe(0)
    expect((await w.put(id, { ...backup(), name: 'Old too', cron: '*/5 * * * *' })).status).toBe(200)
    expect((await w.put(id, { ...backup(), cron: '*/30 * * * *' })).data.paused).toBeNull()
    expect(calls.at(-1)).toMatchObject({ body: { enabled: true } })
  })
})

test('the shortest time between two runs counts the night only when both days run', () => {
  expect(minutesBetween('55,5 0,23 * * *')).toBe(10)
  expect(minutesBetween('55,5 0,23 * * 1')).toBe(50)
  expect(minutesBetween('0 4 * * *')).toBe(1440)
  expect(minutesBetween('0 */6 * * *')).toBe(360)
})
