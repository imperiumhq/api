import { daemonFor } from '../../daemon/client'
import { fingerprintOf, placeOf, plainOf, readCertificate } from '../../daemon/place'
import { forgetSecure } from '../../daemon/secure'
import { hash, open, seal, token } from '../crypto'
import { sql, type Sql } from '../db'
import { ApiError, bad, conflict, notFound } from '../http'
import { fetchAt } from '../net'
import { TOKEN_PREFIX, goodNonce, newNonce, nodeKey } from '../node-sign'
import { fits, ONLINE } from '../nodes'
import { resendSchedules } from '../schedules'
import { httpUrl } from '../settings'
import { specs } from '../spec'
import { reveal } from './crypt'
import { reach } from './flow'
import { j, keysOf, loadTables, needOpen, type ImportRow } from './store'
import { num } from './tables'
import type { Machine, TakeoverState } from './types'

const HOURS = 48
const states: TakeoverState[] = ['checked', 'moving', 'partly', 'done', 'failed', 'rolling_back', 'rolled_back']
const places = ['wings', 'moving', 'imperium', 'failed']

export async function machines(r: ImportRow): Promise<Machine[]> {
  const nodes = await sql`
    select n.id::text, n.name, n.fqdn, n.token_enc is not null as linked, coalesce(n.last_seen_at > now() - ${ONLINE}::interval, false) as online, t.state, t.servers, t.message, t.changed_at, t.expires_at
    from ptero_links l join nodes n on n.id = l.target left join ptero_takeovers t on t.node_id = n.id and t.import_id = ${r.id}::uuid
    where l.kind = 'node' and l.import_id = ${r.id}::uuid order by n.name`
  const servers = await sql`
    select s.short_id, s.uuid::text, s.name, s.node_id::text, m.from_node::text, m.to_node::text, m.state as move, m.error, m.bytes, nt.name as to_name
    from ptero_links l join servers s on s.id = l.target left join ptero_moves m on m.server_id = s.id left join nodes nt on nt.id = m.to_node
    where l.kind = 'server' and l.import_id = ${r.id}::uuid order by s.name, s.id`
  return nodes.map((n: any): Machine => {
    const said = (n.servers ?? {}) as Record<string, { state?: string; note?: string }>
    return {
      id: n.id,
      name: n.name,
      fqdn: n.fqdn,
      linked: n.linked,
      online: n.linked && n.online,
      canSend: !n.linked,
      takeover: n.state ? { state: n.state, message: n.message, changedAt: new Date(n.changed_at).toISOString(), expiresAt: new Date(n.expires_at).toISOString() } : null,
      servers: servers.filter((s: any) => s.node_id === n.id || (s.from_node === n.id && s.move !== 'put_back')).map((s: any) => {
        const base = { id: s.short_id as string, uuid: s.uuid as string, name: s.name as string, bytes: Number(s.bytes ?? 0) }
        if (s.from_node === n.id && s.move === 'sending') return { ...base, state: 'moving' as const, note: `Moving to ${s.to_name}` }
        if (s.from_node === n.id && s.move === 'failed') return { ...base, state: 'failed' as const, note: s.error }
        if (s.node_id !== n.id) return { ...base, state: 'elsewhere' as const, note: `Now on ${s.to_name}` }
        const at = said[s.uuid]
        const state = at?.state && places.includes(at.state) ? (at.state as 'wings' | 'moving' | 'imperium' | 'failed') : n.linked && !n.state ? 'imperium' : 'wings'
        return { ...base, state, note: at?.note ?? null }
      }),
    }
  })
}

