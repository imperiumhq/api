import { Hono } from 'hono'
import { crashInput, saveCrashes, type CrashInput } from '../lib/crashes'
import { sql, type Sql } from '../lib/db'
import { bad, body, forbidden, notFound } from '../lib/http'
import { noteStates } from '../lib/live'
import { saveRuns, type RunReport } from '../lib/schedules'
import { clientIp } from '../lib/settings'
import { saveSamples, type Sample } from '../lib/usage'
import { UUID, batch, count, isObj, num, pick, serverOf, serversOn, when, type Known, type LinkEnv } from './daemon-common'

export const reports = new Hono<LinkEnv>()

async function fresh(tx: Sql, nodeId: string, id: unknown) {
  if (id === undefined || id === null) return true
  if (typeof id !== 'string' || !UUID.test(id)) throw bad('batch must be a uuid.', 'batch')
  const [first] = await tx`insert into node_batches (node_id, batch) values (${nodeId}, ${id}::uuid) on conflict do nothing returning 1 as ok`
  return !!first
}

reports.post('/daemon/activity', async (c) => {
  const node = c.get('node')
  const b = await body(c)
  const events = batch(b, 'events', 500)
  const known = await serversOn(node.id, events.map(serverOf))
  const users = [...new Set(events.map((e) => pick(e, 'user', 'userUuid', 'user_uuid')).filter((u): u is string => typeof u === 'string' && UUID.test(u)))]
  const ids = users.length ? new Map<string, string>((await sql`select uuid::text, id::text from users where uuid = any(${users.map((u) => u.toLowerCase())}::uuid[])`).map((r: any) => [r.uuid, r.id])) : new Map<string, string>()
  let stored = 0
  const rejected: string[] = []
  const isNew = await sql.begin(async (tx) => {
    if (!(await fresh(tx as unknown as Sql, node.id, b.batch))) return false
    for (const e of events) {
      const uuid = serverOf(e)
      const s = known.get(uuid)
      const event = typeof e.event === 'string' ? e.event.slice(0, 100) : ''
      if (!s || !/^[a-z0-9_.:-]+$/i.test(event)) {
        rejected.push(uuid)
        continue
      }
      const user = pick(e, 'user', 'userUuid', 'user_uuid')
      const actor = typeof user === 'string' ? (ids.get(user.toLowerCase()) ?? null) : null
      const ip = typeof e.ip === 'string' ? clientIp(e.ip) : null
      await tx`insert into activity (server_id, actor_id, actor_kind, event, subject, properties, ip, created_at)
        values (${s.id}, ${actor}, 'daemon', ${event}, ${typeof e.subject === 'string' ? e.subject.slice(0, 500) : ''}, ${isObj(e.properties) && JSON.stringify(e.properties).length < 8192 ? e.properties : {}}, ${ip}, ${when(pick(e, 'at', 'timestamp'))})`
      stored++
    }
    return true
  })
  return c.json({ stored, rejected: [...new Set(rejected)], ...(isNew ? {} : { repeated: true }) })
})

