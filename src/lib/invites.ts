import { hash } from './crypto'
import type { Sql } from './db'
import { ApiError, bad, conflict } from './http'

export type Joined = { id: string; shortId: string; name: string; permissions: string[]; added: boolean }

export async function claimInvite(db: Sql, given: string, who: { id: string; username: string; email: string }, field = 'token'): Promise<Joined> {
  const [inv] = await db`
    select i.token_hash, i.email::text, i.permissions, i.invited_by::text, s.id::text as server_id, s.short_id, s.name, s.owner_id::text
    from server_invites i join servers s on s.id = i.server_id
    where i.token_hash = ${hash(given)} and i.accepted_at is null and i.expires_at > now()
    for update of i`
  if (!inv) throw bad('That invite is not valid any more. Ask for a new one.', field)
  if (inv.email.toLowerCase() !== who.email.toLowerCase()) throw new ApiError(403, 'invite_email', 'This invite was sent to a different email address. Sign in with that account to accept it.')
  if (inv.owner_id === who.id) throw conflict('You already own this server.')
  await db`update server_invites set accepted_at = now() where token_hash = ${inv.token_hash}`
  const added = await db`insert into server_members (server_id, user_id, permissions) values (${inv.server_id}, ${who.id}, ${inv.permissions}) on conflict (server_id, user_id) do nothing returning id`
  await db`insert into activity (server_id, actor_id, event, subject, properties) values (${inv.server_id}, ${who.id}, 'people.joined', ${who.username}, ${{ permissions: inv.permissions, invitedBy: inv.invited_by }})`
  if (inv.invited_by && inv.invited_by !== who.id) {
    await db`insert into notifications (user_id, server_id, kind, title, body) values (${inv.invited_by}, ${inv.server_id}, 'invite', ${`${who.username} accepted your invite`}, ${`${who.username} can now help run ${inv.name}.`})`
  }
  return { id: inv.server_id, shortId: inv.short_id, name: inv.name, permissions: inv.permissions, added: added.length > 0 }
}
