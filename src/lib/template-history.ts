import type { LostValue, TemplateOrigin, TemplateVersion } from '../../contract/types'
import { sql, type Sql } from './db'
import { imageList, saveTemplate, type TemplateInput } from './eggs'
import { notFound } from './http'

export type Reason = TemplateVersion['reason']

const KEEP = 20

type Row = Record<string, any>

export function originOf(t: Row): TemplateOrigin | null {
  return t.store_repo && t.store_path ? { repo: t.store_repo, path: t.store_path, commit: t.store_commit ?? '', sha: t.store_sha ?? '', license: t.store_license ?? '', print: t.store_print ?? '' } : null
}

export async function readTemplate(db: Sql, id: string, lock = false): Promise<{ row: Row; input: TemplateInput }> {
  const [t] = lock ? await db`select *, id::text as id from templates where id = ${id} for update` : await db`select *, id::text as id from templates where id = ${id}`
  if (!t) throw notFound('Template')
  const vars = await db`select env, name, description, default_value, rules, user_viewable, user_editable from template_variables where template_id = ${id} order by sort, id`
  return {
    row: t,
    input: {
      game: t.game,
      software: t.software,
      name: t.name,
      description: t.description,
      author: t.author,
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
      variables: vars.map((v: Row) => ({ env: v.env, name: v.name, description: v.description, defaultValue: v.default_value, rules: v.rules, userViewable: v.user_viewable, userEditable: v.user_editable })),
      source: t.source,
      runAs: t.run_as,
      defaults: t.defaults ?? {},
    },
  }
}

export async function keepVersion(db: Sql, id: string, was: { row: Row; input: TemplateInput }, reason: Reason, actor: string | null) {
  await db`insert into template_versions (template_id, actor_id, reason, data, origin) values (${id}, ${actor}, ${reason}, ${was.input}, ${originOf(was.row)})`
  await db`delete from template_versions where template_id = ${id} and id not in (select id from template_versions where template_id = ${id} order by id desc limit ${KEEP})`
}

export async function versionList(db: Sql, id: string): Promise<TemplateVersion[]> {
  const rows = await db`select v.id::text, v.reason, v.origin, v.created_at, u.username from template_versions v left join users u on u.id = v.actor_id where v.template_id = ${id} order by v.id desc`
  return rows.map((v: Row) => ({ id: v.id, reason: v.reason, by: v.username ?? null, at: new Date(v.created_at).toISOString(), origin: v.origin ?? null }))
}

export async function versionOf(db: Sql, id: string, version: string): Promise<{ input: TemplateInput; origin: TemplateOrigin | null }> {
  const [v] = await db`select data, origin from template_versions where id = ${version} and template_id = ${id}`
  if (!v) throw notFound('Version')
  return { input: v.data as TemplateInput, origin: v.origin ?? null }
}

export async function setOrigin(db: Sql, id: string, o: TemplateOrigin | null) {
  await db`update templates set store_repo = ${o?.repo ?? null}, store_path = ${o?.path ?? null}, store_commit = ${o?.commit ?? null}, store_sha = ${o?.sha ?? null}, store_license = ${o?.license ?? null}, store_print = ${o?.print ?? null}, store_skip = null where id = ${id}`
}

export async function restoreVersion(db: Sql, id: string, version: string, actor: string | null) {
  const now = await readTemplate(db, id, true)
  const old = await versionOf(db, id, version)
  await keepVersion(db, id, now, 'restore', actor)
  await saveTemplate(db, { ...old.input, game: now.input.game, software: now.input.software, name: now.input.name }, id)
  if (old.input.source === null) await db`update templates set source = null where id = ${id}`
  await setOrigin(db, id, old.origin)
  return { before: now.input, after: old.input }
}

export async function lostValues(db: Sql, id: string, next: TemplateInput): Promise<LostValue[]> {
  const keep = next.variables.map((v) => v.env)
  const rows = await db`
    select v.env, v.name, count(sv.variable_id)::int as servers from template_variables v left join server_variables sv on sv.variable_id = v.id
    where v.template_id = ${id} and not (v.env = any(${sql.array(keep, 'TEXT')})) group by v.id, v.env, v.name, v.sort order by v.sort, v.id`
  return rows as LostValue[]
}
