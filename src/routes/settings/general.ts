import { Hono } from 'hono'
import type { Activity, UsagePoint } from '../../../contract/types'
import { sql, type Sql } from '../../lib/db'
import { ApiError, bad, body, bool, conflict, forbidden, str } from '../../lib/http'
import { featuresOf } from '../../lib/node-features'
import { lossesOf } from '../../lib/losses'
import { deleteServers } from '../../lib/removal'
import { sendSpec } from '../../lib/spec'
import { syncStateVars } from '../../lib/state-vars'
import { access, can, log, type Access } from '../../lib/servers'
import { startInstall, stopFirst } from '../../lib/swap'
import { claim } from '../../lib/work'
import { daemon, ip, iso, powerOf, up } from './common'

export const general = new Hono()

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

function icon(v: unknown): string | null {
  if (v === null) return null
  if (typeof v !== 'string') throw bad('The icon must be a PNG image.', 'icon')
  const m = v.match(/^data:image\/png;base64,([A-Za-z0-9+/]+={0,2})$/)
  if (!m) throw bad('The icon must be a PNG image.', 'icon')
  const bytes = Buffer.from(m[1]!, 'base64')
  if (bytes.length > 64 * 1024) throw bad('The icon must be 64 KiB or smaller.', 'icon')
  if (bytes.length < 8 || PNG.some((b, i) => bytes[i] !== b)) throw bad('The icon must be a PNG image.', 'icon')
  return v
}

const ICON_FILE = 'server-icon.png'

async function placeIcon(a: Access, data: string | null): Promise<{ written: boolean; reason: string | null }> {
  if (a.server.game !== 'minecraft') return { written: false, reason: null }
  const at = `/api/servers/${a.server.uuid}/files`
  try {
    const d = await daemon(a)
    if (data === null) {
      await d.call('POST', `${at}/delete`, { root: '/', files: [ICON_FILE] })
      return { written: true, reason: null }
    }
    const bytes = Buffer.from(data.slice(data.indexOf(',') + 1), 'base64')
    if (bytes.length < 24 || bytes.readUInt32BE(16) !== 64 || bytes.readUInt32BE(20) !== 64) return { written: false, reason: 'Minecraft only shows icons of exactly 64 by 64 pixels, so players do not see this one.' }
    await d.raw('POST', `${at}/write`, new Uint8Array(bytes), { file: ICON_FILE })
    return { written: true, reason: null }
  } catch (e) {
    if (!(e instanceof ApiError)) throw e
    if (data === null && e.status === 404) return { written: true, reason: null }
    return { written: false, reason: `The panel has the icon, but the server did not get it. ${e.message}` }
  }
}

general.patch('/servers/:id/settings', async (c) => {
  const a = await access(c, 'settings.rename')
  const b = await body(c)
  const changes: Record<string, unknown> = {}
  if (b.name !== undefined) changes.name = str(b.name, 'name', { min: 1, max: 64 })
  if (b.description !== undefined) changes.description = str(b.description, 'description', { max: 500, optional: true })
  if (b.icon !== undefined) changes.icon = icon(b.icon)
  if (b.autoUpdate !== undefined) changes.autoUpdate = bool(b.autoUpdate, 'autoUpdate')
  if (b.crashRestart !== undefined) changes.crashRestart = bool(b.crashRestart, 'crashRestart')
  if (!Object.keys(changes).length) throw bad('Nothing to change.')
  const [before] = await sql`select crash_restart from servers where id = ${a.server.id}`
  const [row] = await sql`
    update servers set
      name = coalesce(${(changes.name as string) ?? null}, name),
      description = coalesce(${(changes.description as string) ?? null}, description),
      icon = case when ${'icon' in changes} then ${(changes.icon as string | null) ?? null} else icon end,
      auto_update = coalesce(${(changes.autoUpdate as boolean | undefined) ?? null}::boolean, auto_update),
      crash_restart = coalesce(${(changes.crashRestart as boolean | undefined) ?? null}::boolean, crash_restart),
      updated_at = now()
    where id = ${a.server.id} returning name, description, icon, auto_update, crash_restart`
  let synced = true
  const auto = changes.autoUpdate === undefined ? null : await syncStateVars(sql, a.server.id, 'steam', { autoUpdate: changes.autoUpdate })
  if (auto) synced = auto.synced
  if (row.crash_restart !== before.crash_restart) synced = (await sendSpec(a.server.id, sql, { anyError: true })).synced
  const serverIcon = 'icon' in changes ? await placeIcon(a, row.icon) : null
  await log(a, 'server.settings', row.name, { changed: Object.keys(changes) }, ip(c))
  return c.json({ name: row.name, description: row.description, icon: row.icon, autoUpdate: row.auto_update, crashRestart: row.crash_restart, autoUpdateVariable: auto?.applied.autoUpdate ?? null, serverIcon, synced })
})