export async function makeTakeover(nodeId: string, actor: string) {
  const r = await needOpen(['imported'])
  const [n] = await sql`select n.id::text, n.name, n.token_enc is not null as linked, t.state from ptero_links l join nodes n on n.id = l.target left join ptero_takeovers t on t.node_id = n.id where l.kind = 'node' and n.id = ${nodeId} and l.import_id = ${r.id}::uuid`
  if (!n) throw notFound('Machine')
  if (n.state === 'done') throw conflict(`${n.name} runs Imperium already.`)
  if (n.linked && !n.state) throw conflict(`${n.name} is connected to Imperium already.`)
  const t = TOKEN_PREFIX + token()
  await sql`insert into ptero_takeovers (node_id, import_id, token_hash, token_enc, expires_at, created_by) values (${nodeId}, ${r.id}::uuid, ${hash(t)}, ${await seal(t)}, now() + make_interval(hours => ${HOURS}), ${actor})
    on conflict (node_id) do update set token_hash = excluded.token_hash, token_enc = excluded.token_enc, expires_at = excluded.expires_at, import_id = excluded.import_id, created_by = excluded.created_by, changed_at = now(),
      state = case when ptero_takeovers.state in ('rolled_back', 'failed', 'checked', 'paired') then 'waiting' else ptero_takeovers.state end`
  return { token: t, name: n.name as string }
}

export type Takeover = { node_id: string; uuid: string; name: string; fqdn: string; state: TakeoverState; servers: Record<string, unknown>; created_by: string | null; own: boolean }

async function byNodeKey(given: string): Promise<Takeover | null> {
  const m = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.(.+)$/.exec(given)
  if (!m) return null
  const [t] = await sql`select t.node_id::text, n.uuid::text, n.name, n.fqdn, t.state, t.servers, t.created_by::text, n.token_enc from ptero_takeovers t join nodes n on n.id = t.node_id where n.uuid = ${m[1]!}::uuid and n.token_enc is not null`
  if (!t) return null
  const { token_enc, ...rest } = t
  const real = await open(new Uint8Array(token_enc)).catch(() => '')
  return real && hash(real) === hash(m[2]!) ? ({ ...rest, own: true } as Takeover) : null
}

export async function byNode(nodeId: string): Promise<Takeover | null> {
  const [t] = await sql`select t.node_id::text, n.uuid::text, n.name, n.fqdn, t.state, t.servers, t.created_by::text from ptero_takeovers t join nodes n on n.id = t.node_id where t.node_id = ${nodeId}`
  return t ? ({ ...t, own: true } as Takeover) : null
}

const denied = () => new ApiError(401, 'takeover_token', 'That token is wrong or too old. Open the import in the panel and copy the command again.')

async function byHash(tokenHash: string, late: boolean) {
  const [t] = await sql`
    select t.node_id::text, n.uuid::text, n.name, n.fqdn, t.state, t.servers, t.created_by::text, t.token_enc from ptero_takeovers t join nodes n on n.id = t.node_id
    where t.token_hash = ${tokenHash} and t.state <> 'done' and (t.expires_at > now() or (${late} and t.state <> 'waiting' and t.changed_at > now() - interval '60 days'))`
  if (!t) throw denied()
  const { token_enc, ...rest } = t
  return { takeover: { ...rest, own: false } as Takeover, sealed: token_enc ? new Uint8Array(token_enc) : null }
}

export async function byCommand(tokenHash: string, late: boolean): Promise<{ takeover: Takeover; token: string }> {
  const { takeover, sealed } = await byHash(tokenHash, late)
  const token = sealed && (await open(sealed).catch(() => null))
  if (!token) throw denied()
  return { takeover, token }
}

export async function refuseReadable(header: string | undefined): Promise<void> {
  const given = header?.startsWith('Bearer ') ? header.slice(7).trim() : ''
  if (!given.startsWith(TOKEN_PREFIX)) return
  await sql`update ptero_takeovers set token_hash = ${hash(token())}, token_enc = null, expires_at = now() where token_hash = ${hash(given)}`
  throw new ApiError(422, 'update_daemon', 'This version of imperiumd would get the key of the machine readable, because the panel only has http. That command no longer works. Update imperiumd or give the panel https, then copy a new command.')
}

export async function byToken(header: string | undefined, opts: { late?: boolean } = {}): Promise<Takeover> {
  if (!header?.startsWith('Bearer ')) throw denied()
  if (opts.late) {
    const own = await byNodeKey(header.slice(7).trim())
    if (own) return own
  }
  return (await byHash(hash(header.slice(7).trim()), !!opts.late)).takeover
}

