import pkg from '../../package.json'
import type { UpdateNode, UpdateRun, Updates } from '../../contract/types'
import { daemonFor } from '../daemon/client'
import { isDemo } from '../demo/mode'
import { sql, type Sql } from './db'
import { ApiError, conflict } from './http'
import { ONLINE } from './nodes'
import { channelOf, fetchIndex, nextRelease, nodeRelease, ReleaseError, type Channel, type Release } from './releases'
import { ask, helper, helperStatus, pending, withdraw, type HelperStatus } from './updater'
import { newer, plainVersion, sameVersion } from './versions'

export const INSTALLED = pkg.version
const EVERY = 6 * 3_600_000
const AFTER_ERROR = 3_600_000
const HISTORY = 20

export const pace = { poll: 3_000, silent: 5 * 60_000, node: 25 * 60_000, pickup: 90_000, quiet: 90 * 60_000 }

export const cloud = () => process.env.IMPERIUM_CLOUD === '1'
export const checksForced = () => process.env.IMPERIUM_UPDATE_CHECKS === '0'

type Checks = { enabled: boolean; channel: Channel; triedAt: Date | null; checkedAt: Date | null; error: string | null; issuedAt: number; releases: Release[] }

export async function checks(db: Sql = sql): Promise<Checks> {
  const [r] = await db`select enabled, channel, tried_at, checked_at, error, issued_at, releases from update_checks`
  return {
    enabled: !checksForced() && !isDemo() && !cloud() && (r?.enabled ?? true),
    channel: (r?.channel as Channel | null) ?? channelOf(INSTALLED),
    triedAt: r?.tried_at ?? null,
    checkedAt: r?.checked_at ?? null,
    error: r?.error ?? null,
    issuedAt: Number(r?.issued_at ?? 0),
    releases: Array.isArray(r?.releases) ? r.releases : [],
  }
}

export async function saveChecks(v: { enabled?: boolean; channel?: Channel }, db: Sql = sql) {
  await db`insert into update_checks (id, enabled, channel) values (true, ${v.enabled ?? true}, ${v.channel ?? null})
    on conflict (id) do update set enabled = coalesce(${v.enabled ?? null}::boolean, update_checks.enabled), channel = coalesce(${v.channel ?? null}, update_checks.channel)`
}

export async function lookForReleases(db: Sql = sql) {
  await db`insert into update_checks (id, tried_at) values (true, now()) on conflict (id) do update set tried_at = now()`
  try {
    const index = await fetchIndex(INSTALLED)
    const [kept] = await db`update update_checks set checked_at = now(), error = null, issued_at = ${index.issuedAt}, releases = ${j(index.releases)}::text::jsonb where issued_at <= ${index.issuedAt} returning 1`
    if (!kept) throw new ReleaseError('The release list that came back is older than the last one, so it was not used.')
  } catch (e) {
    const why = e instanceof ReleaseError ? e.message : 'The release list could not be read.'
    await db`update update_checks set error = ${why}`
  }
  return checks(db)
}

export async function checkOnSchedule(db: Sql = sql, now = Date.now()) {
  const c = await checks(db)
  if (!c.enabled) return false
  const wait = c.error ? AFTER_ERROR : EVERY
  if (c.triedAt && now - c.triedAt.getTime() < wait) return false
  await lookForReleases(db)
  return true
}

const j = (v: unknown) => (v === null || v === undefined ? null : JSON.stringify(v))
const day = (t: string | null) => (t ? new Date(t) : null)
const iso = (t: Date | string | null | undefined) => (t ? new Date(t).toISOString() : null)

const runs = (db: Sql, id: string | null, limit = HISTORY) => db`
  select r.id::text, r.kind, r.from_version, r.to_version, r.state, r.step, r.steps, r.message, r.migrations, r.backup, r.nodes, r.started_at, r.finished_at, r.changed_at, u.username
  from update_runs r left join users u on u.id = r.actor_id
  where (${id}::uuid is null or r.id = ${id}::uuid) order by r.started_at desc limit ${limit}`