general.get('/servers/:id/sftp', async (c) => {
  const a = await access(c, 'files.sftp')
  const [n] = await sql`select n.fqdn, n.facts, n.sftp_port from servers s join nodes n on n.id = s.node_id where s.id = ${a.server.id}`
  const f = (n?.facts ?? {}) as Record<string, unknown>
  const nested = f.sftp && typeof f.sftp === 'object' ? (f.sftp as { port?: unknown; enabled?: unknown; fingerprint?: unknown; passwords?: unknown }) : null
  const port = [n.sftp_port, nested?.port, f.sftp_port, f.sftpPort].map(Number).find((x) => Number.isInteger(x) && x > 0 && x < 65536)
  const known = featuresOf(f)
  const ready = nested?.enabled !== false && (known === null || known.includes('sftp-panel'))
  return c.json({
    host: n.fqdn as string,
    port: port ?? 2022,
    username: `${a.user.username}.${a.server.short_id}`,
    fingerprint: typeof nested?.fingerprint === 'string' ? nested.fingerprint : null,
    passwords: nested?.passwords !== 'refused',
    ready,
    message: ready ? null : nested?.enabled === false ? 'SFTP is turned off on this node.' : 'The daemon on this node is too old to let people sign in over SFTP. An admin has to update it.',
  })
})

general.get('/servers/:id/losses', async (c) => {
  const a = await access(c, 'settings.delete')
  if (!a.owner && !a.user.admin) throw forbidden('Only the owner can delete this server.')
  return c.json(await lossesOf(a.server.id))
})

general.delete('/servers/:id', async (c) => {
  const a = await access(c, 'settings.delete')
  if (!a.owner && !a.user.admin) throw forbidden('Only the owner can delete this server.')
  const force = c.req.query('force') === '1'
  if (force && !a.user.admin) throw forbidden('Only an admin can delete a server while its node is away.')
  const locked = c.req.query('locked') === '1'
  const { waiting } = await deleteServers(a.server.id, { force, locked, write: (tx) => tx`insert into activity (server_id, actor_id, event, subject, properties, ip) values (null, ${a.user.id}, 'server.delete', ${a.server.name}, ${{ server: a.server.short_id, ...(force ? { force } : {}), ...(locked ? { lockedBackups: true } : {}) }}, ${ip(c) ?? null})` })
  return waiting ? c.json({ waiting }) : c.body(null, 204)
})

general.get('/servers/:id/activity', async (c) => {
  const a = await access(c, 'activity.read')
  const before = c.req.query('before')
  const event = c.req.query('event')?.trim() ?? ''
  const limit = Math.min(100, Math.max(1, Number(c.req.query('limit')) || 50))
  if (before !== undefined && !/^\d{1,18}$/.test(before)) throw bad('before must be an activity id.', 'before')
  const rows = await sql`
    select a.id::text, a.event, a.subject, a.properties, host(a.ip) as ip, a.created_at, a.actor_kind, u.username
    from activity a left join users u on u.id = a.actor_id
    where a.server_id = ${a.server.id}
      and (${before ?? null}::bigint is null or a.id < ${before ?? null}::bigint)
      and (${event} = '' or starts_with(a.event, ${event}))
    order by a.id desc limit ${limit + 1}`
  const items: Activity[] = rows.slice(0, limit).map((r: any) => ({
    id: r.id,
    event: r.event,
    subject: r.subject,
    actor: r.username ? { kind: r.actor_kind, name: r.username } : r.actor_kind === 'user' ? null : { kind: r.actor_kind, name: r.actor_kind === 'plugin' && typeof r.properties?.plugin === 'string' ? r.properties.plugin : r.actor_kind },
    properties: r.properties ?? {},
    ip: r.ip,
    at: iso(r.created_at)!,
  }))
  return c.json({ items, next: rows.length > limit ? items[items.length - 1]!.id : null })
})

