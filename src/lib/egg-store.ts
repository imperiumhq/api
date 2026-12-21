import { createHash } from 'node:crypto'
import type { GameKind, StoreEgg, StoreRepo, TemplateOrigin } from '../../contract/types'
import { isDemo } from '../demo/mode'
import { hash, open } from './crypto'
import { sql, type Sql } from './db'
import { changes, readEgg, type ReadEgg } from './egg-files'
import { download } from './egg-net'
import type { TemplateInput } from './eggs'
import { ApiError } from './http'

const API = 'api.github.com'
const RAW = 'raw.githubusercontent.com'
const MAX_LIST = 16 * 1024 * 1024
const MAX_FILE = 1024 * 1024
const MAX_FILES = 2000
const WIDTH = 6
const DAY = '1 day'

export class Paused extends Error {
  constructor(public until: Date) {
    super('GitHub asks the panel to wait')
  }
}

type Json = Record<string, any>
const isObj = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v)

export function pauseFrom(status: number, headers: Headers, now = Date.now()): Date | null {
  if (status !== 403 && status !== 429) return null
  const after = Number(headers.get('retry-after'))
  if (after > 0) return new Date(now + Math.min(after, 3600) * 1000)
  if (headers.get('x-ratelimit-remaining') === '0') {
    const reset = Number(headers.get('x-ratelimit-reset')) * 1000
    return new Date(Math.min(Math.max(reset || 0, now + 60_000), now + 2 * 3600_000))
  }
  return status === 429 ? new Date(now + 10 * 60_000) : null
}

