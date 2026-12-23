import { Hono, type Context } from 'hono'
import { timingSafeEqual } from 'node:crypto'
import type { ScimStatus } from '../contract/types'
import { admin as requireAdmin } from '../src/lib/auth'
import { hash, token } from '../src/lib/crypto'
import { sql } from '../src/lib/db'
import { ApiError } from '../src/lib/http'
import { feature, hasFeature } from '../src/lib/license'
import { panelUrl } from '../src/lib/mail'
import { clientIp, limit } from '../src/lib/ratelimit'
import { audit } from '../src/routes/admin/common'
import { freeUsername } from '../src/routes/auth'

export const scim = new Hono()
export const scimAdmin = new Hono()

const USER = 'urn:ietf:params:scim:schemas:core:2.0:User'
const GROUP = 'urn:ietf:params:scim:schemas:core:2.0:Group'
const LIST = 'urn:ietf:params:scim:api:messages:2.0:ListResponse'
const ERROR = 'urn:ietf:params:scim:api:messages:2.0:Error'
const PATCH = 'urn:ietf:params:scim:api:messages:2.0:PatchOp'
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

const base = () => `${(process.env.API_URL ?? panelUrl()).replace(/\/+$/, '')}/api/scim/v2`

class ScimError extends Error {
  constructor(
    public status: number,
    message: string,
    public scimType?: string,
  ) {
    super(message)
  }
}

const out = (c: Context, data: unknown, status = 200) => c.body(JSON.stringify(data), status as 200, { 'content-type': 'application/scim+json; charset=utf-8' })

scim.onError((err, c) => {
  if (err instanceof ScimError) return out(c, { schemas: [ERROR], status: String(err.status), detail: err.message, ...(err.scimType ? { scimType: err.scimType } : {}) }, err.status)
  if (err instanceof ApiError) return out(c, { schemas: [ERROR], status: String(err.status), detail: err.message }, err.status)
  console.error(err)
  return out(c, { schemas: [ERROR], status: '500', detail: 'Something went wrong on our side.' }, 500)
})

type Stored = { tokenHash: string; createdAt: string; lastUsedAt: string | null }

async function stored(): Promise<Stored | null> {
  const [r] = await sql`select value from panel_settings where key = 'scim'`
  const v = r?.value
  return v && typeof v === 'object' && typeof v.tokenHash === 'string' ? (v as Stored) : null
}

