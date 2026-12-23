import { Hono } from 'hono'
import { sql, type Sql } from '../../lib/db'
import { hideLogin } from '../../lib/hidden'
import { imageList } from '../../lib/eggs'
import { bad, body, bool, forbidden, notFound, str } from '../../lib/http'
import { check } from '../../lib/rules'
import { access, log, type Access } from '../../lib/servers'
import { sendSpec, type Sent } from '../../lib/spec'
import { idParam, ip, type Db } from './common'

export const startup = new Hono()

type Var = { id: string; env: string; name: string; description: string; default_value: string; rules: string; user_editable: boolean; user_viewable: boolean; value: string }

export const variables = (db: Db, serverId: string, all = false) => db`
  select v.id::text, v.env, v.name, v.description, v.default_value, v.rules, v.user_editable, v.user_viewable, coalesce(sv.value, v.default_value) as value
  from template_variables v join servers s on s.template_id = v.template_id
  left join server_variables sv on sv.variable_id = v.id and sv.server_id = s.id
  where s.id = ${serverId} and (${all} or v.user_viewable) order by v.sort, v.id` as Promise<Var[]>

const view = (v: Var) => ({ env: v.env, name: v.name, description: v.description, value: v.value, default: v.default_value, rules: v.rules, required: /(^|\|)required(\||$)/.test(v.rules), editable: v.user_editable })

export const adminView = (v: Var) => ({ ...view(v), viewable: v.user_viewable })

async function info(a: Access) {
  const [s] = await sql`select s.startup, s.image, s.memory_mib, t.startup as template_startup, t.images from servers s join templates t on t.id = s.template_id where s.id = ${a.server.id}`
  return s
}

startup.get('/servers/:id/startup', async (c) => {
  const a = await access(c, 'startup.read')
  const s = await info(a)
  const open = a.permissions.includes('startup.write') || a.permissions.includes('databases.view-password')
  return c.json({
    startup: s.startup,
    templateStartup: s.template_startup,
    image: s.image,
    images: imageList(s.images),
    memoryMiB: Number(s.memory_mib),
    variables: (await variables(sql, a.server.id)).map(view).map((v) => (open ? v : { ...v, value: hideLogin(v.value) })),
  })
})

function values(raw: unknown): [string, unknown][] {
  if (Array.isArray(raw)) return raw.map((x) => [String((x as { env?: unknown })?.env ?? ''), (x as { value?: unknown })?.value])
  if (raw && typeof raw === 'object') return Object.entries(raw as Record<string, unknown>)
  throw bad('Send the variables to change.', 'variables')
}

export async function changeVariables(serverId: string, raw: unknown, opts: { admin: boolean }) {
  const wanted = values(raw)
  if (!wanted.length) throw bad('Send the variables to change.', 'variables')
  const all = await variables(sql, serverId, opts.admin)
  const changes: { v: Var; value: string }[] = []
  for (const [env, raw] of wanted) {
    const v = all.find((x) => x.env === env)
    if (!v) throw bad(`${env || 'That'} isn't a startup variable on this server.`, `variables.${env}`)
    if (!v.user_editable && !opts.admin) throw forbidden(`${v.name} can't be changed on this server.`)
    if (raw !== null && raw !== undefined && typeof raw !== 'string' && typeof raw !== 'number' && typeof raw !== 'boolean') throw bad(`${v.name} must be text.`, `variables.${env}`)
    const value = raw === null || raw === undefined ? '' : String(raw).trim()
    if (value.length > 4096) throw bad(`${v.name} is too long.`, `variables.${env}`)
    const err = check(value, v.rules, v.name)
    if (err) throw bad(err, `variables.${env}`)
    changes.push({ v, value })
  }
  const sent = await sql.begin(async (tx): Promise<Sent> => {
    for (const ch of changes) await tx`insert into server_variables (server_id, variable_id, value) values (${serverId}, ${ch.v.id}, ${ch.value}) on conflict (server_id, variable_id) do update set value = excluded.value`
    return sendSpec(serverId, tx as unknown as Sql)
  })
  return { changed: changes.map((x) => x.v.env), synced: sent.synced }
}

startup.put('/servers/:id/startup/variables', async (c) => {
  const a = await access(c, 'startup.write')
  const b = await body(c)
  const { changed, synced } = await changeVariables(a.server.id, b.variables, { admin: false })
  await log(a, 'startup.variables', changed.join(', '), { variables: changed }, ip(c))
  return c.json({ variables: (await variables(sql, a.server.id)).map(view), synced })
})

const mountsOf = (serverId: string) => sql`
  select m.id::text, m.name, m.description, m.target, m.read_only as "readOnly", exists (select 1 from server_mounts sm where sm.mount_id = m.id and sm.server_id = s.id) as "on"
  from servers s join mount_nodes mn on mn.node_id = s.node_id join mounts m on m.id = mn.mount_id
  where s.id = ${serverId} and m.user_mountable and exists (select 1 from mount_templates mt where mt.mount_id = m.id and mt.template_id = s.template_id) order by m.name` as Promise<{ id: string; name: string; description: string; target: string; readOnly: boolean; on: boolean }[]>

startup.get('/servers/:id/mounts', async (c) => {
  const a = await access(c, 'startup.read')
  return c.json({ items: await mountsOf(a.server.id) })
})

startup.put('/servers/:id/mounts/:mount', async (c) => {
  const a = await access(c, 'startup.write')
  const id = idParam(c.req.param('mount'), 'Mount')
  const on = bool((await body(c)).on, 'on')
  const m = (await mountsOf(a.server.id)).find((x) => x.id === id)
  if (!m) throw notFound('Mount')
  const sent = await sql.begin(async (tx) => {
    if (on) await tx`insert into server_mounts (server_id, mount_id) values (${a.server.id}, ${id}) on conflict do nothing`
    else await tx`delete from server_mounts where server_id = ${a.server.id} and mount_id = ${id}`
    return sendSpec(a.server.id, tx as unknown as Sql)
  })
  await log(a, on ? 'startup.mount' : 'startup.unmount', m.name, {}, ip(c))
  return c.json({ items: await mountsOf(a.server.id), synced: sent.synced })
})

startup.put('/servers/:id/startup/image', async (c) => {
  const a = await access(c, 'startup.image')
  const b = await body(c)
  const wanted = str(b.image, 'image', { max: 500 })
  const s = await info(a)
  const choice = imageList(s.images).find((x) => x.image === wanted || x.label === wanted)
  if (!choice) throw bad('Pick one of the images this game offers.', 'image')
  const sent = await sql.begin(async (tx) => {
    await tx`update servers set image = ${choice.image}, updated_at = now() where id = ${a.server.id}`
    return sendSpec(a.server.id, tx as unknown as Sql)
  })
  await log(a, 'startup.image', choice.label, { image: choice.image }, ip(c))
  return c.json({ image: choice.image, label: choice.label, synced: sent.synced })
})
