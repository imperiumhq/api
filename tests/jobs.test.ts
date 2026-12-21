import { describe, expect, test } from 'bun:test'
import { hash, seal, token } from '../src/lib/crypto'
import { sql } from '../src/lib/db'
import { ApiError } from '../src/lib/http'
import { advanceSchedules, deleteExpired, jobs, liftExpiredBans, pruneUsage, runJobs, syncNodes } from '../src/jobs'
import { calls, reply, user, world } from './helpers'

async function ban(serverId: string, identifier: string, expires: string | null) {
  const [b] = await sql.unsafe(`insert into game_bans (server_id, identifier, name, reason, expires_at) values ($1, $2, $2, 'griefing', ${expires ?? 'null'}) returning id::text`, [serverId, identifier])
  return b.id as string
}

const online = (nodeId: string) => sql`update nodes set last_seen_at = now() where id = ${nodeId}`
const lifted = async (id: string) => (await sql`select lifted_at from game_bans where id = ${id}`)[0].lifted_at

describe('expired bans', () => {
  test('are lifted with the game unban command', async () => {
    const w = await world()
    await online(w.node)
    const old = await ban(w.server.id, 'Griefer', "now() - interval '1 minute'")
    const later = await ban(w.server.id, 'Later', "now() + interval '1 hour'")
    const forever = await ban(w.server.id, 'Forever', null)
    expect(await liftExpiredBans()).toEqual({ lifted: 1, waiting: 0 })
    expect(calls).toEqual([{ node: w.node, method: 'POST', path: `/api/servers/${w.server.uuid}/commands`, body: { commands: ['pardon Griefer'] }, query: undefined }])
    expect(await lifted(old)).not.toBeNull()
    expect(await lifted(later)).toBeNull()
    expect(await lifted(forever)).toBeNull()
    const [act] = await sql`select action, command, by_user from game_actions where server_id = ${w.server.id}`
    expect(act).toEqual({ action: 'unban', command: 'pardon Griefer', by_user: null })
    const [log] = await sql`select actor_kind, event, subject from activity where server_id = ${w.server.id}`
    expect(log).toEqual({ actor_kind: 'system', event: 'player.unban', subject: 'Griefer' })
    expect(await liftExpiredBans()).toEqual({ lifted: 0, waiting: 0 })
  })

  test('wait for offline nodes and failed commands, then go through', async () => {
    const w = await world()
    const id = await ban(w.server.id, 'Griefer', "now() - interval '1 minute'")
    expect(await liftExpiredBans()).toEqual({ lifted: 0, waiting: 1 })
    expect(calls).toHaveLength(0)
    await online(w.node)
    reply('POST /api/servers/.*/commands', () => {
      throw new ApiError(502, 'daemon_error', 'server is offline')
    })
    expect(await liftExpiredBans()).toEqual({ lifted: 0, waiting: 1 })
    expect(await lifted(id)).toBeNull()
    reply('POST /api/servers/.*/commands', {})
    expect(await liftExpiredBans()).toEqual({ lifted: 1, waiting: 0 })
    expect(await lifted(id)).not.toBeNull()
  })

  test('games the panel cannot command are just marked lifted', async () => {
    const w = await world()
    await sql`update servers set game = 'valheim', software = 'vanilla' where id = ${w.server.id}`
    const id = await ban(w.server.id, 'someone', "now() - interval '1 minute'")
    expect(await liftExpiredBans()).toEqual({ lifted: 1, waiting: 0 })
    expect(calls).toHaveLength(0)
    expect(await lifted(id)).not.toBeNull()
  })
})

describe('cleanup', () => {
  test('deletes expired sessions, tokens, challenges, enrol tokens and invites only', async () => {
    const w = await world()
    const u = await user()
    for (const when of ['-1 hour', '1 hour']) {
      await sql`insert into sessions (id, user_id, two_factor_ok, expires_at) values (${hash(token())}, ${u.id}, true, now() + ${when}::interval)`
      await sql`insert into email_tokens (token_hash, user_id, purpose, expires_at) values (${hash(token())}, ${u.id}, 'verify', now() + ${when}::interval)`
      await sql`insert into webauthn_challenges (id, user_id, challenge, expires_at) values (${token()}, ${u.id}, 'c', now() + ${when}::interval)`
      await sql`insert into node_enrol_tokens (token_hash, node_id, expires_at) values (${hash(token())}, ${w.node}, now() + ${when}::interval)`
      await sql`insert into server_invites (token_hash, server_id, email, expires_at) values (${hash(token())}, ${w.server.id}, ${`x${when}@example.com`}, now() + ${when}::interval)`
    }
    expect(await deleteExpired()).toEqual({ sessions: 1, emailTokens: 1, challenges: 1, enrolTokens: 1, invites: 1, ssoRequests: 0 })
    for (const t of ['email_tokens', 'webauthn_challenges', 'node_enrol_tokens', 'server_invites']) expect((await sql.unsafe(`select count(*)::int as n from ${t}`))[0].n).toBe(1)
    expect((await sql`select count(*)::int as n from sessions where user_id = ${u.id}`)[0].n).toBe(1)
    expect(await deleteExpired()).toEqual({ sessions: 0, emailTokens: 0, challenges: 0, enrolTokens: 0, invites: 0, ssoRequests: 0 })
  })

  test('drops usage samples older than 30 days', async () => {
    const w = await world()
    await sql`insert into usage_samples (server_id, at, cpu_pct) values (${w.server.id}, now() - interval '31 days', 1), (${w.server.id}, now() - interval '29 days', 2), (${w.server.id}, date_trunc('minute', now()), 3)`
    expect(await pruneUsage()).toBe(1)
    expect((await sql`select count(*)::int as n from usage_samples`)[0].n).toBe(2)
  })
})

