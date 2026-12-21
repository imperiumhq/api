import { Hono, type Context } from 'hono'
import type { StoreEggDetail, StoreView, TemplateUpdate } from '../../../contract/types'
import { admin as requireAdmin } from '../../lib/auth'
import { seal } from '../../lib/crypto'
import { sql, type Sql } from '../../lib/db'
import { eggById, eggForTemplate, eggPage, kickStore, linkTo, repoKind, repoList, updateList, type StoredEgg } from '../../lib/egg-store'
import { GAME_ID, saveTemplate, SOFTWARE_ID, type TemplateInput } from '../../lib/eggs'
import { nameGame } from '../../lib/games'
import { branchOk, parseRepo } from '../../lib/github'
import { ApiError, bad, body, bool, conflict, notFound, str } from '../../lib/http'
import { limit } from '../../lib/ratelimit'
import { setOrigin } from '../../lib/template-history'
import { audit, idParam, like, optId } from './common'
import { matchFor, reading, replaceTemplate } from './templates'

export const store = new Hono()

const PAGE = 60
const MAX_REPOS = 100

const actor = (c: Context) => c.get('auth')?.user.id ?? null

async function view(): Promise<StoreView> {
  const [repos, updates, [state]] = await Promise.all([repoList(), updateList(), sql`select token_enc is not null as token, case when paused_until > now() then paused_until end as paused from store_state`])
  return { repos, updates, total: repos.reduce((n, r) => n + (r.enabled ? r.eggs : 0), 0), token: !!state?.token, pausedUntil: state?.paused ? new Date(state.paused).toISOString() : null }
}

store.get('/admin/store', async (c) => c.json(await view()))

store.post('/admin/store/sync', async (c) => {
  requireAdmin(c)
  limit(`store:sync:${actor(c)}`, 12, 10 * 60_000)
  const repo = optId((await body(c)).repo, 'repo')
  await sql`update store_repos set wanted_at = now() where enabled and (${repo}::bigint is null or id = ${repo}::bigint)`
  kickStore()
  return c.json(await view(), 202)
})

function branchOf(v: unknown) {
  const b = v === undefined || v === null ? '' : str(v, 'branch', { max: 200, optional: true })
  if (b && !branchOk(b)) throw bad('That is not a branch name.', 'branch')
  return b || null
}

store.post('/admin/store/repos', async (c) => {
  requireAdmin(c)
  const b = await body(c)
  const given = str(b.repo, 'repo', { max: 300 }).replace(/[?#].*$/, '')
  const tree = given.match(/^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/]+\/[^/]+)\/tree\/(.+?)\/?$/i)
  const repo = parseRepo(tree ? tree[1]! : given)
  if (!repo) throw bad('Enter a public GitHub repository, like pelican-eggs/minecraft.', 'repo')
  const branch = branchOf(b.branch || tree?.[2])
  const [n] = await sql`select count(*)::int as n from store_repos`
  if (n!.n >= MAX_REPOS) throw conflict(`The store reads at most ${MAX_REPOS} repositories.`)
  await sql.begin(async (tx) => {
    const [made] = await tx`insert into store_repos (repo, branch, wanted_at) values (${repo}, ${branch}, now()) on conflict do nothing returning id`
    if (!made) throw bad(`${repo} is on the list already.`, 'repo')
    await audit(c, 'store.repo_add', repo, null, { repo, branch }, tx)
  })
  kickStore()
  return c.json(await view(), 201)
})

store.patch('/admin/store/repos/:repo', async (c) => {
  requireAdmin(c)
  const id = idParam(c, 'repo', 'Repository')
  const enabled = bool((await body(c)).enabled, 'enabled')
  await sql.begin(async (tx) => {
    const [r] = await tx`update store_repos set enabled = ${enabled}, wanted_at = case when ${enabled} and commit_sha is null then now() end where id = ${id} returning repo`
    if (!r) throw notFound('Repository')
    await audit(c, enabled ? 'store.repo_on' : 'store.repo_off', r.repo, null, null, tx)
  })
  if (enabled) kickStore()
  return c.json(await view())
})

store.delete('/admin/store/repos/:repo', async (c) => {
  requireAdmin(c)
  const id = idParam(c, 'repo', 'Repository')
  await sql.begin(async (tx) => {
    const [r] = await tx`delete from store_repos where id = ${id} returning repo`
    if (!r) throw notFound('Repository')
    await audit(c, 'store.repo_remove', r.repo, null, null, tx)
  })
  return c.json(await view())
})

store.put('/admin/store/token', async (c) => {
  requireAdmin(c)
  const b = await body(c)
  const given = b.token === null || b.token === '' ? null : str(b.token, 'token', { max: 300 })
  if (given && !/^[A-Za-z0-9_-]{20,300}$/.test(given)) throw bad('That is not a GitHub token.', 'token')
  const sealed = given ? await seal(given) : null
  await sql`insert into store_state (token_enc) values (${sealed}) on conflict (one) do update set token_enc = excluded.token_enc, paused_until = null`
  await audit(c, given ? 'store.token_set' : 'store.token_remove', 'GitHub', null, null)
  return c.json(await view())
})

store.get('/admin/store/eggs', async (c) => {
  const offset = Number(c.req.query('offset') ?? 0)
  if (!Number.isInteger(offset) || offset < 0 || offset > 100_000) throw bad('offset must be a whole number.', 'offset')
  return c.json(await eggPage({ like: like(c.req.query('q')?.slice(0, 100)), repo: optId(c.req.query('repo'), 'repo'), limit: PAGE, offset }))
})

async function egg(c: Context) {
  const e = await eggById(idParam(c, 'egg', 'Template'))
  if (!e) throw notFound('Template')
  return e
}