function same(a: string, b: string) {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

scim.use('/scim/v2/*', async (c, next) => {
  const header = c.req.header('authorization') ?? ''
  const t = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
  const s = await stored()
  if (!t || !s || !same(hash(t), s.tokenHash)) {
    limit(`scim:ip:${clientIp(c) ?? 'unknown'}`, 20, 15 * 60_000)
    throw new ScimError(401, 'A valid SCIM bearer token is required.')
  }
  if (!(await hasFeature('scim'))) throw new ScimError(402, 'SCIM provisioning is part of Imperium Enterprise. Add a license to turn it on.')
  if (!s.lastUsedAt || Date.now() - Date.parse(s.lastUsedAt) > 60_000) await sql`update panel_settings set value = jsonb_set(value, '{lastUsedAt}', to_jsonb(${new Date().toISOString()}::text)) where key = 'scim'`
  await next()
})

const status = async (): Promise<ScimStatus> => {
  const s = await stored()
  return { enabled: !!s, baseUrl: base(), createdAt: s?.createdAt ?? null, lastUsedAt: s?.lastUsedAt ?? null }
}

scimAdmin.use('/admin/scim', feature('scim'))
scimAdmin.use('/admin/scim/*', feature('scim'))

scimAdmin.get('/admin/scim', async (c) => c.json(await status()))

scimAdmin.post('/admin/scim/token', async (c) => {
  const user = requireAdmin(c)
  const t = `scim_${token(32)}`
  const had = !!(await stored())
  await sql.begin(async (tx) => {
    await tx`insert into panel_settings (key, value, updated_at, updated_by) values ('scim', ${{ tokenHash: hash(t), createdAt: new Date().toISOString(), lastUsedAt: null }}, now(), ${user.id})
      on conflict (key) do update set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`
    await audit(c, had ? 'scim.token_rotate' : 'scim.token_create', '', null, null, tx)
  })
  return c.json({ token: t, ...(await status()) }, 201)
})

scimAdmin.delete('/admin/scim/token', async (c) => {
  requireAdmin(c)
  await sql.begin(async (tx) => {
    const gone = await tx`delete from panel_settings where key = 'scim' returning 1`
    if (gone.length) await audit(c, 'scim.token_revoke', '', null, null, tx)
  })
  return c.body(null, 204)
})

const iso = (t: Date | string) => new Date(t).toISOString()

const userResource = (r: any) => ({
  schemas: [USER],
  id: r.id,
  ...(r.scim_external_id ? { externalId: r.scim_external_id } : {}),
  userName: r.email,
  displayName: r.name || r.username,
  name: { formatted: r.name || r.username },
  emails: [{ value: r.email, primary: true, type: 'work' }],
  active: !r.suspended_at,
  groups: r.role_scim_id ? [{ value: r.role_scim_id, display: r.role_name }] : [],
  meta: { resourceType: 'User', created: iso(r.created_at), lastModified: iso(r.updated_at), location: `${base()}/Users/${r.id}` },
})

const userQuery = (where: { id?: string | null; userName?: string | null; externalId?: string | null }, offset: number, count: number) => sql`
  select u.id::text, u.username::text, u.email::text, u.name, u.suspended_at, u.scim_external_id, u.created_at, u.updated_at,
    r.scim_id::text as role_scim_id, r.name::text as role_name
  from users u left join admin_roles r on r.id = u.admin_role_id
  where u.scim_hidden_at is null and not u.admin
    and (${where.id ?? null}::bigint is null or u.id = ${where.id ?? null}::bigint)
    and (${where.userName ?? null}::citext is null or u.email = ${where.userName ?? null}::citext or u.username = ${where.userName ?? null}::citext)
    and (${where.externalId ?? null}::text is null or u.scim_external_id = ${where.externalId ?? null})
  order by u.id offset ${offset} limit ${count}`

const userCount = (where: { userName?: string | null; externalId?: string | null }) => sql`
  select count(*)::int as n from users u
  where u.scim_hidden_at is null and not u.admin
    and (${where.userName ?? null}::citext is null or u.email = ${where.userName ?? null}::citext or u.username = ${where.userName ?? null}::citext)
    and (${where.externalId ?? null}::text is null or u.scim_external_id = ${where.externalId ?? null})`

function filterOf(c: Context, attrs: string[]) {
  const f = c.req.query('filter')?.trim()
  if (!f) return {}
  const m = /^(\w+(?:\.\w+)?)\s+eq\s+"((?:[^"\\]|\\.)*)"$/i.exec(f)
  if (!m) throw new ScimError(400, 'Only filters like userName eq "value" are supported.', 'invalidFilter')
  const attr = attrs.find((a) => a.toLowerCase() === m[1]!.toLowerCase())
  if (!attr) throw new ScimError(400, `Filtering on ${m[1]} is not supported.`, 'invalidFilter')
  return { [attr]: m[2]!.replace(/\\(.)/g, '$1') }
}

function paging(c: Context) {
  const start = Math.max(1, Number.parseInt(c.req.query('startIndex') ?? '1', 10) || 1)
  const raw = Number.parseInt(c.req.query('count') ?? '100', 10)
  const count = Math.min(200, Math.max(0, Number.isNaN(raw) ? 100 : raw))
  return { start, count }
}

const idOf = (c: Context, name: string) => {
  const v = c.req.param(name) ?? ''
  if (!/^\d{1,18}$/.test(v)) throw new ScimError(404, 'Resource not found.')
  return v
}

async function oneUser(id: string) {
  const [r] = await userQuery({ id }, 0, 1)
  if (!r) throw new ScimError(404, 'Resource not found.')
  return r
}

async function json(c: Context) {
  try {
    const v = await c.req.json()
    if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, any>
  } catch {}
  throw new ScimError(400, 'The request body must be a JSON object.', 'invalidSyntax')
}

const truthy = (v: unknown) => {
  if (typeof v === 'boolean') return v
  if (typeof v === 'string' && /^(true|false)$/i.test(v)) return v.toLowerCase() === 'true'
  throw new ScimError(400, 'active must be true or false.', 'invalidValue')
}

function emailFrom(b: Record<string, any>) {
  const emails = Array.isArray(b.emails) ? b.emails : []
  const primary = emails.find((e: any) => e?.primary && typeof e.value === 'string') ?? emails.find((e: any) => typeof e?.value === 'string')
  const userName = typeof b.userName === 'string' ? b.userName.trim() : ''
  const email = (EMAIL.test(userName) ? userName : String(primary?.value ?? '')).trim().toLowerCase()
  if (!EMAIL.test(email)) throw new ScimError(400, 'userName or emails must hold an email address.', 'invalidValue')
  return email
}

