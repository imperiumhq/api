import type { MyInvite } from '../../contract/types'
import { hash } from './crypto'
import { sql, type Sql } from './db'
import { ApiError, bad, conflict, notFound } from './http'

export type Joined = { id: string; shortId: string; name: string; permissions: string[]; added: boolean }
type Who = { id: string; username: string; email: string }
type Open = { token_hash: string; email: string; permissions: string[]; invited_by: string | null; server_id: string; short_id: string; name: string; owner_id: string }

const columns = (db: Sql) => db`i.token_hash, i.email::text, i.permissions, i.invited_by::text, s.id::text as server_id, s.short_id, s.name, s.owner_id::text`

async function join(db: Sql, inv: Open, who: Who): Promise<Joined> {
  if (inv.owner_id === who.id) throw conflict('You already own this server.')
  await db`update server_invites set accepted_at = now() where token_hash = ${inv.token_hash}`
  const added = await db`insert into server_members (server_id, user_id, permissions) values (${inv.server_id}, ${who.id}, ${inv.permissions}) on conflict (server_id, user_id) do nothing returning id`
  await db`insert into activity (server_id, actor_id, event, subject, properties) values (${inv.server_id}, ${who.id}, 'people.joined', ${who.username}, ${{ permissions: inv.permissions, invitedBy: inv.invited_by }})`
  if (inv.invited_by && inv.invited_by !== who.id) {
    await db`insert into notifications (user_id, server_id, kind, title, body) values (${inv.invited_by}, ${inv.server_id}, 'invite', ${`${who.username} accepted your invite`}, ${`${who.username} can now help run ${inv.name}.`})`
  }
  return { id: inv.server_id, shortId: inv.short_id, name: inv.name, permissions: inv.permissions, added: added.length > 0 }
}

export async function claimInvite(db: Sql, given: string, who: Who, field = 'token'): Promise<Joined> {
  const [inv] = (await db`select ${columns(db)} from server_invites i join servers s on s.id = i.server_id where i.token_hash = ${hash(given)} and i.accepted_at is null and i.expires_at > now() for update of i`) as Open[]
  if (!inv) throw bad('That invite is not valid any more. Ask for a new one.', field)
  if (inv.email.toLowerCase() !== who.email.toLowerCase()) throw new ApiError(403, 'invite_email', 'This invite was sent to a different email address. Sign in with that account to accept it.')
  return join(db, inv, who)
}

const mine = (db: Sql, userId: string) => db`i.accepted_at is null and i.expires_at > now() and i.email = (select email from users where id = ${userId} and email_verified_at is not null) and s.owner_id <> ${userId}`

export async function invitesFor(userId: string): Promise<MyInvite[]> {
  const rows = await sql`
    select i.id::text, s.name as server, b.username::text as by, i.permissions, i.expires_at
    from server_invites i join servers s on s.id = i.server_id left join users b on b.id = i.invited_by
    where ${mine(sql, userId)} order by i.id desc limit 50`
  return rows.map((r: any) => ({ id: r.id, server: r.server, by: r.by ?? null, permissions: r.permissions, expiresAt: new Date(r.expires_at).toISOString() }))
}

export async function acceptMine(db: Sql, id: string, who: Who): Promise<Joined> {
  const [inv] = (await db`select ${columns(db)} from server_invites i join servers s on s.id = i.server_id where i.id = ${id} and ${mine(db, who.id)} for update of i`) as Open[]
  if (!inv) throw notFound('Invite')
  return join(db, inv, who)
}

export async function declineMine(db: Sql, id: string, userId: string) {
  const [gone] = await db`delete from server_invites i using servers s where s.id = i.server_id and i.id = ${id} and ${mine(db, userId)} returning s.id::text as server_id, s.short_id`
  if (!gone) throw notFound('Invite')
  return gone as { server_id: string; short_id: string }
}