const runView = (r: any): UpdateRun => ({
  id: r.id,
  kind: r.kind,
  from: r.from_version,
  to: r.to_version,
  state: r.state,
  step: r.step,
  steps: r.steps,
  message: r.message,
  migrations: r.migrations,
  backup: r.backup,
  nodes: r.nodes,
  actor: r.username ?? null,
  startedAt: iso(r.started_at)!,
  finishedAt: iso(r.finished_at),
})

async function active(db: Sql = sql) {
  const [r] = await db`select id::text, kind, to_version, state, nodes, started_at, changed_at from update_runs where finished_at is null`
  return r as { id: string; kind: 'panel' | 'nodes'; to_version: string; state: string; nodes: UpdateNode[]; started_at: Date; changed_at: Date } | undefined
}

async function closed(id: string, db: Sql) {
  const [r] = await db`select kind, from_version, to_version, state, message, actor_id::text from update_runs where id = ${id}::uuid`
  if (r) await db`insert into audit_log (actor_id, action, target, before, after, ip) values (${r.actor_id}, 'updates.finish', ${r.to_version}, ${{ version: r.from_version }}, ${{ version: r.to_version, what: r.kind, result: r.state, ...(r.message ? { message: r.message } : {}) }}, null)`
}

async function end(id: string, state: UpdateRun['state'], message: string | null, db: Sql = sql) {
  const done = await db`update update_runs set state = ${state}, message = ${message}, finished_at = now(), changed_at = now() where id = ${id}::uuid and finished_at is null returning 1`
  if (done.length) await closed(id, db)
}

async function takeStatus(s: HelperStatus, db: Sql) {
  const [row] = await db`select state, finished_at from update_runs where id = ${s.id}::uuid and kind = 'panel'`
  if (!row) {
    await db`insert into update_runs (id, kind, from_version, to_version, state, step, steps, message, migrations, backup, started_at, finished_at)
      values (${s.id}::uuid, 'panel', ${s.from}, ${s.to}, ${s.state}, ${s.step}, ${j(s.steps)}::text::jsonb, ${s.message}, ${j(s.migrations)}::text::jsonb, ${j(s.backup)}::text::jsonb, ${day(s.startedAt)}, ${day(s.finishedAt)})
      on conflict do nothing`
    return
  }
  if (row.finished_at && row.state === s.state) return
  if (row.finished_at && !s.finishedAt) return
  await db`update update_runs set state = ${s.state}, step = ${s.step}, steps = ${j(s.steps)}::text::jsonb, message = ${s.message}, migrations = ${j(s.migrations)}::text::jsonb, backup = ${j(s.backup)}::text::jsonb,
    from_version = coalesce(nullif(${s.from}, ''), from_version), finished_at = ${day(s.finishedAt)},
    changed_at = case when step is distinct from ${s.step} then now() else changed_at end
    where id = ${s.id}::uuid`
  if (s.finishedAt) await closed(s.id, db)
}

const SILENT = 'The updater on this machine did not answer. On the machine, run: systemctl status imperium-updater.path'

export async function reconcile(db: Sql = sql, now = Date.now()) {
  const s = await helperStatus()
  if (s) await takeStatus(s, db)
  const run = await active(db)
  if (!run || run.kind !== 'panel') return
  if (s?.id === run.id) {
    if (now - run.changed_at.getTime() > pace.quiet) await end(run.id, 'stuck', 'There has been no news from the updater for over an hour. On the machine, run: sudo imperium-updater status', db)
    return
  }
  const age = now - run.started_at.getTime()
  if (age > ((await pending()) ? pace.pickup : pace.pickup * 2)) {
    await withdraw()
    await end(run.id, 'failed', SILENT, db)
  }
}

