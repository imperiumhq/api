import { Hono, type Context } from 'hono'
import type { EggPreview, EggReading, TemplateMatch, TemplatePart } from '../../../contract/types'
import { daemonFor } from '../../daemon/client'
import { isDemo } from '../../demo/mode'
import { admin as requireAdmin } from '../../lib/auth'
import { sql, type Sql } from '../../lib/db'
import { baseOf, changedParts, changes, fileName, MAX_EGG, merge, parts, readEgg, toEgg, type ReadEgg } from '../../lib/egg-files'
import { eggFrom } from '../../lib/egg-net'
import { fromParsed, GAME_ID, imageList, renamesIn, saveTemplate, SOFTWARE_ID, templateInput, type TemplateInput } from '../../lib/eggs'
import { gameList, kinds, nameGame } from '../../lib/games'
import { ApiError, bad, body, bool, conflict, notFound, str } from '../../lib/http'
import { ONLINE } from '../../lib/nodes'
import { limit } from '../../lib/ratelimit'
import { queueSpecs } from '../../lib/spec'
import { keepVersion, lostValues, originOf, readTemplate, restoreVersion, setOrigin, versionList, versionOf, type Reason } from '../../lib/template-history'
import { audit, idParam, iso, isObj, list, optId } from './common'

export const templates = new Hono()

const select = (id: string | null) => sql`
  select t.*, t.id::text as id, t.uuid::text as uuid, (select count(*)::int from servers s where s.template_id = t.id) as servers, t.source is not null as from_egg, coalesce(t.source, 'null'::jsonb) #>> '{meta,update_url}' as update_url
  from templates t left join games g on g.id = t.game where (${id}::bigint is null or t.id = ${id}::bigint) order by g.sort nulls last, t.game, t.sort nulls last, t.software, t.name`

const variables = (ids: string[]) => sql`select template_id::text, env, name, description, default_value, rules, user_viewable, user_editable, sort from template_variables where template_id::text = any(${ids}) order by sort, id`

