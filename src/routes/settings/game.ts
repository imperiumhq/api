import { Hono } from 'hono'
import { daemonFor } from '../../daemon/client'
import { slotsUsed } from '../../lib/backups'
import { clearRemovals, queueServerDatabases } from '../../lib/databases'
import { sql, type Sql } from '../../lib/db'
import { imageList } from '../../lib/eggs'
import { offered } from '../../lib/games'
import { ApiError, bad, body, bool, conflict, int, notFound, str } from '../../lib/http'
import { keepSelfMade } from '../../lib/limits'
import { lockedCheck } from '../../lib/losses'
import { unreserved } from '../../lib/nodes'
import { access, log } from '../../lib/servers'
import { createOnDaemon, pushSpec, sendSpec } from '../../lib/spec'
import { changedOnly, currentState, syncStateVars } from '../../lib/state-vars'
import { queueDnsRemovals } from '../../lib/subdomains'
import { backupFor, mustBeOff, namesIn, putAway, startInstall, stillOff } from '../../lib/swap'
import { pickVersion } from '../../lib/template-version'
import { claim } from '../../lib/work'
import { daemon, has, ip, iso, list } from './common'

export const game = new Hono()

export const stateKeys = ['geyser', 'steam', 'cfx', 'workshop', 'rust', 'performance'] as const
const STATE_MAX = 32 * 1024

function stateKey(raw: string | undefined) {
  if (!raw || !(stateKeys as readonly string[]).includes(raw)) throw notFound('Game setting')
  return raw
}

game.get('/servers/:id/game-state/:key', async (c) => {
  const a = await access(c, 'settings.game')
  const key = stateKey(c.req.param('key'))
  const [r] = await sql`select value, updated_at from server_game_state where server_id = ${a.server.id} and key = ${key}`
  const current = await currentState(sql, a.server.id, key)
  return c.json({ key, value: r?.value ?? null, updatedAt: r ? iso(r.updated_at) : null, ...(current ? { current } : {}) })
})

game.put('/servers/:id/game-state/:key', async (c) => {
  const a = await access(c, 'settings.game')
  const key = stateKey(c.req.param('key'))
  const b = await body(c)
  if (!('value' in b) || b.value === undefined) throw bad('Send the value to save.', 'value')
  const value = b.value
  if (value === null || typeof value !== 'object') throw bad('The value must be an object or a list.', 'value')
  if (new TextEncoder().encode(JSON.stringify(value)).length > STATE_MAX) throw bad('That is too much to save. Keep it under 32 KiB.', 'value')
  const fields = b.fields === undefined || b.fields === null ? null : list(b.fields, 'fields', { max: 50, item: 64 })
  const passwords = has(c, a, 'databases.view-password')
  const { r, set } = await sql.begin(async (tx) => {
    const [was] = await tx`select value from server_game_state where server_id = ${a.server.id} and key = ${key} for update`
    const [r] = await tx`
      insert into server_game_state (server_id, key, value) values (${a.server.id}, ${key}, ${value as Record<string, unknown>})
      on conflict (server_id, key) do update set value = excluded.value, updated_at = now() returning value, updated_at`
    return { r, set: await syncStateVars(tx as unknown as Sql, a.server.id, key, changedOnly(key, value, was?.value, fields), { passwords }) }
  })
  await log(a, 'game.state', key, set.variables.length ? { variables: set.variables } : {}, ip(c))
  return c.json({ key, value: r.value, updatedAt: iso(r.updated_at), ...set })
})

async function template(ref: unknown, mine: string | null, field = 'template') {
  const id = typeof ref === 'number' ? String(ref) : typeof ref === 'string' ? ref.trim() : ''
  if (!/^\d{1,18}$/.test(id)) throw bad('Pick a game to switch to.', field)
  const [t] = await sql`select id::text, name, game, software, startup, images from templates where id = ${id}`
  if (!t || (mine !== null && t.id !== mine && !(await offered(t.id)))) throw bad('That game is not available on this panel.', field)
  const images = imageList(t.images).map((x) => x.image)
  if (!images.length) throw bad(`${t.name} has no images set up yet. Ask an admin.`, field)
  return { id: t.id as string, name: t.name as string, game: t.game as string, software: t.software as string, startup: t.startup as string, image: images[0]!, images }
}