async function github(path: string, repo: string, db: Sql): Promise<Json> {
  const [state] = await db`select token_enc, paused_until from store_state`
  if (state?.paused_until && new Date(state.paused_until) > new Date()) throw new Paused(new Date(state.paused_until))
  const token = state?.token_enc ? await open(state.token_enc) : null
  const r = await download(`https://${API}${path}`, { max: MAX_LIST, hosts: [API], headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', ...(token ? { authorization: `Bearer ${token}` } : {}) } })
  const until = pauseFrom(r.status, r.headers)
  if (until) {
    await db`insert into store_state (paused_until) values (${until}) on conflict (one) do update set paused_until = excluded.paused_until`
    throw new Paused(until)
  }
  if (r.status === 401) throw new ApiError(502, 'source_denied', 'GitHub does not accept the token any more. Replace it or take it out.')
  if (r.status === 404 || r.status === 422) throw new ApiError(502, 'source_unavailable', `GitHub has no public repository ${repo}, or its branch is gone.`)
  if (r.status === 409) throw new ApiError(502, 'source_unavailable', `${repo} is empty.`)
  if (r.status !== 200) throw new ApiError(502, 'source_unavailable', `GitHub answered with ${r.status}. Try again later.`)
  try {
    const v = JSON.parse(new TextDecoder().decode(r.bytes))
    if (isObj(v)) return v
  } catch {}
  throw new ApiError(502, 'source_unavailable', 'GitHub sent something that could not be read. Try again later.')
}

const SHA = /^[0-9a-f]{40}$/
const old = /(^|\/)(outdated|old|deprecated|archived?)(\/|$)/i

export type TreeFile = { path: string; sha: string }

export function eggFiles(tree: unknown): TreeFile[] {
  if (!Array.isArray(tree)) return []
  return tree
    .filter((x): x is Json => isObj(x) && x.type === 'blob' && typeof x.path === 'string' && typeof x.sha === 'string' && SHA.test(x.sha))
    .filter((x) => x.path.length <= 500 && !x.path.startsWith('.') && !x.path.includes('/.') && !/[\\\0-\x1f]/.test(x.path) && !x.path.split('/').some((p: string) => p === '..' || p === ''))
    .filter((x) => /\.(json|ya?ml)$/i.test(x.path) && /egg/i.test(x.path) && !old.test(x.path) && Number(x.size ?? 0) <= MAX_FILE)
    .slice(0, MAX_FILES)
    .map((x) => ({ path: x.path, sha: x.sha }))
}

export function slotOf(path: string) {
  const at = path.lastIndexOf('/')
  const name = path.slice(at + 1).toLowerCase().replace(/\.(json|ya?ml)$/, '').replace(/\b(pterodactyl|pelican|egg|ptdl|plcn)\b/g, '')
  return `${path.slice(0, at + 1)}${name.replace(/[^a-z0-9]+/g, '')}`
}

export const blobSha = (bytes: Uint8Array) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')

const nothing: TemplateInput = { game: '', software: '', name: '', description: '', author: '', images: [], startup: '', stop: '', configFiles: {}, configStartup: {}, configLogs: {}, installImage: null, installEntrypoint: null, installScript: null, features: [], fileDenylist: [], variables: [], source: null }
export const printOf = (t: TemplateInput) => hash(JSON.stringify(changes(nothing, t).map((c) => [c.part, c.after])))

const encoded = (path: string) => path.split('/').map(encodeURIComponent).join('/')
export const linkTo = (repo: string, commit: string, path: string) => `https://github.com/${repo}/blob/${commit}/${encoded(path)}`

async function fetchEgg(repo: string, commit: string, f: TreeFile): Promise<ReadEgg | null> {
  const r = await download(`https://${RAW}/${repo}/${commit}/${encoded(f.path)}`, { max: MAX_FILE, hosts: [RAW] })
  if (r.status === 429) throw new Paused(new Date(Date.now() + 10 * 60_000))
  if (r.status !== 200) throw new ApiError(502, 'source_unavailable', `GitHub answered with ${r.status} for ${f.path}. Try again later.`)
  if (blobSha(r.bytes) !== f.sha) throw new ApiError(502, 'source_unavailable', `${f.path} is not the file GitHub listed, so it was not used.`)
  try {
    return readEgg(new TextDecoder().decode(r.bytes))
  } catch {
    return null
  }
}

const dateOf = (v: unknown) => {
  const t = typeof v === 'string' ? Date.parse(v) : Number.NaN
  return Number.isNaN(t) || t > Date.now() + 86_400_000 ? null : new Date(t)
}

type Repo = { id: string; repo: string; branch: string | null; commit_sha: string | null; license: string }

async function syncRepo(r: Repo, db: Sql) {
  const head = await github(`/repos/${r.repo}/commits/${encodeURIComponent(r.branch ?? 'HEAD')}`, r.repo, db)
  const commit = String(head.sha ?? '')
  if (!SHA.test(commit)) throw new ApiError(502, 'source_unavailable', 'GitHub sent something that could not be read. Try again later.')
  if (commit === r.commit_sha) return
  const info = await github(`/repos/${r.repo}`, r.repo, db)
  const spdx = isObj(info.license) && typeof info.license.spdx_id === 'string' && info.license.spdx_id !== 'NOASSERTION' ? info.license.spdx_id.slice(0, 60) : ''
  const tree = await github(`/repos/${r.repo}/git/trees/${commit}?recursive=1`, r.repo, db)
  const files = eggFiles(tree.tree)
  const have = new Map((await db`select path, sha from store_eggs where repo_id = ${r.id}`).map((x: TreeFile) => [x.path, x.sha]))
  const todo = files.filter((f) => have.get(f.path) !== f.sha)
  let skipped = 0
  let next = 0
  let stop = false
  await Promise.all(
    Array.from({ length: Math.min(WIDTH, todo.length) }, async () => {
      while (!stop && next < todo.length) {
        const f = todo[next++]!
        let egg: ReadEgg | null
        try {
          egg = await fetchEgg(r.repo, commit, f)
        } catch (e) {
          stop = true
          throw e
        }
        if (!egg) {
          skipped++
          await db`delete from store_eggs where repo_id = ${r.id} and path = ${f.path}`
          continue
        }
        const t = egg.template
        await db`
          insert into store_eggs (repo_id, path, slot, sha, commit_sha, print, format, name, author, description, game, software, exported_at, egg)
          values (${r.id}, ${f.path}, ${slotOf(f.path)}, ${f.sha}, ${commit}, ${printOf(t)}, ${String(egg.egg.meta.version)}, ${t.name}, ${t.author}, ${t.description.slice(0, 2000)}, ${t.game}, ${t.software}, ${dateOf(egg.egg.exported_at)}, ${egg.egg})
          on conflict (repo_id, path) do update set slot = excluded.slot, sha = excluded.sha, commit_sha = excluded.commit_sha, print = excluded.print, format = excluded.format, name = excluded.name, author = excluded.author,
            description = excluded.description, game = excluded.game, software = excluded.software, exported_at = excluded.exported_at, egg = excluded.egg`
      }
    }),
  )
  if (tree.truncated !== true) await db`delete from store_eggs where repo_id = ${r.id} and not (path = any(${sql.array(files.map((f) => f.path), 'TEXT')}))`
  await db`update store_repos set commit_sha = ${commit}, license = ${spdx}, skipped = ${skipped} where id = ${r.id}`
}

export async function syncStore(db: Sql = sql) {
  if (isDemo()) return { read: 0 }
  let read = 0
  for (;;) {
    const [state] = await db`select paused_until from store_state where paused_until > now()`
    if (state) return { read, pausedUntil: new Date(state.paused_until).toISOString() }
    const [r] = (await db`
      update store_repos set lease_until = now() + interval '10 minutes' where id = (
        select id from store_repos where enabled and (lease_until is null or lease_until < now())
          and (wanted_at is not null or (synced_at is not null and synced_at < now() - ${DAY}::interval))
        order by wanted_at nulls last, id limit 1 for update skip locked)
      returning id::text, repo, branch, commit_sha, license`) as Repo[]
    if (!r) return { read }
    try {
      await syncRepo(r, db)
      await db`update store_repos set synced_at = now(), wanted_at = null, lease_until = null, error = null where id = ${r.id}`
      read++
    } catch (e) {
      if (e instanceof Paused) {
        await db`insert into store_state (paused_until) values (${e.until}) on conflict (one) do update set paused_until = excluded.paused_until`
        await db`update store_repos set lease_until = null where id = ${r.id}`
        return { read, pausedUntil: e.until.toISOString() }
      }
      const known = e instanceof ApiError
      await db`update store_repos set synced_at = now(), wanted_at = null, lease_until = null, error = ${known ? e.message : 'Something went wrong while reading it.'} where id = ${r.id}`
      if (!known) throw e
    }
  }
}

export async function repoList(db: Sql = sql): Promise<StoreRepo[]> {
  const rows = await db`
    select r.id::text, r.repo, r.branch, r.license, r.enabled, r.commit_sha, r.skipped, r.error, r.synced_at, r.enabled and (r.wanted_at is not null or r.lease_until > now()) as syncing,
      (select count(distinct slot)::int from store_eggs e where e.repo_id = r.id) as eggs
    from store_repos r order by r.id`
  return rows.map((r: Json) => ({ id: r.id, repo: r.repo, branch: r.branch, license: r.license, enabled: r.enabled, commit: r.commit_sha, eggs: r.eggs, skipped: r.skipped, error: r.error, syncedAt: r.synced_at ? new Date(r.synced_at).toISOString() : null, syncing: !!r.syncing }))
}

export async function updateList(db: Sql = sql) {
  const rows = await db`
    select t.id::text as template, t.name, t.game, t.software, r.repo, (select count(*)::int from servers s where s.template_id = t.id) as servers
    from templates t join store_repos r on lower(r.repo) = lower(t.store_repo) join store_eggs e on e.repo_id = r.id and e.path = t.store_path
    where r.enabled and e.print is distinct from t.store_print and e.sha is distinct from t.store_skip order by t.name, t.id`
  return rows.map((x: Json) => ({ template: x.template, name: x.name, game: x.game, software: x.software, servers: x.servers, repo: x.repo }))
}

export async function eggPage(q: { like: string | null; repo: string | null; limit: number; offset: number }, db: Sql = sql): Promise<{ items: StoreEgg[]; total: number }> {
  const rows = await db`
    with best as (
      select distinct on (e.repo_id, e.slot) e.id, e.repo_id, e.slot, e.name, e.description, e.author, e.game, e.software, e.path, r.repo
      from store_eggs e join store_repos r on r.id = e.repo_id
      where r.enabled and (${q.repo}::bigint is null or r.id = ${q.repo}::bigint)
      order by e.repo_id, e.slot, e.exported_at desc nulls last, e.format desc, e.id
    ), hits as (
      select * from best where ${q.like}::text is null or name ilike ${q.like} or description ilike ${q.like} or path ilike ${q.like}
    )
    select h.*, h.id::text as id, (select count(*)::int from hits) as total,
      coalesce((select jsonb_agg(jsonb_build_object('id', t.id::text, 'name', t.name) order by t.id) from templates t join store_eggs e on e.repo_id = h.repo_id and e.slot = h.slot and e.path = t.store_path where lower(t.store_repo) = lower(h.repo)), '[]'::jsonb) as installed
    from hits h order by (${q.like}::text is not null and h.name ilike ${q.like}) desc, lower(h.name), h.id limit ${q.limit} offset ${q.offset}`
  return {
    total: rows[0]?.total ?? 0,
    items: rows.map((e: Json) => ({ id: e.id, name: e.name, description: e.description, author: e.author, game: e.game, software: e.software, repo: e.repo, path: e.path, installed: e.installed })),
  }
}

export type StoredEgg = { id: string; repo: string; path: string; slot: string; repoId: string; format: string; exportedAt: string | null; origin: TemplateOrigin; read: ReadEgg }

const stored = (e: Json): StoredEgg => ({
  id: e.id,
  repo: e.repo,
  path: e.path,
  slot: e.slot,
  repoId: e.repo_id,
  format: e.format,
  exportedAt: e.exported_at ? new Date(e.exported_at).toISOString() : null,
  origin: { repo: e.repo, path: e.path, commit: e.commit_sha, sha: e.sha, license: e.license, print: e.print },
  read: readEgg(e.egg),
})

export async function eggById(id: string, db: Sql = sql): Promise<StoredEgg | null> {
  const [e] = await db`select e.*, e.id::text as id, e.repo_id::text as repo_id, r.repo, r.license from store_eggs e join store_repos r on r.id = e.repo_id where e.id = ${id}`
  return e ? stored(e) : null
}

export async function eggForTemplate(id: string, db: Sql = sql): Promise<(StoredEgg & { newer: boolean; skipped: boolean }) | null> {
  const [e] = await db`
    select e.*, e.id::text as id, e.repo_id::text as repo_id, r.repo, r.license, e.print is distinct from t.store_print as newer, e.sha is not distinct from t.store_skip as skip
    from templates t join store_repos r on lower(r.repo) = lower(t.store_repo) join store_eggs e on e.repo_id = r.id and e.path = t.store_path where t.id = ${id}`
  return e ? { ...stored(e), newer: e.newer, skipped: e.skip } : null
}

const kindOfRepo: [RegExp, GameKind][] = [
  [/\/voice$/i, 'voice'],
  [/\/chatbots?$/i, 'bot'],
  [/\/(generic|software|database|storage|monitoring|tooling)$/i, 'app'],
]
export const repoKind = (repo: string) => kindOfRepo.find(([re]) => re.test(repo))?.[1] ?? null

let going: Promise<unknown> | null = null

export function kickStore(db: Sql = sql) {
  if (going) return false
  going = syncStore(db)
    .catch((e) => console.error('template store:', e instanceof Error ? e.message : e))
    .finally(() => (going = null))
  return true
}

export const storeIdle = async () => void (await going)

export async function storeJobs(db: Sql = sql) {
  const [due] = await db`
    select 1 from store_repos where enabled and (lease_until is null or lease_until < now()) and (wanted_at is not null or (synced_at is not null and synced_at < now() - ${DAY}::interval)) limit 1`
  return { started: !!due && !isDemo() && kickStore(db) }
}