const row = (t: any, vars: any[]) => ({
  id: t.id,
  uuid: t.uuid,
  game: t.game,
  software: t.software,
  name: t.name,
  description: t.description,
  author: t.author,
  imported: t.from_egg,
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
  runAs: t.run_as,
  enabled: t.enabled,
  defaults: t.defaults ?? {},
  origin: originOf(t),
  updateUrl: t.update_url ?? null,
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
const actor = (c: Context) => c.get('auth')?.user.id ?? null

const quietParts: TemplatePart[] = ['description', 'author', 'images', 'startup', 'logs']

export async function spread(db: Sql, id: string, before: TemplateInput, after: TemplateInput, useNew: boolean) {
  const touched = changedParts(before, after)
  let moved = 0
  if (before.game !== after.game || before.software !== after.software) await db`update servers set game = ${after.game}, software = ${after.software} where template_id = ${id}`
  if (useNew) {
    const ids = new Set<string>()
    const add = (rows: { id: string }[]) => rows.forEach((r) => ids.add(r.id))
    if (before.startup !== after.startup) add(await db`update servers set startup = ${after.startup}, updated_at = now() where template_id = ${id} and startup = ${before.startup} returning id::text`)
    const swaps = before.images.flatMap((x) => {
      const next = after.images.find((y) => y.label === x.label)
      return next && next.image !== x.image && !after.images.some((y) => y.image === x.image) ? [[x.image, next.image] as const] : []
    })
    for (const [from, to] of swaps) add(await db`update servers set image = ${to}, updated_at = now() where template_id = ${id} and image = ${from} returning id::text`)
    moved = ids.size
  }
  const needed = moved > 0 || (before.runAs ?? null) !== (after.runAs ?? null) || touched.some((p) => !quietParts.includes(p))
  return { moved, queued: needed ? await queueSpecs({ template: id }, db) : 0 }
}

const keepOf = (v: unknown): TemplatePart[] => {
  if (v === undefined || v === null) return []
  return list(v, 'keep').map((x) => {
    if (typeof x !== 'string' || !parts.includes(x as TemplatePart)) throw bad(`keep can hold ${parts.join(', ')}.`, 'keep')
    return x as TemplatePart
  })
}

export async function replaceTemplate(db: Sql, id: string, next: TemplateInput, opts: { keep: unknown; useNew: boolean; reason: Reason; actor: string | null }) {
  const was = await readTemplate(db, id, true)
  const after = merge(was.input, next, keepOf(opts.keep), baseOf(was.input.source, was.input))
  await keepVersion(db, id, was, opts.reason, opts.actor)
  await saveTemplate(db, after, id)
  return { before: was.input, after, ...(await spread(db, id, was.input, after, opts.useNew)) }
}

export const reading = (r: ReadEgg): EggReading => {
  const t = r.template
  const done = t.configStartup.done
  return {
    name: t.name,
    game: t.game,
    software: t.software,
    description: t.description,
    author: t.author,
    images: t.images,
    startup: t.startup,
    stop: t.stop,
    ready: typeof done === 'string' ? [done].filter(Boolean) : Array.isArray(done) ? done.filter((x): x is string => typeof x === 'string') : [],
    files: Object.keys(t.configFiles),
    features: t.features,
    installImage: t.installImage,
    installEntrypoint: t.installEntrypoint,
    installScript: t.installScript,
    variables: t.variables,
    notes: r.notes,
  }
}

export async function matchFor(id: string, next: TemplateInput): Promise<TemplateMatch> {
  const { input } = await readTemplate(sql, id)
  const base = baseOf(input.source, input)
  const [n] = await sql`select count(*)::int as servers from servers where template_id = ${id}`
  return { id, name: input.name, game: input.game, software: input.software, servers: n!.servers, changes: changes(input, next), mine: base ? changedParts(base, input) : null, lost: await lostValues(sql, id, next) }
}

async function closest(r: ReadEgg): Promise<string | null> {
  const link = typeof r.egg.meta?.update_url === 'string' ? r.egg.meta.update_url : null
  const t = r.template
  const [hit] = await sql`
    select id::text from templates
    where (${link}::text is not null and source #>> '{meta,update_url}' = ${link}) or lower(name) = lower(${t.name})
    order by (game = ${t.game} and software = ${t.software} and name = ${t.name}) desc, (source #>> '{meta,update_url}' is not distinct from ${link}) desc, (game = ${t.game}) desc, id limit 1`
  return hit?.id ?? null
}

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

const MAX_READ = 50

templates.post('/admin/templates/read', async (c) => {
  requireAdmin(c)
  const items = list((await body(c)).items, 'items')
  if (!items.length || items.length > MAX_READ) throw bad(`Send 1 to ${MAX_READ} eggs at once.`, 'items')
  const out: EggPreview[] = []
  for (const [i, x] of items.entries()) {
    if (!isObj(x)) throw bad('Each item must be an object.', `items.${i}`)
    const name = typeof x.name === 'string' && x.name ? x.name.slice(0, 300) : typeof x.url === 'string' ? x.url.slice(0, 300) : `Egg ${i + 1}`
    try {
      if (typeof x.url === 'string') limit(`eggs:link:${actor(c)}`, 60, 10 * 60_000)
      const r = readEgg(typeof x.url === 'string' ? await eggFrom(x.url, MAX_EGG) : (x.text ?? x.egg))
      const near = await closest(r)
      out.push({ name, egg: r.egg, reading: reading(r), match: near ? await matchFor(near, r.template) : null, error: null })
    } catch (e) {
      if (!(e instanceof ApiError)) throw e
      out.push({ name, egg: null, reading: null, match: null, error: e.message })
    }
  }
  return c.json({ items: out })
})

templates.post('/admin/templates/compare', async (c) => {
  requireAdmin(c)
  const b = await body(c)
  const id = optId(b.template, 'template')
  if (!id) throw bad('Pick a template to compare with.', 'template')
  return c.json(await matchFor(id, readEgg(b.egg ?? b.text).template))
})

templates.post('/admin/templates/import', async (c) => {
  requireAdmin(c)
  const b = await body(c)
  const raw = isObj(b.egg) || typeof b.egg === 'string' ? b.egg : typeof b.text === 'string' ? b.text : b
  const hint = { game: typeof b.game === 'string' ? b.game.trim() : c.req.query('game'), software: typeof b.software === 'string' ? b.software.trim() : c.req.query('software') }
  if (hint.game && !GAME_ID.test(hint.game)) throw bad('game must be lowercase letters, numbers and dashes.', 'game')
  if (hint.software && !SOFTWARE_ID.test(hint.software)) throw bad('software must be lowercase letters, numbers and dashes.', 'software')
  const viaDaemon = c.req.query('via') === 'daemon'
  const r = readEgg(raw, hint)
  let t: TemplateInput = r.template
  if (viaDaemon) {
    let node = optId(c.req.query('node') ?? b.node, 'node')
    if (!node) {
      const [n] = await sql`select id::text from nodes where not maintenance and token_enc is not null and api_url is not null order by (last_seen_at > now() - ${ONLINE}::interval) desc nulls last, id limit 1`
      if (!n) throw conflict('No connected node can read eggs right now. Import without via=daemon instead.')
      node = n.id as string
    }
    const parsed = await (await daemonFor(node)).call('POST', '/api/eggs/parse', r.egg)
    t = fromParsed(parsed, r.egg, hint)
  }
  if (b.name !== undefined) t = { ...t, name: str(b.name, 'name', { max: 191 }) }
  const existing = optId(b.replace, 'replace')
  if (existing) {
    const [e] = await sql`select id from templates where id = ${existing}`
    if (!e) throw bad('The template to replace was not found.', 'replace')
  }
  const useNew = b.apply === undefined ? false : bool(b.apply, 'apply')
  const done = await sql.begin(async (tx) => {
    const db = tx as unknown as Sql
    if (existing) {
      const { before, after, moved, queued } = await replaceTemplate(db, existing, t, { keep: b.keep, useNew, reason: 'import', actor: actor(c) })
      await setOrigin(db, existing, null)
      await audit(c, 'templates.import', before.name, summary(before), { ...summary(after), via: viaDaemon ? 'daemon' : 'panel', replaced: existing }, db)
      return { id: existing, moved, queued }
    }
    const id = await saveTemplate(db, t)
    await nameGame(db, t.game, t.name)
    await audit(c, 'templates.import', t.name, null, { ...summary(t), via: viaDaemon ? 'daemon' : 'panel', replaced: null }, db)
    return { id, moved: 0, queued: 0 }
  })
  return c.json({ ...(await one(done.id)), applied: done.moved, queued: done.queued }, existing ? 200 : 201)
})

templates.put('/admin/templates/order', async (c) => {
  requireAdmin(c)
  const ids = [...new Set(list((await body(c)).templates, 'templates').map((x) => optId(x, 'templates')))]
  if (ids.length > 5000) throw bad('That is too many templates at once.', 'templates')
  await sql.begin(async (tx) => {
    for (const [i, id] of ids.entries()) await tx`update templates set sort = ${i} where id = ${id}`
    await audit(c, 'templates.order', `${ids.length} templates`, null, null, tx)
  })
  return c.body(null, 204)
})

templates.get('/admin/templates/:template', async (c) => {
  const id = idParam(c, 'template', 'Template')
  const t = await one(id)
  const [use] = await sql`select count(*) filter (where startup = ${t.startup})::int as startup from servers where template_id = ${id}`
  const images = await sql`select image, count(*)::int as servers from servers where template_id = ${id} group by image`
  return c.json({ ...t, use: { servers: t.servers, startup: use!.startup, images: Object.fromEntries(images.map((x: { image: string; servers: number }) => [x.image, x.servers])) } })
})

templates.patch('/admin/templates/:template', async (c) => {
  requireAdmin(c)
  const id = idParam(c, 'template', 'Template')
  const enabled = bool((await body(c)).enabled, 'enabled')
  await sql.begin(async (tx) => {
    const [t] = await tx`update templates set enabled = ${enabled} where id = ${id} returning name`
    if (!t) throw notFound('Template')
    await audit(c, enabled ? 'templates.on' : 'templates.off', t.name, null, null, tx)
  })
  return c.json(await one(id))
})

templates.put('/admin/templates/:template', async (c) => {
  requireAdmin(c)
  const id = idParam(c, 'template', 'Template')
  const b = await body(c)
  const t = templateInput(b)
  const renames = renamesIn(b.variables, t.variables)
  const detach = 'source' in b && b.source === null
  const useNew = b.apply === undefined ? false : bool(b.apply, 'apply') && !isDemo()
  const done = await sql.begin(async (tx) => {
    const db = tx as unknown as Sql
    const was = await readTemplate(db, id, true)
    if (typeof b.updatedAt === 'string' && b.updatedAt !== iso(was.row.updated_at)) throw conflict(`${was.input.name} was changed by someone else while you had it open. Load it again to see the changes.`)
    const after: TemplateInput = { ...was.input, ...t, source: was.input.source }
    if (JSON.stringify(after) !== JSON.stringify(was.input)) await keepVersion(db, id, was, 'edit', actor(c))
    await saveTemplate(db, t, id, renames)
    if (detach) await tx`update templates set source = null where id = ${id}`
    await audit(c, 'templates.update', was.input.name, summary(was.input), summary(t), tx)
    return spread(db, id, was.input, after, useNew)
  })
  return c.json({ ...(await one(id)), applied: done.moved, queued: done.queued })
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

templates.get('/admin/templates/:template/egg', async (c) => {
  const { input } = await readTemplate(sql, idParam(c, 'template', 'Template'))
  c.header('content-disposition', `attachment; filename="${fileName(input)}"`)
  return c.json(toEgg(input))
})

templates.post('/admin/templates/:template/copy', async (c) => {
  requireAdmin(c)
  const from = idParam(c, 'template', 'Template')
  const id = await sql.begin(async (tx) => {
    const db = tx as unknown as Sql
    const { input, row: was } = await readTemplate(db, from)
    const stem = `${input.name.slice(0, 170)} copy`
    const taken = new Set((await tx`select name from templates where game = ${input.game} and software = ${input.software} and starts_with(name, ${stem})`).map((x: { name: string }) => x.name))
    let name = stem
    for (let i = 2; taken.has(name); i++) name = `${stem} ${i}`
    const id = await saveTemplate(db, { ...input, name })
    await setOrigin(db, id, originOf(was))
    await tx`insert into mount_templates (mount_id, template_id) select mount_id, ${id}::bigint from mount_templates where template_id = ${from}`
    await audit(c, 'templates.copy', name, { name: input.name }, { name }, tx)
    return id
  })
  return c.json(await one(id), 201)
})

const MOVE_STOP = ['installing', 'transferring', 'restoring']

templates.get('/admin/templates/:template/servers', async (c) => {
  const id = idParam(c, 'template', 'Template')
  await one(id)
  const rows = await sql`
    select s.short_id as id, s.name, s.status, n.name as node, u.username as owner, s.startup = t.startup as usual
    from servers s join templates t on t.id = s.template_id join nodes n on n.id = s.node_id join users u on u.id = s.owner_id
    where s.template_id = ${id} order by s.name, s.id limit 2000`
  return c.json({ servers: rows.map((s: any) => ({ id: s.id, name: s.name, node: s.node, owner: s.owner, ownStartup: !s.usual, busy: MOVE_STOP.includes(s.status) })) })
})

templates.post('/admin/templates/:template/move', async (c) => {
  requireAdmin(c)
  const id = idParam(c, 'template', 'Template')
  const b = await body(c)
  const to = optId(b.to, 'to')
  if (!to || to === id) throw bad('Pick another template to move them to.', 'to')
  const picked = b.servers === undefined || b.servers === 'all' ? null : list(b.servers, 'servers').map((x) => str(x, 'servers', { max: 64 }))
  if (picked && !picked.length) throw bad('Pick at least one server.', 'servers')
  const keepStartup = b.keepStartup === undefined ? true : bool(b.keepStartup, 'keepStartup')
  const done = await sql.begin(async (tx) => {
    const db = tx as unknown as Sql
    const old = (await readTemplate(db, id)).input
    const [dest] = await tx`select name, game, software, startup, images from templates where id = ${to} for share`
    if (!dest) throw bad('That template was not found.', 'to')
    const images = imageList(dest.images)
    if (!images.length) throw bad(`${dest.name} has no images set up yet.`, 'to')
    const rows = (await tx`
      select s.id::text, s.short_id, s.name, s.status, s.image, s.startup, exists (select 1 from server_work w where w.server_id = s.id and w.finished_at is null) as busy
      from servers s where s.template_id = ${id} and (${picked === null} or s.short_id = any(${sql.array(picked ?? [], 'TEXT')})) order by s.id for update of s`) as { id: string; short_id: string; name: string; status: string | null; image: string; startup: string; busy: boolean }[]
    const fresh = (await tx`select id::text, env from template_variables where template_id = ${to}`) as { id: string; env: string }[]
    const skipped: string[] = []
    let moved = 0
    for (const s of rows) {
      if (s.busy || MOVE_STOP.includes(s.status ?? '')) {
        skipped.push(s.name)
        continue
      }
      const kept = (await tx`select v.env, sv.value from server_variables sv join template_variables v on v.id = sv.variable_id where sv.server_id = ${s.id}`) as { env: string; value: string }[]
      await tx`delete from server_variables where server_id = ${s.id}`
      for (const v of fresh) {
        const k = kept.find((x) => x.env === v.env)
        if (k) await tx`insert into server_variables (server_id, variable_id, value) values (${s.id}, ${v.id}, ${k.value})`
      }
      const startup = keepStartup && s.startup !== old.startup ? s.startup : dest.startup
      const image = images.some((x) => x.image === s.image) ? s.image : images[0]!.image
      await tx`update servers set template_id = ${to}, game = ${dest.game}, software = ${dest.software}, startup = ${startup}, image = ${image}, updated_at = now(), spec_dirty_at = coalesce(spec_dirty_at, now()), spec_next_at = null, spec_tries = 0 where id = ${s.id}`
      moved++
    }
    await audit(c, 'templates.move', old.name, { template: old.name }, { template: dest.name, moved, skipped: skipped.length }, tx)
    return { moved, skipped }
  })
  return c.json(done)
})

templates.get('/admin/templates/:template/versions', async (c) => {
  const id = idParam(c, 'template', 'Template')
  await one(id)
  return c.json({ versions: await versionList(sql, id) })
})

templates.get('/admin/templates/:template/versions/:version', async (c) => {
  const id = idParam(c, 'template', 'Template')
  const v = await versionOf(sql, id, idParam(c, 'version', 'Version'))
  return c.json({ changes: changes((await readTemplate(sql, id)).input, v.input), lost: await lostValues(sql, id, v.input) })
})

templates.post('/admin/templates/:template/versions/:version/restore', async (c) => {
  requireAdmin(c)
  const id = idParam(c, 'template', 'Template')
  const version = idParam(c, 'version', 'Version')
  const b = await body(c)
  const useNew = b.apply === undefined ? false : bool(b.apply, 'apply')
  const done = await sql.begin(async (tx) => {
    const db = tx as unknown as Sql
    const { before, after } = await restoreVersion(db, id, version, actor(c))
    await audit(c, 'templates.restore', before.name, summary(before), summary(after), tx)
    return spread(db, id, before, { ...after, game: before.game, software: before.software }, useNew)
  })
  return c.json({ ...(await one(id)), applied: done.moved, queued: done.queued })
})

templates.get('/admin/games', async (c) => c.json(await gameList({ all: true, hidden: true })))

templates.put('/admin/games', async (c) => {
  requireAdmin(c)
  const ids = [...new Set(list((await body(c)).games, 'games').map((x) => gameId(x)))]
  if (ids.length > 2000) throw bad('That is too many games at once.', 'games')
  await sql.begin(async (tx) => {
    for (const [i, id] of ids.entries()) await tx`insert into games (id, sort) values (${id}, ${i}) on conflict (id) do update set sort = excluded.sort, updated_at = now()`
    await audit(c, 'games.order', `${ids.length} games`, null, null, tx)
  })
  return c.json(await gameList({ all: true, hidden: true }))
})

function gameId(v: unknown) {
  if (typeof v !== 'string' || !GAME_ID.test(v)) throw bad('A game id is lowercase letters, numbers and dashes.', 'game')
  return v
}

templates.put('/admin/games/:game', async (c) => {
  requireAdmin(c)
  const id = gameId(c.req.param('game'))
  const b = await body(c)
  const name = b.name === undefined ? null : str(b.name, 'name', { max: 64, optional: true })
  const kind = b.kind === undefined ? null : str(b.kind, 'kind')
  if (kind && !kinds.includes(kind as never)) throw bad(`kind must be ${kinds.join(', ')}.`, 'kind')
  const enabled = b.enabled === undefined ? null : bool(b.enabled, 'enabled')
  await sql.begin(async (tx) => {
    const [was] = await tx`select name, kind, enabled from games where id = ${id} for update`
    await tx`insert into games (id, name, kind, enabled) values (${id}, coalesce(${name}::text, ''), ${kind}::text, coalesce(${enabled}::boolean, true))
      on conflict (id) do update set name = coalesce(${name}::text, games.name), kind = coalesce(${kind}::text, games.kind), enabled = coalesce(${enabled}::boolean, games.enabled), updated_at = now()`
    const [now] = await tx`select name, kind, enabled from games where id = ${id}`
    await audit(c, 'games.update', id, was ?? null, now, tx)
  })
  return c.json((await gameList({ all: true, hidden: true })).find((x) => x.id === id))
})