const optBool = (v: unknown, field: string, fallback: boolean) => (v === undefined || v === null ? fallback : bool(v, field))

game.post('/servers/:id/game', async (c) => {
  const a = await access(c, 'settings.game')
  const b = await body(c)
  const [cur] = await sql`select image, template_id::text from servers where id = ${a.server.id}`
  const t = await template(b.template, a.user.admin ? null : cur.template_id)
  if (t.images.includes(cur.image)) t.image = cur.image
  const keepFiles = optBool(b.keepFiles, 'keepFiles', false)
  const backupFirst = optBool(b.backupFirst, 'backupFirst', true)
  const version = b.version === undefined || b.version === null || b.version === '' ? null : str(b.version, 'version', { max: 64 })
  const picked = await pickVersion(t, version)
  const w = await claim(a, { kind: 'game', subject: t.name, steps: [...(backupFirst ? ['backup'] : []), ...(keepFiles ? [] : ['files']), 'switch', 'install'] })
  try {
    await mustBeOff(a, 'Stop the server before switching games.')
    if (backupFirst) {
      const [s] = await sql`select backup_limit from servers where id = ${a.server.id}`
      if (Number(s.backup_limit) === 0) throw conflict('This server has no backups on its plan. Switch without a backup, or ask for a plan with backups.')
      if ((await slotsUsed(a.server.id)) >= Number(s.backup_limit)) throw conflict('Your backup slots are full. Delete a backup first, or switch without one.')
    }
  } catch (e) {
    await w.drop()
    throw e
  }
  const from = ip(c)
  w.run(async () => {
    const d = await daemon(a)
    const backup = backupFirst ? await backupFor(a, w, `Before switching to ${t.name}`) : null
    let trashed = true
    if (!keepFiles) {
      await w.step('files')
      const names = await namesIn(d, a, '/')
      await stillOff(a)
      await w.step('files', names.length > 0)
      trashed = await putAway(d, a, '/', names)
    }
    await w.step('switch')
    await stillOff(a)
    await sql.begin(async (tx) => {
      await tx`delete from server_variables where server_id = ${a.server.id}`
      await tx`update servers set template_id = ${t.id}, game = ${t.game}, software = ${t.software}, startup = ${t.startup}, image = ${t.image}, version = ${picked.label}, updated_at = now() where id = ${a.server.id}`
      for (const v of picked.values) await tx`insert into server_variables (server_id, variable_id, value) values (${a.server.id}, ${v.id}, ${v.value})`
      await w.hand('installing', 'install', { game: t.game, software: t.software, template: t.id, version, keepFiles, backup, goneForGood: !trashed }, tx as unknown as Sql)
      await pushSpec(a.server.id, tx)
    })
    await startInstall(a)
    await log(a, 'server.game', t.name, { template: t.id, keepFiles, backupFirst, ...(backup ? { backup } : {}) }, from)
  })
  return c.json({ task: w.id, state: 'running', status: 'installing', game: t.game, software: t.software, template: t.id }, 202)
})

const MIN = { memory: 512, disk: 1024, cpu: 50 }

type Limits = { memory_mib: number; disk_mib: number; cpu_pct: number; database_limit: number; backup_limit: number; port_limit: number }
const limitsView = (s: Limits) => ({ memoryMiB: Number(s.memory_mib), diskMiB: Number(s.disk_mib), cpuPct: Number(s.cpu_pct), databases: Number(s.database_limit), backups: Number(s.backup_limit), ports: Number(s.port_limit) })