const sameMachine = (t: Takeover, given: unknown) => {
  if (typeof given !== 'string' || given.toLowerCase() !== t.uuid) throw conflict(`This command is for ${t.name}, but the Wings on this machine belongs to another node. Copy the command of the right machine.`)
}

export async function takeoverPlan(t: Takeover, wingsUuid: unknown, facts: unknown) {
  sameMachine(t, wingsUuid)
  const list = await specs(t.node_id)
  const backups = await sql`select b.uuid::text, b.name, b.bytes, b.created_at, s.uuid::text as server from backups b join servers s on s.id = b.server_id where s.node_id = ${t.node_id} and b.on_node and b.ok and b.daemon_id = b.uuid::text`
  const kept = facts && typeof facts === 'object' && !Array.isArray(facts) ? j(facts) : '{}'
  await sql`update ptero_takeovers set facts = ${kept.length < 20_000 ? kept : '{}'}::text::jsonb, state = case when state = 'waiting' then 'checked' else state end, changed_at = now() where node_id = ${t.node_id}`
  return {
    node: { uuid: t.uuid, name: t.name, address: t.fqdn },
    servers: list.map(({ config: _, installed: __, ...s }) => s),
    backups: backups.map((b: any) => ({ server: b.server, id: b.uuid, bytes: Number(b.bytes ?? 0), createdAt: Math.floor(new Date(b.created_at).getTime() / 1000) })),
  }
}

const PAIR_AGAIN = 15

const busyHere = (servers: Record<string, unknown>) => Object.values(servers).some((s) => (s as { state?: unknown } | null)?.state === 'imperium')

export function mayPair(now: { state: TakeoverState; linked: boolean; justPaired: boolean; servers: Record<string, unknown> }) {
  if (busyHere(now.servers)) return false
  if (['waiting', 'checked', 'rolled_back'].includes(now.state)) return true
  if (now.state === 'failed') return !now.linked || now.justPaired
  return now.state === 'paired' && now.justPaired
}

function agreed(b: Record<string, unknown>, url: string, command: string) {
  if (!goodNonce(b.nonce)) throw bad('nonce must be 64 hexadecimal characters.', 'nonce')
  const cert = readCertificate(b.certificate)
  if (!cert) throw bad('certificate must be a certificate.', 'certificate')
  if (!url.startsWith('https://')) throw bad('apiUrl must be a full https address.', 'apiUrl')
  const nonce = newNonce()
  return { cert, nonce, key: nodeKey(command, b.nonce, nonce) }
}

export async function pair(t: Takeover, b: Record<string, unknown>, command: string | null = null) {
  sameMachine(t, b.wingsUuid)
  const url = typeof b.apiUrl === 'string' ? b.apiUrl.trim().replace(/\/+$/, '') : ''
  if (!httpUrl(url)) throw bad('apiUrl must be a full http or https address.', 'apiUrl')
  const safe = command === null ? null : agreed(b, url, command)
  const cert = safe?.cert ?? null
  const secret = safe?.key ?? token()
  const sealed = await seal(secret)
  const version = typeof b.version === 'string' ? b.version.slice(0, 64) : null
  const threads = typeof b.cpuThreads === 'number' && Number.isInteger(b.cpuThreads) && b.cpuThreads > 0 && b.cpuThreads < 5000 ? b.cpuThreads : null
  await sql.begin(async (tx) => {
    const [now] = await tx`select t.state, t.servers, n.token_enc is not null as linked, coalesce(n.paired_at > now() - make_interval(mins => ${PAIR_AGAIN}), false) as "justPaired" from ptero_takeovers t join nodes n on n.id = t.node_id where t.node_id = ${t.node_id} for update`
    if (!now || !mayPair(now as Parameters<typeof mayPair>[0])) throw conflict(now && busyHere(now.servers) ? `${t.name} runs servers on Imperium already. Use the connect command on its node page to connect it again.` : `${t.name} is connected already. Copy a new command in the panel to connect it again.`)
    if (now.linked) await tx`insert into notifications (user_id, kind, title, body) select id, 'node', ${`${t.name} was connected again`}, ${`It was connected to this panel before, and its takeover command has now connected it again at ${url}. If nobody ran that command, look at the machine.`} from users where admin and suspended_at is null`
    await tx`update nodes set api_url = ${url}, token_enc = ${sealed}, tls_cert = ${cert}, encrypted_at = case when ${cert !== null} then now() end, tls_seen_at = case when ${cert !== null} then now() end, tls_offered = null, tls_offered_at = null, plain_allowed = false, key_fixed = false, paired_at = now(), token_next_enc = null, key_changed_at = null, daemon_version = ${version}, cpu_threads = coalesce(${threads}::int, cpu_threads), last_seen_at = null where id = ${t.node_id}`
    await tx`update ptero_takeovers set state = 'paired', message = null, changed_at = now() where node_id = ${t.node_id}`
    await tx`insert into audit_log (actor_id, action, target, before, after) values (${t.created_by}, 'import.node_paired', ${t.name}, null, ${j({ apiUrl: url, version, ...(cert ? { fingerprint: fingerprintOf(cert) } : {}) })}::text::jsonb)`
  })
  forgetSecure(t.node_id)
  return { nodeUuid: t.uuid, ...(safe ? { nonce: safe.nonce } : { token: secret }) }
}