reports.post('/daemon/usage', async (c) => {
  const node = c.get('node')
  const samples = batch(await body(c), 'samples', 5000)
  const known = await serversOn(node.id, samples.map(serverOf))
  let stored = 0
  const rejected = new Set<string>()
  const rows = new Map<string, Sample>()
  const slots = new Map<string, number>()
  const states: { uuid: string; state: string }[] = []
  const recent = Date.now() - 3 * 60_000
  for (const x of samples) {
    const uuid = serverOf(x)
    const s = known.get(uuid)
    if (!s) {
      rejected.add(uuid)
      continue
    }
    const at = when(pick(x, 'at', 't', 'timestamp'))
    if (typeof x.state === 'string' && at.getTime() > recent) states.push({ uuid, state: x.state })
    at.setUTCSeconds(0, 0)
    const key = `${s.id}:${at.getTime()}`
    const peaks = [rows.get(key)?.cpu_peak ?? null, num(pick(x, 'cpuPeak', 'cpu_peak'))].filter((v) => v !== null)
    rows.set(key, {
      server_id: s.id,
      at: at.toISOString(),
      cpu_pct: num(pick(x, 'cpuPct', 'cpu_pct', 'cpu')),
      cpu_peak: peaks.length ? Math.max(...peaks) : null,
      mem_mib: count(pick(x, 'memMiB', 'mem_mib', 'mem')),
      disk_mib: count(pick(x, 'diskMiB', 'disk_mib', 'disk')),
      rx_bytes: count(pick(x, 'rxBytes', 'rx_bytes', 'rx'), Number.MAX_SAFE_INTEGER),
      tx_bytes: count(pick(x, 'txBytes', 'tx_bytes', 'tx'), Number.MAX_SAFE_INTEGER),
      players: count(x.players),
    })
    const max = count(x.slots, 1_000_000)
    if (max) slots.set(s.id, max)
    stored++
  }
  await saveSamples([...rows.values()], slots)
  noteStates(node.id, states)
  if (!stored && rejected.size) throw forbidden('None of those servers are on this node.')
  return c.json({ stored, rejected: [...rejected] })
})

const STATES = ['offline', 'starting', 'running', 'stopping', 'installing', 'crashed']

reports.post('/daemon/state', async (c) => {
  const node = c.get('node')
  const b = await body(c)
  const list = batch(b, 'servers', 10_000)
  const known = await serversOn(node.id, list.map(serverOf))
  const rejected: string[] = []
  const good: { uuid: string; state: string }[] = []
  for (const x of list) {
    const uuid = serverOf(x)
    if (known.has(uuid) && STATES.includes(x.state)) good.push({ uuid, state: x.state })
    else rejected.push(uuid)
  }
  noteStates(node.id, good)
  return c.json({ stored: good.length, rejected: [...new Set(rejected)] })
})

reports.post('/daemon/schedules', async (c) => {
  const node = c.get('node')
  const list = batch(await body(c), 'runs', 500)
  const known = await serversOn(node.id, list.map(serverOf))
  const rejected: string[] = []
  const runs: RunReport[] = []
  for (const x of list) {
    const s = known.get(serverOf(x))
    const schedule = typeof x.schedule === 'string' ? x.schedule : ''
    if (!s || !schedule || (typeof x.ok !== 'boolean' && x.skipped !== true)) {
      rejected.push(serverOf(x))
      continue
    }
    const end = pick(x, 'finishedAt', 'finished_at')
    runs.push({
      serverId: s.id,
      daemonId: schedule.slice(0, 128),
      startedAt: when(pick(x, 'startedAt', 'started_at')),
      finishedAt: end === undefined || end === null ? null : when(end),
      ok: x.ok === true,
      skipped: x.skipped === true,
      error: typeof x.error === 'string' && x.error ? x.error.slice(0, 1000) : null,
    })
  }
  return c.json({ stored: await saveRuns(runs), rejected: [...new Set(rejected)] })
})

reports.post('/daemon/crashes', async (c) => {
  const node = c.get('node')
  const b = await body(c)
  const list = Array.isArray(b) || Array.isArray(b.crashes) ? batch(b, 'crashes', 100) : [b]
  const known = await serversOn(node.id, list.map(serverOf))
  const rejected: string[] = []
  const mine: { uuid: string; server: Known; report: CrashInput }[] = []
  for (const x of list) {
    const uuid = serverOf(x)
    const server = known.get(uuid)
    if (server) mine.push({ uuid, server, report: crashInput(x) })
    else rejected.push(uuid)
  }
  const ids = await saveCrashes(mine)
  if (!ids.length && rejected.length) throw notFound('Server')
  return c.json({ stored: ids.length, ids, rejected }, 201)
})
