import type { Context } from 'hono'
import type { Permission } from '../../contract/permissions'
import { allPermissions } from '../../contract/permissions'
import { me, type Auth, type User } from './auth'
import { sql } from './db'
import { ApiError, forbidden, notFound } from './http'
import { keyAllows } from './scopes'
import { needsTwoFactor, twoFactorFirst } from './staff'

export type ServerRow = {
  id: string
  uuid: string
  short_id: string
  owner_id: string
  node_id: string
  name: string
  game: string
  software: string
  status: string | null
}

export type Access = { server: ServerRow; user: User; owner: boolean; permissions: Permission[] }

export async function access(c: Context, perm?: Permission): Promise<Access> {
  const user = me(c)
  return accessFor({ ...c.get('auth')!, user }, c.req.param('id'), perm)
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

export async function accessFor(auth: Auth, ref: string | undefined, perm?: Permission): Promise<Access> {
  const user = auth.user
  if (!ref) throw notFound('Server')
  const uuid = UUID.test(ref) ? ref : null
  const rows = await sql`
    select s.id::text, s.uuid::text, s.short_id, s.owner_id::text, s.node_id::text, s.name, s.game, s.software, s.status, m.permissions
    from servers s left join server_members m on m.server_id = s.id and m.user_id = ${user.id}
    where s.short_id = ${ref} or s.uuid = ${uuid}::uuid`
  const r = rows[0]
  if (!r) throw notFound('Server')
  const owner = r.owner_id === user.id
  const held = user.admin && !owner && !user.plugin && (await needsTwoFactor(user.id))
  const staff = user.admin && !held
  const permissions = (owner || staff ? allPermissions : (r.permissions ?? [])) as Permission[]
  if (!owner && !staff && !r.permissions) throw held ? twoFactorFirst() : notFound('Server')
  if (r.status === 'suspended' && !user.admin) throw new ApiError(403, 'suspended', 'This server is suspended.')
  if (perm && !keyAllows(auth, perm)) throw forbidden('This API key cannot do that.')
  if (perm && !permissions.includes(perm)) throw forbidden()
  const { permissions: _, ...server } = r
  return { server: server as ServerRow, user, owner, permissions: permissions.filter((p) => keyAllows(auth, p)) }
}

export function can(a: Access, perm: Permission) {
  if (!a.permissions.includes(perm)) throw forbidden()
}

export async function log(a: Pick<Access, 'server' | 'user'> | { server: { id: string } | null; user: { id: string; plugin?: string } | null }, event: string, subject = '', properties: Record<string, unknown> = {}, ip?: string) {
  const plugin = a.user?.plugin
  const by = (a.user as { by?: string } | null)?.by
  if (by) properties = { ...properties, by }
  if (plugin) await sql`insert into activity (server_id, actor_id, actor_kind, event, subject, properties) values (${a.server?.id ?? null}, null, 'plugin', ${event}, ${subject}, ${{ ...properties, plugin }})`
  else await sql`insert into activity (server_id, actor_id, event, subject, properties, ip) values (${a.server?.id ?? null}, ${a.user?.id ?? null}, ${event}, ${subject}, ${properties}, ${ip ?? null})`
}