export async function reached(t: Takeover) {
  try {
    const sys = await (await daemonFor(t.node_id)).call<{ version?: string }>('GET', '/api/system', undefined, undefined, 8000)
    if (typeof sys?.version !== 'string') return { reached: false, why: 'Something else answered on that address.' }
    await sql`update nodes set last_seen_at = now() where id = ${t.node_id}`
    return { reached: true, why: null }
  } catch (e) {
    return { reached: false, why: e instanceof ApiError && e.code !== 'node_offline' ? e.message : 'Nothing answered.' }
  }
}

export async function report(t: Takeover, b: Record<string, unknown>) {
  const state = b.state as TakeoverState
  if (!states.includes(state)) throw bad('state is not known.', 'state')
  if (!t.own && (state === 'rolling_back' || state === 'rolled_back')) {
    const [n] = await sql`select 1 from nodes where id = ${t.node_id} and token_enc is not null`
    if (n) throw new ApiError(401, 'takeover_token', 'Only the machine itself can say that it goes back to Wings.')
  }
  const given = b.servers && typeof b.servers === 'object' && !Array.isArray(b.servers) ? (b.servers as Record<string, unknown>) : {}
  const servers: Record<string, { state: string; note: string | null }> = { ...(t.servers as Record<string, { state: string; note: string | null }>) }
  for (const [uuid, v] of Object.entries(given).slice(0, 5000)) {
    const s = v as { state?: unknown; note?: unknown }
    if (/^[0-9a-f-]{36}$/.test(uuid) && typeof s?.state === 'string' && places.includes(s.state)) servers[uuid] = { state: s.state, note: typeof s.note === 'string' ? s.note.slice(0, 500) : null }
  }
  const message = typeof b.message === 'string' ? b.message.slice(0, 1000) : null
  await sql.begin(async (tx) => {
    if (state === 'rolled_back') {
      await tx`update nodes set token_enc = null, api_url = null, tls_cert = null, encrypted_at = null, tls_seen_at = null, tls_offered = null, tls_offered_at = null, plain_allowed = false, key_fixed = false, paired_at = null, token_next_enc = null, key_changed_at = null, last_seen_at = null where id = ${t.node_id}`
      await tx`update schedules set daemon_id = null, sent_cron = null, waiting_since = null, wait_error = null where server_id in (select id from servers where node_id = ${t.node_id})`
    }
    for (const [uuid, v] of Object.entries(servers)) {
      if (state === 'rolled_back' || v.state !== 'imperium' || (t.servers as Record<string, { state?: string }>)[uuid]?.state === 'imperium') continue
      const [s] = await tx`select id::text from servers where uuid = ${uuid}::uuid and node_id = ${t.node_id}`
      if (s) await resendSchedules(s.id, tx as unknown as Sql)
    }
    await tx`update ptero_takeovers set state = ${state}, servers = ${j(state === 'rolled_back' ? {} : servers)}::text::jsonb, message = ${message}, changed_at = now() where node_id = ${t.node_id}`
    if (state !== t.state && ['done', 'failed', 'partly', 'rolled_back'].includes(state)) await tx`insert into audit_log (actor_id, action, target, before, after) values (${t.created_by}, ${`import.node_${state}`}, ${t.name}, ${j({ state: t.state })}::text::jsonb, ${j({ state, message })}::text::jsonb)`
  })
}

