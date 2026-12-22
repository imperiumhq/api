import { allPermissions } from '../../contract/permissions'
import { daemonFor } from '../daemon/client'
import { token } from './crypto'
import { sql, type Sql } from './db'
import { ApiError } from './http'
import { featuresOf } from './node-features'
import { strike, strikes } from './ratelimit'
import { clientIp } from './settings'

const WINDOW_MS = 5 * 60_000
const PER_NAME = 20
const PER_ADDRESS = 60
const ACCOUNT_WINDOW_MS = 60 * 60_000
const PER_ACCOUNT = 300
const PER_ADDRESS_KEYS = 300
const RECHECK_SECS = 60

const BUSY = ['installing', 'restoring', 'transferring']

export type Rights = { permissions: string[]; read: boolean; write: boolean; delete: boolean }

type Person = { user_id: string; admin: boolean; suspended_at: Date | null; owner_id: string; status: string | null; permissions: string[] | null }

export function rightsOf(r: Person): Rights | null {
  const owner = r.owner_id === r.user_id
  const permissions = owner || r.admin ? [...allPermissions] : [...(r.permissions ?? [])]
  if (r.suspended_at || !permissions.includes('files.sftp')) return null
  return { permissions, read: permissions.includes('files.read') && permissions.includes('files.read-content'), write: permissions.includes('files.write'), delete: permissions.includes('files.delete') }
}

export function splitName(v: unknown) {
  const text = typeof v === 'string' ? v.trim() : ''
  const dot = text.lastIndexOf('.')
  if (dot < 1 || dot === text.length - 1 || text.length > 320) return null
  return { name: text.slice(0, dot), short: text.slice(dot + 1) }
}

const keyParts = (k: string) => k.trim().split(/\s+/).slice(0, 2).join(' ')
const denied = () => new ApiError(403, 'sftp_denied', 'Wrong username, password or key.')

let dummy: Promise<string> | undefined

export async function sftpLogin(nodeId: string, b: Record<string, unknown>) {
  const who = splitName(b.username)
  if (!who) throw denied()
  const ip = typeof b.ip === 'string' ? clientIp(b.ip) : null
  const probe = b.probe === true
  const password = typeof b.password === 'string' && b.password.length <= 1024 ? b.password : null
  const given = b.publicKey ?? b.public_key
  const publicKey = typeof given === 'string' && given.length <= 16_384 ? given : null
  if (!password && !publicKey) throw denied()
  const byName = `sftp:${nodeId}:${`${who.name}.${who.short}`.toLowerCase()}:${ip ?? ''}`
  const byAccount = `sftp-account:${nodeId}:${who.name.toLowerCase()}`
  const byAddress = `sftp-ip:${nodeId}:${ip ?? ''}`
  const byKeys = `sftp-key:${nodeId}:${ip ?? ''}`
  if (strikes(byName, WINDOW_MS) >= PER_NAME || (password && strikes(byAccount, ACCOUNT_WINDOW_MS) >= PER_ACCOUNT) || (ip && strikes(byAddress, WINDOW_MS) >= PER_ADDRESS) || (probe && ip && strikes(byKeys, WINDOW_MS) >= PER_ADDRESS_KEYS))
    throw new ApiError(429, 'rate_limited', 'Too many attempts. Wait a few minutes and try again.')
  const refuse = () => {
    if (probe) strike(byKeys, WINDOW_MS)
    else {
      strike(byName, WINDOW_MS)
      if (password) strike(byAccount, ACCOUNT_WINDOW_MS)
      if (ip) strike(byAddress, WINDOW_MS)
    }
    return denied()
  }
  const rows = await sql`
    select u.id::text as user_id, u.uuid::text as user_uuid, u.username::text, u.password_hash, u.admin, u.suspended_at, s.id::text as server_id, s.uuid::text as server_uuid, s.short_id = ${who.short} as exact, s.status, s.owner_id::text, m.permissions
    from users u join servers s on s.node_id = ${nodeId} and (s.short_id = ${who.short} or left(s.uuid::text, 8) = ${who.short.toLowerCase()})
    left join server_members m on m.server_id = s.id and m.user_id = u.id
    where u.username = ${who.name}::citext order by (s.short_id = ${who.short}) desc, s.id limit 2`
  const r = rows[0] && (rows[0].exact || rows.length === 1) ? rows[0] : undefined
  let ok = false
  let key: string | null = null
  if (password) {
    const known = !!r && !r.suspended_at && !!r.password_hash
    ok = (await Bun.password.verify(password, known ? r.password_hash : await (dummy ??= Bun.password.hash(token()))).catch(() => false)) && known
  } else if (publicKey && r && !r.suspended_at) {
    const want = keyParts(publicKey)
    const hit = (await sql`select id::text, public_key from ssh_keys where user_id = ${r.user_id}`).find((k: { public_key: string }) => keyParts(k.public_key) === want)
    ok = !!hit
    key = hit?.id ?? null
  }
  if (!r || !ok) throw refuse()
  const rights = rightsOf(r as Person)
  if (!rights) throw refuse()
  if (r.status === 'suspended') throw new ApiError(403, 'suspended', 'This server is suspended.')
  if (BUSY.includes(r.status)) throw new ApiError(409, 'server_busy', 'The server is busy right now. Try again when it is done.')
  if (!probe) {
    if (key) await sql`update ssh_keys set used_at = now() where id = ${key}`
    await sql`insert into activity (server_id, actor_id, actor_kind, event, properties, ip) values (${r.server_id}, ${r.user_id}, 'daemon', 'sftp.login', ${{ method: password ? 'password' : 'key' }}, ${ip}::text::inet)`
  }
  return { server: r.server_uuid as string, user: r.user_uuid as string, username: r.username as string, ...rights, recheckSecs: RECHECK_SECS }
}