function nameFrom(b: Record<string, any>) {
  const n = b.name && typeof b.name === 'object' ? b.name : {}
  const s = (typeof b.displayName === 'string' && b.displayName) || (typeof n.formatted === 'string' && n.formatted) || [n.givenName, n.familyName].filter((x) => typeof x === 'string' && x).join(' ')
  return s ? String(s).trim().slice(0, 64) : ''
}

const TURNED_OFF = 'Turned off by your identity provider.'

async function setActive(id: string, active: boolean) {
  await sql.begin(async (tx) => {
    await tx`update users set suspended_at = case when ${active} then null else now() end,
      suspended_reason = case when ${active} then null else ${TURNED_OFF} end, updated_at = now()
      where id = ${id} and case when ${active} then suspended_reason = ${TURNED_OFF} else suspended_at is null end`
    if (!active) await tx`delete from sessions where user_id = ${id}`
  })
}

async function scimAudit(c: Context, action: string, target: string, after: unknown) {
  await sql`insert into audit_log (actor_id, action, target, before, after, ip) values (null, ${action}, ${target}, null, ${after as object}, ${clientIp(c) ?? null})`
}

scim.get('/scim/v2/ServiceProviderConfig', (c) =>
  out(c, {
    schemas: ['urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig'],
    patch: { supported: true },
    bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
    filter: { supported: true, maxResults: 200 },
    changePassword: { supported: false },
    sort: { supported: false },
    etag: { supported: false },
    authenticationSchemes: [{ type: 'oauthbearertoken', name: 'Bearer token', description: 'The token made under Admin, Settings, Sign-in.', primary: true }],
    meta: { resourceType: 'ServiceProviderConfig', location: `${base()}/ServiceProviderConfig` },
  }),
)