describe('schedules', () => {
  test('next runs move forward, disabled ones are cleared and future ones stay', async () => {
    const w = await world()
    const now = new Date('2026-12-20T10:30:00Z')
    const [past] = await sql`insert into schedules (server_id, name, cron, timezone, next_run_at) values (${w.server.id}, 'hourly', '0 * * * *', 'UTC', '2026-12-20T09:00:00Z') returning id::text`
    const [none] = await sql`insert into schedules (server_id, name, cron, timezone) values (${w.server.id}, 'daily', '0 4 * * *', 'Europe/Berlin') returning id::text`
    const [future] = await sql`insert into schedules (server_id, name, cron, next_run_at) values (${w.server.id}, 'later', '0 * * * *', '2026-12-20T12:00:00Z') returning id::text`
    const [off] = await sql`insert into schedules (server_id, name, cron, enabled, next_run_at) values (${w.server.id}, 'off', '0 * * * *', false, '2026-12-20T09:00:00Z') returning id::text`
    const [broken] = await sql`insert into schedules (server_id, name, cron) values (${w.server.id}, 'broken', 'not a cron') returning id::text`
    expect(await advanceSchedules(sql, now)).toBe(3)
    const at = async (id: string) => {
      const [r] = await sql`select next_run_at from schedules where id = ${id}`
      return r.next_run_at ? new Date(r.next_run_at).toISOString() : null
    }
    expect(await at(past.id)).toBe('2026-12-20T11:00:00.000Z')
    expect(await at(none.id)).toBe('2026-12-21T03:00:00.000Z')
    expect(await at(future.id)).toBe('2026-12-20T12:00:00.000Z')
    expect(await at(off.id)).toBeNull()
    expect(await at(broken.id)).toBeNull()
  })
})

test('runJobs runs every job and reports each result', async () => {
  await world()
  const out = await runJobs()
  expect(Object.keys(out).sort()).toEqual(Object.keys(jobs).sort())
  for (const name of ['syncNodes', 'serverWork', 'schedules', 'broadcasts', 'stale', 'usage', 'dns', 'databases', 'backups', 'liftExpiredBans', 'deleteExpired', 'pruneUsage', 'advanceSchedules', 'pruneAudit']) {
    expect(out).toHaveProperty(name)
    expect(JSON.stringify(out[name] ?? null), name).not.toContain('"error"')
  }
})

describe('node sync', () => {
  const link = async (nodeId: string) => sql`update nodes set token_enc = ${await seal('secret')} where id = ${nodeId}`

  test('marks answering nodes seen and finishes installs the daemon is done with', async () => {
    const w = await world()
    await link(w.node)
    await sql`update servers set status = 'installing' where id = ${w.server.id}`
    reply('GET /api/system', { version: 'v0.5.0-beta.2', servers: 1, container_runtime: true })
    reply('GET /api/servers', [{ uuid: w.server.uuid, state: 'offline', install_error: null }])
    expect(await syncNodes()).toEqual({ online: 1, installed: 1 })
    const [v] = await sql`select daemon_version from nodes where id = ${w.node}`
    expect(v.daemon_version).toBe('v0.5.0-beta.2')
    const [s] = await sql`select status, installed_at from servers where id = ${w.server.id}`
    expect(s.status).toBeNull()
    expect(s.installed_at).not.toBeNull()
    const [n] = await sql`select last_seen_at from nodes where id = ${w.node}`
    expect(n.last_seen_at).not.toBeNull()
    expect(await syncNodes()).toEqual({ online: 1, installed: 0 })
  })

  test('leaves installs running and records failed ones', async () => {
    const w = await world()
    await link(w.node)
    await sql`update servers set status = 'installing' where id = ${w.server.id}`
    reply('GET /api/servers', [{ uuid: w.server.uuid, state: 'installing', install_error: null }])
    expect(await syncNodes()).toEqual({ online: 1, installed: 0 })
    reply('GET /api/servers', [{ uuid: w.server.uuid, state: 'offline', install_error: 'exit 1' }])
    expect(await syncNodes()).toEqual({ online: 1, installed: 1 })
    const [s] = await sql`select status from servers where id = ${w.server.id}`
    expect(s.status).toBe('install_failed')
  })

  test('skips nodes that never linked', async () => {
    await world()
    expect(await syncNodes()).toEqual({ online: 0, installed: 0 })
    expect(calls).toHaveLength(0)
  })
})