const ranges = { '24h': { span: 86400, step: 300 }, '7d': { span: 7 * 86400, step: 3600 }, '30d': { span: 30 * 86400, step: 6 * 3600 } } as const

general.get('/servers/:id/usage', async (c) => {
  const a = await access(c, 'usage.read')
  const range = (c.req.query('range') ?? '24h') as keyof typeof ranges
  const spec = ranges[range]
  if (!spec) throw bad('range must be 24h, 7d or 30d.', 'range')
  const rows = await sql`
    with b as (
      select generate_series(
        date_bin(make_interval(secs => ${spec.step}), now() - make_interval(secs => ${spec.span - spec.step}), timestamptz 'epoch'),
        date_bin(make_interval(secs => ${spec.step}), now(), timestamptz 'epoch'),
        make_interval(secs => ${spec.step})) as t
    ), s as (
      select date_bin(make_interval(secs => ${spec.step}), at, timestamptz 'epoch') as t,
        avg(cpu_pct) as cpu, max(coalesce(cpu_peak, cpu_pct)) as cpu_peak, avg(mem_mib) as mem,
        (array_agg(disk_mib order by at desc) filter (where disk_mib is not null))[1] as disk,
        sum(rx_bytes) as rx, sum(tx_bytes) as tx, max(players) as players
      from usage_samples
      where server_id = ${a.server.id} and at > now() - make_interval(secs => ${spec.span + spec.step})
      group by 1
    )
    select b.t, s.cpu, s.cpu_peak, s.mem, s.disk, s.rx, s.tx, s.players from b left join s on s.t = b.t order by b.t`
  const n = (v: unknown) => (v === null || v === undefined ? null : Number(v))
  const r1 = (v: unknown) => (v === null || v === undefined ? null : Math.round(Number(v) * 10) / 10)
  const points: UsagePoint[] = rows.map((r: any) => ({ t: iso(r.t)!, cpu: r1(r.cpu), cpuPeak: r1(r.cpu_peak), mem: r1(r.mem), disk: n(r.disk), rx: n(r.rx), tx: n(r.tx), players: n(r.players) }))
  return c.json({ range, stepSecs: spec.step, points })
})

general.post('/servers/:id/reinstall', async (c) => {
  const a = await access(c, 'settings.reinstall')
  const b = await body(c)
  if (b.stop !== undefined && bool(b.stop, 'stop')) {
    can(a, 'power.stop')
    const w = await claim(a, { kind: 'reinstall', subject: a.server.name, steps: ['stop', 'install'] })
    const from = ip(c)
    w.run(async () => {
      await stopFirst(a)
      await sql.begin((tx) => w.hand('installing', 'install', null, tx as unknown as Sql))
      await startInstall(a)
      await log(a, 'server.reinstall', a.server.name, { stopped: true }, from)
    })
    return c.json({ task: w.id, state: 'running', status: null }, 202)
  }
  if (up(await powerOf(a).catch(() => 'offline'))) throw conflict('Stop the server before you reinstall it.', 'server_running')
  const w = await claim(a, { kind: 'reinstall', subject: a.server.name, steps: ['install'], status: 'installing' })
  try {
    await startInstall(a)
  } catch (e) {
    await w.drop()
    throw e
  }
  await log(a, 'server.reinstall', a.server.name, {}, ip(c))
  return c.json({ task: w.id, state: 'running', status: 'installing' }, 202)
})

general.post('/servers/:id/install/abort', async (c) => {
  const a = await access(c, 'settings.reinstall')
  if (a.server.status !== 'installing') throw conflict('Nothing is being installed on this server.')
  await (await daemon(a)).call('POST', `/api/servers/${a.server.uuid}/install/abort`)
  await log(a, 'server.install_abort', a.server.name, {}, ip(c))
  return c.json({ ok: true }, 202)
})
