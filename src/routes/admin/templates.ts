import { Hono } from 'hono'
import { admin as requireAdmin } from '../../lib/auth'
import { sql } from '../../lib/db'
import { bad, body, conflict, notFound } from '../../lib/http'
import { fromEgg, fromParsed, imageList, saveTemplate, templateInput, type TemplateInput } from '../../lib/eggs'
import { ONLINE } from '../../lib/nodes'
import { daemonFor } from '../../daemon/client'
import { audit, idParam, iso, isObj, optId } from './common'

export const templates = new Hono()

const select = (id: string | null) => sql`
  select t.*, t.id::text as id, t.uuid::text as uuid, (select count(*)::int from servers s where s.template_id = t.id) as servers
  from templates t where (${id}::bigint is null or t.id = ${id}::bigint) order by t.game, t.software, t.name`

const variables = (ids: string[]) => sql`select template_id::text, env, name, description, default_value, rules, user_viewable, user_editable, sort from template_variables where template_id::text = any(${ids}) order by sort, id`

const row = (t: any, vars: any[]) => ({
  id: t.id,
  uuid: t.uuid,
  game: t.game,
  software: t.software,
  name: t.name,
  description: t.description,
  author: t.author,
  imported: t.source !== null,
  images: imageList(t.images),
  startup: t.startup,
  stop: t.stop,
  configFiles: t.config_files,
  configStartup: t.config_startup,
  configLogs: t.config_logs,
  installImage: t.install_image,
  installEntrypoint: t.install_entry,
  installScript: t.install_script,
  features: t.features,
  fileDenylist: t.file_denylist,
  variables: vars
    .filter((v) => v.template_id === t.id)
    .map((v) => ({ env: v.env, name: v.name, description: v.description, defaultValue: v.default_value, rules: v.rules, userViewable: v.user_viewable, userEditable: v.user_editable })),
  servers: t.servers,
  createdAt: iso(t.created_at),
  updatedAt: iso(t.updated_at),
})

async function one(id: string) {
  const [t] = await select(id)
  if (!t) throw notFound('Template')
  return row(t, await variables([id]))
}

const summary = (t: TemplateInput) => ({ game: t.game, software: t.software, name: t.name, images: t.images, startup: t.startup, stop: t.stop, features: t.features, variables: t.variables.map((v) => v.env), install: !!t.installScript })

templates.get('/admin/templates', async (c) => {
  const rows = await select(null)
  const vars = await variables(rows.map((t: { id: string }) => t.id))
  return c.json(rows.map((t: any) => row(t, vars)))
})

templates.post('/admin/templates', async (c) => {
  requireAdmin(c)
  const t = templateInput(await body(c))
  const id = await sql.begin(async (tx) => {
    const id = await saveTemplate(tx, t)
    await audit(c, 'templates.create', t.name, null, summary(t), tx)
    return id
  })
  return c.json(await one(id), 201)
})

templates.post('/admin/templates/import', async (c) => {
  requireAdmin(c)
  const b = await body(c)
  const egg = isObj(b.egg) ? b.egg : b
  const hint = { game: typeof b.game === 'string' ? b.game.trim() : c.req.query('game'), software: typeof b.software === 'string' ? b.software.trim() : c.req.query('software') }
  if (hint.game && !/^[a-z0-9][a-z0-9_-]{0,39}$/.test(hint.game)) throw bad('game must be lowercase letters, numbers and dashes.', 'game')
  if (hint.software && !/^[a-z0-9][a-z0-9_.-]{0,39}$/.test(hint.software)) throw bad('software must be lowercase letters, numbers and dashes.', 'software')
  let t: TemplateInput
  if (c.req.query('via') === 'daemon') {
    fromEgg(egg, hint)
    let node = optId(c.req.query('node') ?? b.node, 'node')
    if (!node) {
      const [n] = await sql`select id::text from nodes where not maintenance and token_enc is not null and api_url is not null order by (last_seen_at > now() - ${ONLINE}::interval) desc nulls last, id limit 1`
      if (!n) throw conflict('No connected node can read eggs right now. Import without via=daemon instead.')
      node = n.id as string
    }
    const parsed = await (await daemonFor(node)).call('POST', '/api/eggs/parse', egg)
    t = fromParsed(parsed, egg, hint)
  } else t = fromEgg(egg, hint)
  const existing = optId(b.replace, 'replace')
  if (existing) {
    const [e] = await sql`select id from templates where id = ${existing}`
    if (!e) throw bad('The template to replace was not found.', 'replace')
  }
  const id = await sql.begin(async (tx) => {
    const id = await saveTemplate(tx, t, existing ?? undefined)
    await audit(c, 'templates.import', t.name, null, { ...summary(t), via: c.req.query('via') === 'daemon' ? 'daemon' : 'panel', replaced: existing }, tx)
    return id
  })
  return c.json(await one(id), existing ? 200 : 201)
})

templates.put('/admin/templates/:template', async (c) => {
  requireAdmin(c)
  const id = idParam(c, 'template', 'Template')
  const before = await one(id)
  const b = await body(c)
  const t = templateInput(b)
  const detach = 'source' in b && b.source === null
  await sql.begin(async (tx) => {
    await saveTemplate(tx, t, id)
    if (detach) await tx`update templates set source = null where id = ${id}`
    await audit(c, 'templates.update', before.name, { game: before.game, software: before.software, name: before.name, images: before.images, startup: before.startup, stop: before.stop, features: before.features, variables: before.variables.map((v) => v.env) }, summary(t), tx)
  })
  return c.json(await one(id))
})

templates.delete('/admin/templates/:template', async (c) => {
  requireAdmin(c)
  const id = idParam(c, 'template', 'Template')
  const t = await one(id)
  if (t.servers > 0) throw conflict(`${t.servers} server${t.servers === 1 ? ' uses' : 's use'} ${t.name}. Move ${t.servers === 1 ? 'it' : 'them'} to another template first.`)
  await sql.begin(async (tx) => {
    await tx`delete from templates where id = ${id}`
    await audit(c, 'templates.delete', t.name, { game: t.game, software: t.software, name: t.name }, null, tx)
  })
  return c.body(null, 204)
})