type WingsNode = { url: string; token: string; accept: string[] }

async function wingsOf(r: ImportRow, nodeId: string, accept: string[]): Promise<WingsNode> {
  const [n] = await sql`select uuid::text, name from nodes where id = ${nodeId}`
  const t = await loadTables(r.id)
  const row = (t.nodes ?? []).find((x) => (x.uuid ?? '').toLowerCase() === n?.uuid)
  if (!row) throw conflict('The old node is not in what was read. Sync again first.')
  const secret = row.plain_token ?? reveal(await keysOf(r), row.daemon_token)
  if (!secret) throw conflict('The key of the old node could not be read. Add the APP_KEY of the old panel first.')
  const port = num(row.daemon_connect ?? row.daemonListen ?? row.daemon_listen, 8080)
  return { url: `${row.scheme === 'http' ? 'http' : 'https'}://${row.fqdn}:${port}`, token: secret, accept }
}

async function wings(w: WingsNode, method: 'GET' | 'POST', path: string, body?: unknown): Promise<any> {
  const ips = await reach(new URL(w.url).hostname, w.accept, 'node')
  let res: Response
  try {
    res = await fetchAt(`${w.url}${path}`, { method, headers: { authorization: `Bearer ${w.token}`, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30_000) }, ips)
  } catch {
    throw new ApiError(502, 'wings_offline', 'Wings on the old machine did not answer.')
  }
  const text = (await res.text()).slice(0, 1_000_000)
  if (res.status === 409) throw conflict('Wings says this server is busy. Wait until it is done, then try again.')
  if (!res.ok) throw new ApiError(502, 'wings_error', res.status === 404 ? 'Wings on the old machine does not know this server.' : `Wings on the old machine answered with error ${res.status}.`)
  try {
    return text ? JSON.parse(text) : null
  } catch {
    return null
  }
}

type Port = { id: string; ip: string; port: number }

async function portsFor(tx: Sql, serverId: string, primary: string | null, target: string): Promise<{ next: Port[]; old: string[] }> {
  const have = (await tx`select id::text, host(ip) as ip, port from allocations where server_id = ${serverId} order by (id = ${primary}) desc nulls last, port`) as Port[]
  const next: Port[] = []
  for (const a of have) {
    const [f] = (await tx`
      select a.id::text, host(a.ip) as ip, a.port from allocations a where a.node_id = ${target} and a.server_id is null and a.id::text <> all(${sql.array(next.map((x) => x.id), 'TEXT')})
        and not exists (select 1 from ptero_moves m where m.state = 'sending' and m.allocations @> to_jsonb(array[a.id::text]))
      order by (a.port = ${a.port}) desc, a.port, a.id limit 1 for update skip locked`) as Port[]
    if (!f) throw conflict(`The new node has too few free ports. This server needs ${have.length}.`)
    next.push(f)
  }
  if (!next.length) throw conflict('This server has no port. Give it one first.')
  return { next, old: have.map((a) => a.id) }
}

const OLD_DAEMON = 'The new node runs an Imperium that can not receive servers from Wings yet. Update it, then try again.'