export async function checkSessions(nodeId: string, list: { user: string; server: string }[]) {
  const rows = (await sql`
    select x.user_uuid, x.server_uuid, u.id::text as user_id, u.admin, u.suspended_at, s.owner_id::text, s.status, m.permissions
    from jsonb_to_recordset(${JSON.stringify(list.map((s) => ({ user_uuid: s.user, server_uuid: s.server })))}::text::jsonb) as x (user_uuid uuid, server_uuid uuid)
    join users u on u.uuid = x.user_uuid join servers s on s.uuid = x.server_uuid and s.node_id = ${nodeId}
    left join server_members m on m.server_id = s.id and m.user_id = u.id`) as (Person & { user_uuid: string; server_uuid: string })[]
  const found = new Map(rows.map((r) => [`${r.user_uuid}:${r.server_uuid}`, r]))
  return list.map((s) => {
    const r = found.get(`${s.user}:${s.server}`)
    const rights = r && r.status !== 'suspended' && !BUSY.includes(r.status ?? '') ? rightsOf(r) : null
    return rights ? { ...s, ok: true, ...rights } : { ...s, ok: false }
  })
}

type Revocation = { user: string | null; server: string | null; node: string | null }

export async function sendRevocations(db: Sql = sql) {
  const rows = (await db`
    with gone as (delete from sftp_revocations where id in (select id from sftp_revocations order by id limit 1000) returning user_uuid, server_uuid)
    select distinct g.user_uuid::text as user, g.server_uuid::text as server, s.node_id::text as node from gone g left join servers s on s.uuid = g.server_uuid`) as Revocation[]
  if (!rows.length) return 0
  const nodes = (await db`select id::text, facts from nodes where token_enc is not null and api_url is not null`).filter((n: { facts: unknown }) => featuresOf(n.facts)?.includes('sftp-panel')) as { id: string }[]
  let told = 0
  await Promise.all(
    nodes.map(async (n) => {
      const sessions = rows.filter((r) => r.node === null || r.node === n.id).map((r) => ({ user: r.user, server: r.server }))
      if (!sessions.length) return
      try {
        await (await daemonFor(n.id)).call('POST', '/api/sftp/revoke', { sessions }, undefined, 10_000)
        told++
      } catch (e) {
        if (!(e instanceof ApiError)) throw e
      }
    }),
  )
  return told
}