game.post('/servers/:id/split', async (c) => {
  const a = await access(c, 'settings.split')
  const b = await body(c)
  const name = str(b.name, 'name', { min: 2, max: 64 })
  const memory = int(b.memoryMiB, 'memoryMiB', { min: MIN.memory })
  const disk = int(b.diskMiB, 'diskMiB', { min: MIN.disk })
  const cpuIn = b.cpuPct === undefined || b.cpuPct === null ? null : int(b.cpuPct, 'cpuPct', { min: 0 })
  const dbs = b.databases === undefined ? 0 : int(b.databases, 'databases', { min: 0 })
  const backups = b.backups === undefined ? 0 : int(b.backups, 'backups', { min: 0 })
  const ports = b.ports === undefined ? 0 : int(b.ports, 'ports', { min: 0 })
  const made = await sql.begin(async (tx) => {
    const [p] = await tx`select id::text, parent_id, owner_id::text, template_id::text, allocation_id::text, memory_mib, disk_mib, cpu_pct, database_limit, backup_limit, port_limit from servers where id = ${a.server.id} for update`
    const [place] = await tx`select n.name, n.maintenance from nodes n where n.id = ${a.server.node_id}`
    if (place?.maintenance && !a.user.admin) throw conflict(`${place.name} is under maintenance, so no new servers are made on it right now.`)
    if (p.parent_id) throw conflict("A split server can't be split again. Split the main server instead.")
    const t = await template(b.template === undefined || b.template === null || b.template === '' ? p.template_id : b.template, a.user.admin ? null : p.template_id)
    const pm = Number(p.memory_mib)
    const pd = Number(p.disk_mib)
    const pc = Number(p.cpu_pct)
    if (pm - memory < MIN.memory) throw bad(`Leave at least ${MIN.memory} MiB of memory for this server. You can give up to ${Math.max(0, pm - MIN.memory)} MiB.`, 'memoryMiB')
    if (pd - disk < MIN.disk) throw bad(`Leave at least ${MIN.disk} MiB of disk for this server. You can give up to ${Math.max(0, pd - MIN.disk)} MiB.`, 'diskMiB')
    let cpu = cpuIn ?? 0
    if (pc > 0) {
      if (cpuIn === null) cpu = Math.max(MIN.cpu, Math.floor(pc / 2 / 25) * 25)
      if (cpu < MIN.cpu) throw bad(`Give the new server at least ${MIN.cpu}% CPU.`, 'cpuPct')
      if (pc - cpu < MIN.cpu) throw bad(`Leave at least ${MIN.cpu}% CPU for this server. You can give up to ${Math.max(0, pc - MIN.cpu)}%.`, 'cpuPct')
    }
    const [used] = await tx`select
      (select count(*)::int from server_databases where server_id = ${p.id}) as dbs,
      (select count(*)::int from backups where server_id = ${p.id} and ok is distinct from false and (source = 'manual' or locked)) as backups,
      (select count(*)::int from allocations where server_id = ${p.id} and id is distinct from ${p.allocation_id}) as ports`
    const room = (have: number, inUse: number, want: number, what: string, field: string) => {
      if (have - want < inUse) throw bad(`This server uses ${inUse} of its ${have} ${what}, so you can give up to ${Math.max(0, have - inUse)}.`, field)
    }
    room(Number(p.database_limit), used.dbs, dbs, 'databases', 'databases')
    room(Number(p.backup_limit), used.backups, backups, 'backups', 'backups')
    room(Number(p.port_limit), used.ports, ports, 'extra ports', 'ports')
    const [pip] = await tx`select host(ip) as ip from allocations where id = ${p.allocation_id}`
    const [free] = await tx`
      select id::text from allocations where node_id = ${a.server.node_id} and server_id is null and not dedicated and ${unreserved}
      order by (host(ip) = ${pip?.ip ?? null}) desc nulls last, port limit 1 for update skip locked`
    if (!free) throw conflict('This node has no free ports for the new server. Ask an admin to add more.')
    const [child] = await tx`
      insert into servers (owner_id, node_id, template_id, parent_id, allocation_id, name, game, software, status, memory_mib, disk_mib, cpu_pct, database_limit, backup_limit, port_limit, startup, image)
      values (${p.owner_id}, ${a.server.node_id}, ${t.id}, ${p.id}, ${free.id}, ${name}, ${t.game}, ${t.software}, 'installing', ${memory}, ${disk}, ${pc > 0 ? cpu : cpuIn ?? 0}, ${dbs}, ${backups}, ${ports}, ${t.startup}, ${t.image})
      returning id::text, uuid::text, short_id`
    await tx`update allocations set server_id = ${child.id} where id = ${free.id}`
    if (!a.user.admin) await keepSelfMade(tx as unknown as Sql, p.id, child.id)
    const [parent] = await tx`
      update servers set memory_mib = memory_mib - ${memory}, disk_mib = disk_mib - ${disk}, cpu_pct = case when cpu_pct > 0 then cpu_pct - ${cpu} else 0 end,
        database_limit = database_limit - ${dbs}, backup_limit = backup_limit - ${backups}, port_limit = port_limit - ${ports}, updated_at = now()
      where id = ${p.id} returning memory_mib, disk_mib, cpu_pct, database_limit, backup_limit, port_limit`
    await createOnDaemon(child.id, tx)
    const d = await daemon(a)
    try {
      await pushSpec(a.server.id, tx)
    } catch (e) {
      await d.call('DELETE', `/api/servers/${child.uuid}`).catch(() => {})
      throw e
    }
    const [cl] = await tx`select memory_mib, disk_mib, cpu_pct, database_limit, backup_limit, port_limit from servers where id = ${child.id}`
    return { child: { id: child.short_id as string, uuid: child.uuid as string, name, game: t.game, software: t.software, status: 'installing', limits: limitsView(cl) }, parent: limitsView(parent) }
  })
  await log(a, 'server.split', name, { child: made.child.id, memoryMiB: memory, diskMiB: disk }, ip(c))
  return c.json(made, 201)
})