export async function sendServer(ref: string, target: string, actor: string, accept: string[]) {
  const r = await needOpen(['imported'])
  const [s] = await sql`
    select s.id::text, s.uuid::text, s.short_id, s.name, s.node_id::text, s.allocation_id::text, s.status, s.memory_mib, s.disk_mib, n.token_enc is not null as linked, m.state as move
    from ptero_links l join servers s on s.id = l.target join nodes n on n.id = s.node_id left join ptero_moves m on m.server_id = s.id where l.kind = 'server' and l.import_id = ${r.id}::uuid and s.short_id = ${ref}`
  if (!s) throw notFound('Server')
  if (s.linked) throw conflict(`${s.name} runs on Imperium already. Move it from its own page.`)
  if (s.move === 'sending') throw conflict(`${s.name} is moving already.`)
  const [n] = await sql`select id::text, name, api_url, tls_cert, token_enc is not null as linked from nodes where id = ${target}`
  if (!n) throw bad('That node was not found.', 'node')
  if (!n.linked || !n.api_url) throw bad(`${n.name} is not connected to Imperium yet.`, 'node')
  const room = await fits(target, s.memory_mib, s.disk_mib)
  if (!room.memory || !room.disk) throw conflict(`${n.name} does not have enough ${room.memory ? 'disk' : 'memory'} for this server.`)
  const from = await wingsOf(r, s.node_id, accept)
  const now = await wings(from, 'GET', `/api/servers/${s.uuid}`)
  const running = now?.state === 'running' || now?.state === 'starting'
  const next = await sql.begin(async (tx) => {
    const p = await portsFor(tx as unknown as Sql, s.id, s.allocation_id, target)
    await tx`insert into ptero_moves (server_id, import_id, from_node, to_node, allocations, old_allocations, was_running, started_by) values (${s.id}, ${r.id}::uuid, ${s.node_id}, ${target}, ${j(p.next.map((x) => x.id))}::text::jsonb, ${j(p.old)}::text::jsonb, ${running}, ${actor})
      on conflict (server_id) do update set from_node = excluded.from_node, to_node = excluded.to_node, allocations = excluded.allocations, old_allocations = excluded.old_allocations, was_running = excluded.was_running, started_by = excluded.started_by, state = 'sending', error = null, bytes = 0, started_at = now(), finished_at = null where ptero_moves.state <> 'sending'`
    return p.next
  })
  try {
    const [full] = await specs(s.node_id, { serverId: s.id })
    if (!full) throw notFound('Server')
    const { config: _c, installed: _i, ...spec } = full
    const dest = await daemonFor(target)
    let minted: { token?: string }
    try {
      minted = await dest.call('POST', '/api/wings/receive/token', { spec: { ...spec, ports: next.map((a) => ({ ip: a.ip, port: Number(a.port), protocol: 'both' })) } })
    } catch (e) {
      throw e instanceof ApiError && e.status === 404 ? conflict(OLD_DAEMON) : e
    }
    if (!minted?.token) throw conflict(OLD_DAEMON)
    await wings(from, 'POST', `/api/servers/${s.uuid}/transfer`, { url: `${n.tls_cert ? plainOf(n.api_url) : placeOf(n.api_url, null).url}/api/wings/receive`, token: `Bearer ${minted.token}`, server: { uuid: s.uuid, start_on_completion: false } })
  } catch (e) {
    await sql`update ptero_moves set state = 'failed', error = ${e instanceof ApiError ? e.message : 'The move could not be started.'}, finished_at = now() where server_id = ${s.id}`
    throw e
  }
  return { name: s.name as string, node: n.name as string }
}

export async function putBack(ref: string) {
  const r = await needOpen(['imported'])
  const [m] = await sql`select s.id::text, s.uuid::text, s.name, m.from_node::text, m.to_node::text, m.old_allocations, m.state, s.node_id = m.to_node as there, n.token_enc is not null as from_linked
    from ptero_moves m join servers s on s.id = m.server_id join nodes n on n.id = m.from_node where s.short_id = ${ref} and m.import_id = ${r.id}::uuid`
  if (!m) throw notFound('Server')
  if (m.state !== 'done') throw conflict(`${m.name} did not move, so there is nothing to put back.`)
  if (!m.there) throw conflict(`${m.name} moved on to another node since then, so it can not be put back.`)
  if (m.from_linked) throw conflict('Its old machine runs Imperium now. Move the server from its own page instead.')
  await (await daemonFor(m.to_node)).call('DELETE', `/api/servers/${m.uuid}`)
  await sql.begin(async (tx) => {
    const [still] = await tx`select 1 from servers where id = ${m.id} and node_id = ${m.to_node} for update`
    if (!still) throw conflict(`${m.name} moved on to another node since then, so it can not be put back.`)
    await tx`update allocations set server_id = null where server_id = ${m.id}`
    const old = m.old_allocations as string[]
    await tx`update allocations set server_id = ${m.id} where id::text = any(${sql.array(old, 'TEXT')}) and server_id is null`
    await tx`update servers set node_id = ${m.from_node}, allocation_id = (select id from allocations where id::text = ${old[0] ?? null} and server_id = ${m.id}), updated_at = now() where id = ${m.id}`
    await tx`update schedules set daemon_id = null, sent_cron = null, waiting_since = null, wait_error = null where server_id = ${m.id}`
    await tx`update ptero_moves set state = 'put_back', finished_at = now() where server_id = ${m.id}`
  })
  return m.name as string
}