async function claim(kind: 'panel' | 'nodes', from: string, to: string, nodes: UpdateNode[], actor: string) {
  const [moving] = await sql`select 1 from server_transfers where finished_at is null limit 1`
  if (moving) throw conflict('A server is moving to another node. Wait for it to finish.')
  const [saving] = await sql`select 1 from backups where completed_at is null and created_at > now() - interval '2 hours' limit 1`
  if (saving) throw conflict('A backup is running. Wait for it to finish.')
  const [working] = await sql`select kind from server_work where finished_at is null and lease_until > now() limit 1`
  if (working) throw conflict('A server is being installed, restored or changed. Wait for it to finish.')
  const [row] = await sql`insert into update_runs (kind, from_version, to_version, nodes, actor_id) values (${kind}, ${from}, ${to}, ${j(nodes)}::text::jsonb, ${actor}) on conflict do nothing returning id::text`
  if (!row) throw conflict('An update is already running. Wait for it to finish.')
  return row.id as string
}

export async function startPanel(version: string, actor: string) {
  await reconcile()
  const h = await helper()
  if (!h) throw new ApiError(409, 'no_updater', 'This panel can not update itself. Follow the manual steps on this page.')
  const c = await checks()
  const next = nextRelease(c.releases, INSTALLED, c.channel)
  if (!next || next.version !== version) throw conflict('That is not the version on offer any more. Check for updates and try again.')
  if (next.layout > h.layout) throw conflict(`${version} changes how Imperium is set up. Run the installer again on the machine to get it.`)
  const id = await claim('panel', INSTALLED, version, [], actor)
  try {
    await ask(id, version)
  } catch {
    await end(id, 'failed', 'The panel could not pass the request to the updater on this machine.')
    throw new ApiError(503, 'no_updater', 'The panel could not reach the updater on this machine.')
  }
  return id
}

type NodeRow = { id: string; name: string; version: string | null; online: boolean; self_update: boolean }

const nodeRows = (db: Sql = sql) => db`
  select id::text, name, daemon_version as version, coalesce(last_seen_at > now() - ${ONLINE}::interval, false) and not maintenance as online, coalesce((facts->>'selfUpdate')::boolean, false) as self_update
  from nodes where token_enc is not null and api_url is not null order by name` as Promise<NodeRow[]>

const behind = (n: NodeRow, target: string) => !n.version || newer(target, n.version)

export async function startNodes(ids: string[], actor: string) {
  await reconcile()
  const c = await checks()
  const target = nodeRelease(c.releases, INSTALLED)
  if (!target) throw conflict('There is no signed daemon release for the version this panel runs.')
  const rows = (await nodeRows()).filter((n) => ids.includes(n.id))
  if (rows.length !== ids.length) throw conflict('One of those nodes is gone or not connected. Reload the page and try again.')
  for (const n of rows) {
    if (!behind(n, target.version)) throw conflict(`${n.name} already runs ${target.version}.`)
    if (!n.online) throw conflict(`${n.name} is offline or in maintenance.`)
    if (!n.self_update) throw conflict(`The daemon on ${n.name} can not update itself yet. Update it by hand once.`)
  }
  const nodes: UpdateNode[] = ids.map((id) => {
    const n = rows.find((r) => r.id === id)!
    return { id, name: n.name, from: n.version && plainVersion(n.version), state: 'waiting', error: null }
  })
  const id = await claim('nodes', INSTALLED, target.version, nodes, actor)
  void rollNodes()
  return id
}

type System = { version?: string; update?: { state?: string; to?: string | null; error?: string | null } }
type Outcome = { ok: true } | { ok: false; error: string }

const why = (e: unknown) => (e instanceof ApiError ? e.message : 'The node did not answer.')