game.delete('/servers/:id/split/:child', async (c) => {
  const a = await access(c, 'settings.split')
  const ref = c.req.param('child')
  const [k] = await sql`select id::text, uuid::text, short_id, name from servers where parent_id = ${a.server.id} and (short_id = ${ref} or uuid::text = ${ref})`
  if (!k) throw notFound('Split server')
  const grandkids = await sql`select 1 from servers where parent_id = ${k.id} limit 1`
  if (grandkids.length) throw conflict('Remove the servers split from this one first.')
  await lockedCheck([k.id], c.req.query('locked') === '1')
  await (await daemonFor(a.server.node_id)).call('DELETE', `/api/servers/${k.uuid}`)
  const parent = await sql.begin(async (tx) => {
    await tx`select id from servers where id = ${a.server.id} for update`
    const [ch] = await tx`select memory_mib, disk_mib, cpu_pct, database_limit, backup_limit, port_limit from servers where id = ${k.id} for update`
    if (!ch) throw notFound('Split server')
    await tx`update allocations set server_id = null, note = '' where server_id = ${k.id}`
    await queueServerDatabases(tx as unknown as Sql, [k.id])
    await queueDnsRemovals(tx as unknown as Sql, [k.id])
    await tx`delete from servers where id = ${k.id}`
    const [p] = await tx`
      update servers set memory_mib = memory_mib + ${ch.memory_mib}, disk_mib = disk_mib + ${ch.disk_mib}, cpu_pct = case when cpu_pct > 0 then cpu_pct + ${ch.cpu_pct} else 0 end,
        database_limit = database_limit + ${ch.database_limit}, backup_limit = backup_limit + ${ch.backup_limit}, port_limit = port_limit + ${ch.port_limit}, updated_at = now()
      where id = ${a.server.id} returning memory_mib, disk_mib, cpu_pct, database_limit, backup_limit, port_limit`
    await sendSpec(a.server.id, tx as unknown as Sql, { anyError: true })
    return p
  }).catch(async (e: unknown) => {
    if (e instanceof ApiError) throw e
    throw new ApiError(502, 'split_merge', 'The split server was removed from the node, but giving its resources back failed. Ask an admin to check the limits.')
  })
  void clearRemovals().catch(() => {})
  await log(a, 'server.merge', k.name, { child: k.short_id }, ip(c))
  return c.json({ parent: limitsView(parent) })
})