const START_LIMIT = 10 * 60

async function finishMove(m: any, ok: boolean, error: string | null) {
  await sql.begin(async (tx) => {
    const [mine] = await tx`update ptero_moves set state = ${ok ? 'done' : 'failed'}, error = ${error}, finished_at = now() where server_id = ${m.server_id} and state = 'sending' returning 1 as ok`
    if (!mine) return
    if (ok) {
      const next = m.allocations as string[]
      await tx`update allocations set server_id = null where server_id = ${m.server_id}`
      await tx`update allocations set server_id = ${m.server_id} where id::text = any(${sql.array(next, 'TEXT')}) and server_id is null`
      await tx`update servers set node_id = ${m.to_node}, allocation_id = (select id from allocations where id::text = ${next[0] ?? null} and server_id = ${m.server_id}), updated_at = now() where id = ${m.server_id}`
      await resendSchedules(m.server_id, tx as unknown as Sql)
      await tx`insert into activity (server_id, actor_kind, event, subject) values (${m.server_id}, 'system', 'server.transferred', ${m.to_name})`
    }
    if (m.started_by) await tx`insert into notifications (user_id, server_id, kind, title, body) values (${m.started_by}, ${m.server_id}, 'node', ${ok ? `${m.name} moved to ${m.to_name}` : `${m.name} did not move`}, ${ok ? 'Its files are on the new node. The old copy is still on the old machine.' : `It is still on its old machine. ${error ?? ''}`})`
  })
  if (ok && m.was_running) await (await daemonFor(m.to_node)).call('POST', `/api/servers/${m.uuid}/power`, { action: 'start' }).catch(() => {})
}

export async function followMoves() {
  const rows = await sql`select m.server_id::text, m.to_node::text, m.allocations, m.was_running, m.started_by::text, extract(epoch from now() - m.started_at)::int as age, s.uuid::text, s.name, n.name as to_name
    from ptero_moves m join servers s on s.id = m.server_id join nodes n on n.id = m.to_node where m.state = 'sending' order by m.started_at limit 100`
  let ended = 0
  for (const m of rows) {
    let at: { stage?: string; bytes?: number; error?: string }
    try {
      at = await (await daemonFor(m.to_node)).call('GET', `/api/wings/receive/${m.uuid}`)
    } catch {
      if (m.age > 24 * 3600) await finishMove(m, false, 'The new node did not say how it ended within a day.')
      continue
    }
    if (typeof at?.bytes === 'number') await sql`update ptero_moves set bytes = ${Math.max(0, Math.round(at.bytes))} where server_id = ${m.server_id} and state = 'sending'`
    if (at?.stage === 'done') await finishMove(m, true, null)
    else if (at?.stage === 'failed') await finishMove(m, false, at.error?.slice(0, 500) ?? 'The new node could not unpack it.')
    else if ((at?.stage === 'waiting' || !at?.stage) && m.age > START_LIMIT) await finishMove(m, false, 'The old machine never reached the new node. Check that the new node can be reached from there. Restart Wings on the old machine to unlock the server.')
    else continue
    ended++
  }
  return ended
}

export async function stillOnWings(importId: string) {
  const [r] = await sql`select count(*)::int as n from ptero_links l join servers s on s.id = l.target join nodes n on n.id = s.node_id where l.kind = 'server' and l.import_id = ${importId}::uuid and n.token_enc is null`
  return Number(r?.n ?? 0)
}