const updateUrl = (e: StoredEgg) => `^https://raw\\.githubusercontent\\.com/${e.repo.replace(/[.\-]/g, '\\$&')}/(refs/heads/)?[^/]+/`

async function known(e: StoredEgg) {
  const installed = await sql`
    select t.id::text, t.name from templates t where lower(t.store_repo) = lower(${e.repo}) and t.store_path in (select path from store_eggs where repo_id = ${e.repoId} and slot = ${e.slot}) order by t.id`
  const similar = await sql`
    select t.id::text, t.name from templates t where t.store_repo is null
      and (lower(t.name) = lower(${e.read.template.name}) or (t.source #>> '{meta,update_url}' ~* ${updateUrl(e)} and right(t.source #>> '{meta,update_url}', ${e.path.length + 1}) = ${`/${e.path}`}))
    order by t.id limit 20`
  return { installed, similar }
}

store.get('/admin/store/eggs/:egg', async (c) => {
  const e = await egg(c)
  const t = e.read.template
  const out: StoreEggDetail = {
    id: e.id,
    name: t.name,
    description: t.description,
    author: t.author,
    game: t.game,
    software: t.software,
    repo: e.repo,
    path: e.path,
    ...(await known(e)),
    commit: e.origin.commit,
    sha: e.origin.sha,
    license: e.origin.license,
    format: e.format,
    exportedAt: e.exportedAt,
    link: linkTo(e.repo, e.origin.commit, e.path),
    licenseLink: `https://github.com/${e.repo}/tree/${e.origin.commit}`,
    reading: reading(e.read),
  }
  return c.json(out)
})

store.get('/admin/store/eggs/:egg/compare/:template', async (c) => c.json(await matchFor(idParam(c, 'template', 'Template'), (await egg(c)).read.template)))

function sameFile(e: StoredEgg, sha: unknown) {
  if (sha !== e.origin.sha) throw new ApiError(409, 'changed', 'This template changed in the store since you opened it. Look at it again first.')
}

const summary = (t: TemplateInput, e: StoredEgg) => ({ game: t.game, software: t.software, name: t.name, images: t.images, startup: t.startup, install: !!t.installScript, from: e.repo, path: e.path, commit: e.origin.commit })

store.post('/admin/store/eggs/:egg/install', async (c) => {
  requireAdmin(c)
  const e = await egg(c)
  const b = await body(c)
  sameFile(e, b.sha)
  const t: TemplateInput = { ...e.read.template }
  if (b.name !== undefined) t.name = str(b.name, 'name', { max: 191 })
  if (b.game !== undefined) t.game = str(b.game, 'game', { max: 40 })
  if (b.software !== undefined) t.software = str(b.software, 'software', { max: 40 })
  if (!GAME_ID.test(t.game)) throw bad('A game id is lowercase letters, numbers and dashes.', 'game')
  if (!SOFTWARE_ID.test(t.software)) throw bad('A software id is lowercase letters, numbers and dashes.', 'software')
  const existing = optId(b.replace, 'replace')
  const useNew = b.apply === undefined ? false : bool(b.apply, 'apply')
  const done = await sql.begin(async (tx) => {
    const db = tx as unknown as Sql
    if (existing) {
      const r = await replaceTemplate(db, existing, t, { keep: b.keep, useNew, reason: 'store', actor: actor(c) })
      await setOrigin(db, existing, e.origin)
      await audit(c, 'templates.update_store', r.before.name, null, summary(r.after, e), db)
      return { id: existing, applied: r.moved, queued: r.queued }
    }
    const id = await saveTemplate(db, t)
    await setOrigin(db, id, e.origin)
    await nameGame(db, t.game, t.name, repoKind(e.repo))
    await audit(c, 'templates.install', t.name, null, summary(t, e), db)
    return { id, applied: 0, queued: 0 }
  })
  return c.json(done, existing ? 200 : 201)
})

store.get('/admin/templates/:template/update', async (c) => {
  const id = idParam(c, 'template', 'Template')
  const e = await eggForTemplate(id)
  if (!e || !e.newer) return c.json({ update: null })
  const update: TemplateUpdate = { egg: e.id, sha: e.origin.sha, commit: e.origin.commit, repo: e.repo, path: e.path, license: e.origin.license, link: linkTo(e.repo, e.origin.commit, e.path), notes: e.read.notes, skipped: e.skipped, match: await matchFor(id, e.read.template) }
  return c.json({ update })
})

store.post('/admin/templates/:template/update', async (c) => {
  requireAdmin(c)
  const id = idParam(c, 'template', 'Template')
  const b = await body(c)
  const e = await eggForTemplate(id)
  if (!e) throw conflict('This template does not come from the store, or its file is gone there.')
  sameFile(e, b.sha)
  const useNew = b.apply === undefined ? false : bool(b.apply, 'apply')
  const done = await sql.begin(async (tx) => {
    const db = tx as unknown as Sql
    const r = await replaceTemplate(db, id, e.read.template, { keep: b.keep, useNew, reason: 'store', actor: actor(c) })
    await setOrigin(db, id, e.origin)
    await audit(c, 'templates.update_store', r.before.name, null, summary(r.after, e), db)
    return { id, applied: r.moved, queued: r.queued }
  })
  return c.json(done)
})

store.post('/admin/templates/:template/update/skip', async (c) => {
  requireAdmin(c)
  const id = idParam(c, 'template', 'Template')
  const e = await eggForTemplate(id)
  if (!e) throw conflict('This template does not come from the store, or its file is gone there.')
  sameFile(e, (await body(c)).sha)
  await sql`update templates set store_skip = ${e.origin.sha} where id = ${id}`
  return c.body(null, 204)
})