scim.get('/scim/v2/ResourceTypes', (c) =>
  out(c, {
    schemas: [LIST],
    totalResults: 2,
    Resources: [
      { schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'], id: 'User', name: 'User', endpoint: '/Users', schema: USER },
      { schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'], id: 'Group', name: 'Group', endpoint: '/Groups', schema: GROUP },
    ],
  }),
)

scim.get('/scim/v2/Schemas', (c) => out(c, { schemas: [LIST], totalResults: 2, Resources: [{ id: USER, name: 'User' }, { id: GROUP, name: 'Group' }] }))

scim.get('/scim/v2/Users', async (c) => {
  const where = filterOf(c, ['userName', 'externalId', 'emails.value'])
  const w = { userName: where.userName ?? where['emails.value'] ?? null, externalId: where.externalId ?? null }
  const { start, count } = paging(c)
  const [n] = await userCount(w)
  const rows = count ? await userQuery(w, start - 1, count) : []
  return out(c, { schemas: [LIST], totalResults: n.n, startIndex: start, itemsPerPage: rows.length, Resources: rows.map(userResource) })
})

scim.get('/scim/v2/Users/:user', async (c) => out(c, userResource(await oneUser(idOf(c, 'user')))))

scim.post('/scim/v2/Users', async (c) => {
  const b = await json(c)
  const email = emailFrom(b)
  const name = nameFrom(b)
  const external = typeof b.externalId === 'string' ? b.externalId.slice(0, 255) : null
  const active = b.active === undefined ? true : truthy(b.active)
  const [taken] = await sql`select id::text, scim_hidden_at from users where email = ${email}::citext`
  let id: string
  if (taken && !taken.scim_hidden_at) throw new ScimError(409, 'A user with that email already exists.', 'uniqueness')
  if (taken) {
    id = taken.id
    await sql`update users set scim_hidden_at = null, scim_external_id = ${external}, name = coalesce(nullif(${name}, ''), name), updated_at = now() where id = ${id}`
  } else {
    const uname = await freeUsername(email)
    const [u] = await sql`insert into users (username, email, name, email_verified_at, scim_external_id) values (${uname}, ${email}, ${name || uname}, now(), ${external}) returning id::text`
    id = u.id
  }
  await setActive(id, active)
  await scimAudit(c, 'scim.user_create', email, { email, active })
  return out(c, userResource(await oneUser(id)), 201)
})

scim.put('/scim/v2/Users/:user', async (c) => {
  const id = idOf(c, 'user')
  const before = await oneUser(id)
  const b = await json(c)
  const email = emailFrom(b)
  if (email !== before.email.toLowerCase()) {
    const [t] = await sql`select 1 from users where email = ${email}::citext and id <> ${id}`
    if (t) throw new ScimError(409, 'A user with that email already exists.', 'uniqueness')
  }
  const name = nameFrom(b)
  const external = typeof b.externalId === 'string' ? b.externalId.slice(0, 255) : before.scim_external_id
  await sql`update users set email = ${email}, name = coalesce(nullif(${name}, ''), name), scim_external_id = ${external}, updated_at = now() where id = ${id}`
  if (b.active !== undefined) await setActive(id, truthy(b.active))
  await scimAudit(c, 'scim.user_update', email, { email, active: b.active ?? null })
  return out(c, userResource(await oneUser(id)))
})

scim.patch('/scim/v2/Users/:user', async (c) => {
  const id = idOf(c, 'user')
  const before = await oneUser(id)
  const b = await json(c)
  if (!Array.isArray(b.Operations)) throw new ScimError(400, `Send a ${PATCH} with Operations.`, 'invalidSyntax')
  let active: boolean | undefined
  let name: string | undefined
  let external: string | undefined
  for (const op of b.Operations) {
    const kind = String(op?.op ?? '').toLowerCase()
    if (kind !== 'replace' && kind !== 'add') throw new ScimError(400, `The ${op?.op ?? 'missing'} operation is not supported on users.`, 'invalidSyntax')
    const path = typeof op.path === 'string' ? op.path : ''
    const values: Record<string, unknown> = path ? { [path]: op.value } : op.value && typeof op.value === 'object' ? op.value : {}
    for (const [k, v] of Object.entries(values)) {
      const key = k.toLowerCase()
      if (key === 'active') active = truthy(v)
      else if (key === 'displayname' || key === 'name.formatted') name = String(v ?? '').slice(0, 64)
      else if (key === 'externalid') external = String(v ?? '').slice(0, 255)
    }
  }
  if (name !== undefined || external !== undefined) await sql`update users set name = coalesce(nullif(${name ?? ''}, ''), name), scim_external_id = coalesce(${external ?? null}, scim_external_id), updated_at = now() where id = ${id}`
  if (active !== undefined) await setActive(id, active)
  await scimAudit(c, active === false ? 'scim.user_deactivate' : 'scim.user_update', before.email, { active: active ?? null })
  return out(c, userResource(await oneUser(id)))
})

scim.delete('/scim/v2/Users/:user', async (c) => {
  const id = idOf(c, 'user')
  const before = await oneUser(id)
  await setActive(id, false)
  await sql`update users set scim_hidden_at = now(), updated_at = now() where id = ${id}`
  await scimAudit(c, 'scim.user_delete', before.email, { suspended: true })
  return c.body(null, 204)
})

const groupResource = async (r: any) => {
  const members = await sql`select id::text, email::text from users where admin_role_id = ${r.id} and scim_hidden_at is null and not admin order by id`
  return {
    schemas: [GROUP],
    id: r.scim_id,
    displayName: r.name,
    ...(r.external_id ? { externalId: r.external_id } : {}),
    members: members.map((m: any) => ({ value: m.id, display: m.email, $ref: `${base()}/Users/${m.id}` })),
    meta: { resourceType: 'Group', created: iso(r.created_at), lastModified: iso(r.updated_at), location: `${base()}/Groups/${r.scim_id}` },
  }
}

const groupId = (c: Context) => {
  const v = c.req.param('group') ?? ''
  if (!/^[0-9a-f-]{36}$/i.test(v)) throw new ScimError(404, 'Resource not found.')
  return v
}

async function oneGroup(scimId: string) {
  const [r] = await sql`select id::text, scim_id::text, name::text, external_id, created_at, updated_at from admin_roles where scim_id = ${scimId}::uuid`
  if (!r) throw new ScimError(404, 'Resource not found.')
  return r
}

scim.get('/scim/v2/Groups', async (c) => {
  const where = filterOf(c, ['displayName', 'externalId'])
  const { start, count } = paging(c)
  const rows = await sql`select id::text, scim_id::text, name::text, external_id, created_at, updated_at from admin_roles
    where (${where.displayName ?? null}::citext is null or name = ${where.displayName ?? null}::citext)
      and (${where.externalId ?? null}::text is null or external_id = ${where.externalId ?? null})
    order by id`
  const page = rows.slice(start - 1, start - 1 + count)
  return out(c, { schemas: [LIST], totalResults: rows.length, startIndex: start, itemsPerPage: page.length, Resources: await Promise.all(page.map(groupResource)) })
})

scim.get('/scim/v2/Groups/:group', async (c) => out(c, await groupResource(await oneGroup(groupId(c)))))

async function setMembers(roleId: string, add: string[], remove: string[], replace: boolean) {
  const ids = (xs: string[]) => xs.filter((x) => /^\d{1,18}$/.test(x))
  await sql.begin(async (tx) => {
    if (replace) await tx`update users set admin_role_id = null, updated_at = now() where admin_role_id = ${roleId}`
    if (remove.length) await tx`update users set admin_role_id = null, updated_at = now() where admin_role_id = ${roleId} and id = any(${ids(remove)}::bigint[])`
    if (add.length) await tx`update users set admin_role_id = ${roleId}, updated_at = now() where id = any(${ids(add)}::bigint[]) and not admin`
  })
}

const memberIds = (v: unknown) => (Array.isArray(v) ? v : v ? [v] : []).map((m: any) => String(m?.value ?? '')).filter(Boolean)

scim.post('/scim/v2/Groups', async (c) => {
  const b = await json(c)
  const name = typeof b.displayName === 'string' ? b.displayName.trim().slice(0, 64) : ''
  if (!name) throw new ScimError(400, 'displayName is required.', 'invalidValue')
  const [t] = await sql`select 1 from admin_roles where name = ${name}::citext`
  if (t) throw new ScimError(409, 'A group with that name already exists.', 'uniqueness')
  const external = typeof b.externalId === 'string' ? b.externalId.slice(0, 255) : null
  const [r] = await sql`insert into admin_roles (name, description, permissions, external_id, scim_made) values (${name}, 'Made by your identity provider.', ${[]}, ${external}, true) returning id::text, scim_id::text`
  await setMembers(r.id, memberIds(b.members), [], false)
  await scimAudit(c, 'scim.group_create', name, { members: memberIds(b.members).length })
  return out(c, await groupResource(await oneGroup(r.scim_id)), 201)
})

scim.patch('/scim/v2/Groups/:group', async (c) => {
  const g = await oneGroup(groupId(c))
  const b = await json(c)
  if (!Array.isArray(b.Operations)) throw new ScimError(400, `Send a ${PATCH} with Operations.`, 'invalidSyntax')
  for (const op of b.Operations) {
    const kind = String(op?.op ?? '').toLowerCase()
    const path = typeof op?.path === 'string' ? op.path : ''
    const filtered = /^members\[value eq "([^"]+)"\]$/i.exec(path)
    if (kind === 'remove' && filtered) await setMembers(g.id, [], [filtered[1]!], false)
    else if (kind === 'remove' && path.toLowerCase() === 'members') await setMembers(g.id, [], memberIds(op.value), !op.value)
    else if ((kind === 'add' || kind === 'replace') && path.toLowerCase() === 'members') await setMembers(g.id, memberIds(op.value), [], kind === 'replace')
    else if ((kind === 'replace' || kind === 'add') && (!path || path.toLowerCase() === 'displayname')) {
      const v = path ? op.value : op.value?.displayName
      if (typeof v === 'string' && v.trim()) {
        const [t] = await sql`select 1 from admin_roles where name = ${v.trim()}::citext and id <> ${g.id}`
        if (t) throw new ScimError(409, 'A group with that name already exists.', 'uniqueness')
        await sql`update admin_roles set name = ${v.trim().slice(0, 64)}, updated_at = now() where id = ${g.id}`
      }
      if (!path && op.value?.members) await setMembers(g.id, memberIds(op.value.members), [], kind === 'replace')
    } else if (path.toLowerCase() === 'externalid') await sql`update admin_roles set external_id = ${String(op.value ?? '').slice(0, 255)} where id = ${g.id}`
    else throw new ScimError(400, `That ${op?.op ?? 'missing'} operation is not supported on groups.`, 'invalidSyntax')
  }
  await scimAudit(c, 'scim.group_update', g.name, { operations: b.Operations.length })
  return out(c, await groupResource(await oneGroup(g.scim_id)))
})

scim.delete('/scim/v2/Groups/:group', async (c) => {
  const g = await oneGroup(groupId(c))
  const gone = await sql`delete from admin_roles where id = ${g.id} and scim_made returning 1`
  if (!gone.length) throw new ScimError(403, 'This role was made in the panel, so it can only be deleted there.')
  await scimAudit(c, 'scim.group_delete', g.name, null)
  return c.body(null, 204)
})
