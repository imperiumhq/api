import { Hono } from 'hono'
import type { AdminRole } from '../../../contract/types'
import { admin as requireAdmin } from '../../lib/auth'
import { sql } from '../../lib/db'
import { bad, body, conflict, notFound, str } from '../../lib/http'
import { adminPerms } from '../../lib/roles'
import { audit, idParam, iso, optId } from './common'

export const roles = new Hono()

const select = (id: string | null) => sql`
  select r.id::text, r.name::text, r.description, r.permissions, r.created_at, r.updated_at,
    (select count(*)::int from users u where u.admin_role_id = r.id) as members
  from admin_roles r where (${id}::bigint is null or r.id = ${id}::bigint) order by r.name`

const row = (r: any): AdminRole => ({
  id: r.id,
  name: r.name,
  description: r.description,
  permissions: adminPerms(r.permissions),
  members: r.members,
  createdAt: iso(r.created_at)!,
  updatedAt: iso(r.updated_at)!,
})

async function one(id: string) {
  const [r] = await select(id)
  if (!r) throw notFound('Role')
  return row(r)
}

const plain = (r: AdminRole) => ({ name: r.name, description: r.description, permissions: r.permissions })

async function nameFree(name: string, except: string | null) {
  const [t] = await sql`select 1 from admin_roles where name = ${name}::citext and (${except}::bigint is null or id <> ${except}::bigint)`
  if (t) throw conflict('A role already has that name.')
}

roles.get('/admin/roles', async (c) => c.json((await select(null)).map(row)))

roles.post('/admin/roles', async (c) => {
  requireAdmin(c)
  const b = await body(c)
  const name = str(b.name, 'name', { max: 64 })
  const description = str(b.description, 'description', { max: 255, optional: true })
  const permissions = b.permissions === undefined ? [] : adminPerms(b.permissions)
  await nameFree(name, null)
  const id = await sql.begin(async (tx) => {
    const [r] = await tx`insert into admin_roles (name, description, permissions) values (${name}, ${description}, ${permissions}) returning id::text`
    await audit(c, 'roles.create', name, null, { name, description, permissions }, tx)
    return r.id as string
  })
  return c.json(await one(id), 201)
})

roles.put('/admin/roles/:role', async (c) => {
  requireAdmin(c)
  const id = idParam(c, 'role', 'Role')
  const before = await one(id)
  const b = await body(c)
  const name = b.name === undefined ? before.name : str(b.name, 'name', { max: 64 })
  const description = b.description === undefined ? before.description : str(b.description, 'description', { max: 255, optional: true })
  const permissions = b.permissions === undefined ? before.permissions : adminPerms(b.permissions)
  if (name.toLowerCase() !== before.name.toLowerCase()) await nameFree(name, id)
  await sql.begin(async (tx) => {
    await tx`update admin_roles set name = ${name}, description = ${description}, permissions = ${permissions}, updated_at = now() where id = ${id}`
    await audit(c, 'roles.update', before.name, plain(before), { name, description, permissions }, tx)
  })
  return c.json(await one(id))
})

roles.delete('/admin/roles/:role', async (c) => {
  requireAdmin(c)
  const id = idParam(c, 'role', 'Role')
  const before = await one(id)
  if (before.members) throw conflict(`${before.members} ${before.members === 1 ? 'person has' : 'people have'} this role. Give them another role first.`)
  await sql.begin(async (tx) => {
    await tx`delete from admin_roles where id = ${id}`
    await audit(c, 'roles.delete', before.name, plain(before), null, tx)
  })
  return c.body(null, 204)
})

roles.put('/admin/users/:user/role', async (c) => {
  requireAdmin(c)
  const id = idParam(c, 'user', 'User')
  const b = await body(c)
  if (b.role === undefined) throw bad('role is required. Send null to take the role away.', 'role')
  const role = optId(b.role, 'role')
  const [u] = await sql`select username::text, admin, admin_role_id::text as role_id, (select name::text from admin_roles r where r.id = users.admin_role_id) as role_name from users where id = ${id}`
  if (!u) throw notFound('User')
  let name: string | null = null
  if (role) {
    const [r] = await sql`select name::text from admin_roles where id = ${role}`
    if (!r) throw bad('That role was not found.', 'role')
    name = r.name
  }
  await sql.begin(async (tx) => {
    await tx`update users set admin_role_id = ${role}, updated_at = now() where id = ${id}`
    await audit(c, 'users.role', u.username, { role: u.role_name ?? null }, { role: name }, tx)
  })
  return c.json({ id, adminRole: role ? { id: role, name } : null })
})