async function updateNode(id: string, version: string, fresh: boolean): Promise<Outcome> {
  if (fresh) {
    try {
      await (await daemonFor(id)).call('POST', '/api/system/update', { version })
    } catch (e) {
      return { ok: false, error: why(e) }
    }
  }
  const started = Date.now()
  let heard = Date.now()
  while (Date.now() - started < pace.node) {
    await Bun.sleep(pace.poll)
    let sys: System
    try {
      sys = await (await daemonFor(id)).call<System>('GET', '/api/system', undefined, undefined, 10_000)
      heard = Date.now()
    } catch {
      if (Date.now() - heard > pace.silent) return { ok: false, error: 'The node did not come back after the update. On the node, run: journalctl -u imperiumd' }
      continue
    }
    const state = sys.update?.state ?? ''
    if (['downloading', 'restarting', 'trial'].includes(state)) continue
    if (typeof sys.version === 'string' && sameVersion(sys.version, version)) {
      await sql`update nodes set daemon_version = ${sys.version.slice(0, 64)}, last_seen_at = now() where id = ${id}`
      return { ok: true }
    }
    if (state === 'failed' || state === 'rolled_back') return { ok: false, error: sys.update?.error?.slice(0, 500) || 'The node went back to its previous version.' }
    return { ok: false, error: 'The node stopped updating without saying why.' }
  }
  return { ok: false, error: 'The node took too long to update.' }
}

let rolling = false

export async function rollNodes() {
  if (rolling) return
  rolling = true
  try {
    const run = await active()
    if (!run || run.kind !== 'nodes') return
    const nodes = run.nodes
    const save = () => sql`update update_runs set state = 'running', nodes = ${j(nodes)}::text::jsonb, changed_at = now() where id = ${run.id}::uuid and finished_at is null`
    for (const n of nodes) {
      if (n.state === 'done') continue
      const fresh = n.state === 'waiting'
      n.state = 'running'
      await save()
      const r = await updateNode(n.id, run.to_version, fresh)
      n.state = r.ok ? 'done' : 'failed'
      n.error = r.ok ? null : r.error
      if (!r.ok) for (const rest of nodes) if (rest.state === 'waiting') rest.state = 'skipped'
      await save()
      if (!r.ok) return await end(run.id, 'failed', `${n.name}: ${r.error}`)
    }
    await end(run.id, 'done', null)
  } catch (e) {
    console.error(`node updates stopped: ${e instanceof Error ? e.message : e}`)
  } finally {
    rolling = false
  }
}

export async function updateJobs(db: Sql = sql) {
  if (cloud() || isDemo()) return {}
  await reconcile(db)
  void rollNodes()
  return { checked: process.env.NODE_ENV === 'test' ? false : await checkOnSchedule(db) }
}

export async function withdrawnNow() {
  const hit = (await checks()).releases.find((r) => sameVersion(r.version, INSTALLED) && r.withdrawn)
  return hit ? { version: INSTALLED, reason: hit.withdrawn ?? '' } : null
}

export async function overview(userId: string): Promise<Updates> {
  if (!isDemo()) await reconcile()
  const [c, h, rows, history, [u]] = await Promise.all([
    checks(),
    helper(),
    nodeRows(),
    runs(sql, null),
    sql`select password_hash is not null as password, exists (select 1 from passkeys where user_id = users.id) as passkey from users where id = ${userId}`,
  ])
  const next = nextRelease(c.releases, INSTALLED, c.channel)
  const target = nodeRelease(c.releases, INSTALLED)
  const list: UpdateRun[] = history.map(runView)
  return {
    installed: INSTALLED,
    withdrawn: c.releases.find((r) => sameVersion(r.version, INSTALLED))?.withdrawn ?? null,
    helper: !!h,
    panelHere: !!h?.services.includes('panel'),
    checks: { enabled: c.enabled, forcedOff: checksForced() || isDemo(), channel: c.channel, checkedAt: iso(c.checkedAt), error: c.error },
    latest: next && { version: next.version, channel: next.channel, releasedAt: new Date(next.releasedAt * 1000).toISOString(), notes: next.notes, needsInstaller: !!h && next.layout > h.layout },
    nodeTarget: target?.version ?? null,
    nodes: rows.map((n) => ({ id: n.id, name: n.name, version: n.version && plainVersion(n.version), online: n.online, behind: !!target && behind(n, target.version), selfUpdate: n.self_update })),
    current: list.find((r) => !r.finishedAt) ?? null,
    history: list.filter((r) => r.finishedAt),
    confirm: { password: !!u?.password, passkey: !!u?.passkey },
  }
}
