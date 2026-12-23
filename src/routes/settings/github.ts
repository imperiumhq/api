import { runWork } from '../../daemon/tasks'
import { Hono, type Context } from 'hono'
import type { Deploy, GitRepo } from '../../../contract/types'
import { daemonFor, type Daemon } from '../../daemon/client'
import { open, seal } from '../../lib/crypto'
import { sql } from '../../lib/db'
import { latestCommit, newSecret, parseRepo, branchOk, privateArchive, tarballUrl, verifySignature } from '../../lib/github'
import { ApiError, bad, body, bool, conflict, notFound, str } from '../../lib/http'
import { access, log, type Access } from '../../lib/servers'
import { keepAlive } from '../../lib/stale'
import { mayStart } from '../../lib/start'
import { ensureFree } from '../../lib/work'
import { ensureDir, idParam, ip, iso, list, oneOf, panelBase, webhookLog } from './common'

export const github = new Hono()

export const REPO_LIMIT = 3

type RepoRow = { id: string; server_id: string; name: string; repository: string; branch: string; source_dir: string; target_dir: string; mode: 'overwrite' | 'mirror'; keep: string[]; token_enc: Uint8Array | null; auto_deploy: boolean; after: 'none' | 'restart' | 'command'; command: string; webhook_secret_enc: Uint8Array }

const repoRows = (serverId: string, id?: string) => sql`
  select id::text, server_id::text, name, repository, branch, source_dir, target_dir, mode, keep, token_enc, auto_deploy, after, command, webhook_secret_enc
  from git_repos where server_id = ${serverId} and (${id ?? null}::bigint is null or id = ${id ?? null}::bigint) order by git_repos.id` as Promise<RepoRow[]>

const repoView = (r: RepoRow, base: string): GitRepo => ({
  id: r.id,
  name: r.name,
  repository: r.repository,
  branch: r.branch,
  sourceDir: r.source_dir,
  targetDir: r.target_dir,
  mode: r.mode,
  keep: r.keep,
  private: !!r.token_enc,
  autoDeploy: r.auto_deploy,
  after: r.after,
  command: r.command,
  webhookUrl: `${base}/api/hooks/github/${r.id}`,
})

type DeployRow = { id: string; repo_id: string; commit_sha: string; message: string; trigger: Deploy['trigger']; author: string; status: Deploy['status']; error: string | null; started_at: string; finished_at: string | null }

const deployView = (d: DeployRow): Deploy => ({ id: d.id, repo: d.repo_id, commit: d.commit_sha, message: d.message, trigger: d.trigger, author: d.author, status: d.status, error: d.error, startedAt: iso(d.started_at)!, finishedAt: iso(d.finished_at) })

const dir = (v: unknown, field: string, fallback: string) => {
  const p = (str(v, field, { max: 255, optional: true }) || fallback).replace(/\/+$/, '') || '/'
  const abs = p.startsWith('/') ? p : `/${p}`
  if (abs.split('/').some((x) => x === '..' || x === '.') || /[\0\\]/.test(abs)) throw bad('Use a folder path like /plugins.', field)
  return abs
}

type Draft = { name: string; repository: string; branch: string; source_dir: string; target_dir: string; mode: 'overwrite' | 'mirror'; keep: string[]; token: string | null | undefined; auto_deploy: boolean; after: 'none' | 'restart' | 'command'; command: string }

function draft(b: Record<string, unknown>, prev?: RepoRow): Draft {
  const has = (k: string) => b[k] !== undefined
  const repository = has('repository') ? parseRepo(str(b.repository, 'repository', { max: 200 })) : prev?.repository
  if (!repository) throw bad('Use owner/name or a github.com link.', 'repository')
  const branch = has('branch') ? str(b.branch, 'branch', { max: 200 }) : (prev?.branch ?? 'main')
  if (!branchOk(branch)) throw bad("That isn't a valid branch name.", 'branch')
  const after = has('after') ? oneOf(b.after, 'after', ['none', 'restart', 'command'] as const) : (prev?.after ?? 'restart')
  const command = has('command') ? str(b.command, 'command', { max: 500, optional: true }) : (prev?.command ?? '')
  if (after === 'command' && !command) throw bad('Enter the command to run after a deploy.', 'command')
  const keep = has('keep') ? list(b.keep, 'keep', { max: 50, item: 255 }).map((k) => k.replace(/^\/+|\/+$/g, '')).filter(Boolean) : (prev?.keep ?? [])
  if (keep.some((k) => k.split('/').includes('..'))) throw bad('Keep paths stay inside the folder.', 'keep')
  const token = b.token === undefined ? undefined : b.token === null || b.token === '' ? null : str(b.token, 'token', { max: 255 })
  if (token && !/^(gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|[0-9a-f]{40})$/.test(token)) throw bad("That doesn't look like a GitHub token.", 'token')
  return {
    name: has('name') ? str(b.name, 'name', { max: 64, optional: true }) || repository.split('/')[1]! : (prev?.name ?? repository.split('/')[1]!),
    repository,
    branch,
    source_dir: has('sourceDir') ? dir(b.sourceDir, 'sourceDir', '/') : (prev?.source_dir ?? '/'),
    target_dir: has('targetDir') ? dir(b.targetDir, 'targetDir', '/') : (prev?.target_dir ?? '/'),
    mode: has('mode') ? oneOf(b.mode, 'mode', ['overwrite', 'mirror'] as const) : (prev?.mode ?? 'overwrite'),
    keep,
    token,
    auto_deploy: has('autoDeploy') ? bool(b.autoDeploy, 'autoDeploy') : (prev?.auto_deploy ?? true),
    after,
    command,
  }
}

github.get('/servers/:id/github', async (c) => {
  const a = await access(c, 'settings.github')
  const base = panelBase(c)
  const repos = await repoRows(a.server.id)
  const last = await sql`select distinct on (repo_id) id::text, repo_id::text, commit_sha, message, trigger, author, status, error, started_at, finished_at from git_deploys where repo_id = any(${repos.map((r) => r.id)}::bigint[]) order by repo_id, id desc`
  return c.json({ items: repos.map((r) => ({ ...repoView(r, base), lastDeploy: (() => { const d = last.find((x: DeployRow) => x.repo_id === r.id); return d ? deployView(d) : null })() })), limit: REPO_LIMIT })
})

github.post('/servers/:id/github', async (c) => {
  const a = await access(c, 'settings.github')
  const b = await body(c)
  const d = draft(b)
  mayRun(a, d, b.after !== undefined)
  const secret = newSecret()
  const id = await sql.begin(async (tx) => {
    await tx`select id from servers where id = ${a.server.id} for update`
    const [{ n }] = await tx`select count(*)::int as n from git_repos where server_id = ${a.server.id}`
    if (n >= REPO_LIMIT) throw conflict(`A server can have ${REPO_LIMIT} repositories. Disconnect one first.`)
    const [r] = await tx`
      insert into git_repos (server_id, name, repository, branch, source_dir, target_dir, mode, keep, token_enc, auto_deploy, after, command, webhook_secret_enc)
      values (${a.server.id}, ${d.name}, ${d.repository}, ${d.branch}, ${d.source_dir}, ${d.target_dir}, ${d.mode}, ${d.keep}, ${d.token ? await seal(d.token) : null}, ${d.auto_deploy}, ${d.after}, ${d.command}, ${await seal(secret)})
      returning id::text`
    return r.id as string
  })
  await log(a, 'github.connect', d.repository, { branch: d.branch }, ip(c))
  const [r] = await repoRows(a.server.id, id)
  return c.json({ repo: repoView(r!, panelBase(c)), secret }, 201)
})

function mayRun(a: Access, d: Draft, asked: boolean, prev?: RepoRow) {
  if (prev && prev.after === d.after && (d.after !== 'command' || prev.command === d.command)) return
  if (d.after === 'restart' && !a.permissions.includes('power.restart')) {
    if (asked || prev) throw new ApiError(403, 'forbidden', 'You need the right to restart this server to do that after a deploy.', 'after')
    d.after = 'none'
  }
  if (d.after === 'command' && !a.permissions.includes('console.send')) throw new ApiError(403, 'forbidden', 'You need the right to send commands on this server to run one after a deploy.', 'after')
}

async function own(a: Access, ref: string | undefined) {
  const [r] = await repoRows(a.server.id, idParam(ref, 'Repository'))
  if (!r) throw notFound('Repository')
  return r
}

github.put('/servers/:id/github/:repo', async (c) => {
  const a = await access(c, 'settings.github')
  const prev = await own(a, c.req.param('repo'))
  const d = draft(await body(c), prev)
  mayRun(a, d, true, prev)
  if (prev.token_enc && d.token === undefined && d.repository.toLowerCase() !== prev.repository.toLowerCase()) throw bad('Enter the GitHub token again when the repository changes.', 'token')
  const enc = d.token === undefined ? prev.token_enc : d.token === null ? null : await seal(d.token)
  await sql`
    update git_repos set name = ${d.name}, repository = ${d.repository}, branch = ${d.branch}, source_dir = ${d.source_dir}, target_dir = ${d.target_dir}, mode = ${d.mode}, keep = ${d.keep},
      token_enc = ${enc}, auto_deploy = ${d.auto_deploy}, after = ${d.after}, command = ${d.command}
    where id = ${prev.id}`
  await log(a, 'github.edit', d.repository, {}, ip(c))
  const [r] = await repoRows(a.server.id, prev.id)
  return c.json({ repo: repoView(r!, panelBase(c)) })
})

github.delete('/servers/:id/github/:repo', async (c) => {
  const a = await access(c, 'settings.github')
  const r = await own(a, c.req.param('repo'))
  await sql`delete from git_repos where id = ${r.id}`
  await log(a, 'github.disconnect', r.repository, {}, ip(c))
  return c.body(null, 204)
})

github.post('/servers/:id/github/:repo/secret', async (c) => {
  const a = await access(c, 'settings.github')
  const r = await own(a, c.req.param('repo'))
  const secret = newSecret()
  await sql`update git_repos set webhook_secret_enc = ${await seal(secret)} where id = ${r.id}`
  await log(a, 'github.secret', r.repository, {}, ip(c))
  return c.json({ secret })
})

github.get('/servers/:id/github/deploys', async (c) => {
  const a = await access(c, 'settings.github')
  const repo = c.req.query('repo')
  if (repo !== undefined && !/^\d{1,18}$/.test(repo)) throw bad('repo must be a repository id.', 'repo')
  const rows = await sql`
    select d.id::text, d.repo_id::text, d.commit_sha, d.message, d.trigger, d.author, d.status, d.error, d.started_at, d.finished_at
    from git_deploys d join git_repos r on r.id = d.repo_id
    where r.server_id = ${a.server.id} and (${repo ?? null}::bigint is null or d.repo_id = ${repo ?? null}::bigint)
    order by d.id desc limit 50`
  return c.json({ items: rows.map(deployView) })
})

const j = (...parts: string[]) => '/' + parts.join('/').split('/').filter(Boolean).join('/')
const rel = (p: string) => p.replace(/^\/+/, '')

type Entry = { name: string; kind?: string }

async function ls(d: Daemon, uuid: string, path: string, quiet = false): Promise<Entry[]> {
  try {
    const out = await d.call<Entry[] | null>('GET', `/api/servers/${uuid}/files/list-directory`, undefined, { directory: path })
    return Array.isArray(out) ? out.filter((e) => typeof e?.name === 'string') : []
  } catch (e) {
    if (quiet) return []
    throw e
  }
}

async function place(d: Daemon, uuid: string, src: string, dst: string, keep: string[], prefix: string, mirror: boolean) {
  const from = await ls(d, uuid, src)
  const there = await ls(d, uuid, dst, true)
  const kept = (r: string) => keep.includes(r)
  const inside = (r: string) => keep.some((k) => k.startsWith(`${r}/`))
  for (const e of from) {
    const r = prefix ? `${prefix}/${e.name}` : e.name
    const existing = there.find((x) => x.name === e.name)
    if (existing && kept(r)) continue
    if (existing && inside(r) && e.kind === 'directory' && existing.kind === 'directory') {
      await place(d, uuid, j(src, e.name), j(dst, e.name), keep, r, mirror)
      continue
    }
    if (existing) await d.call('POST', `/api/servers/${uuid}/files/delete`, { root: dst, files: [e.name] })
    await d.call('PUT', `/api/servers/${uuid}/files/rename`, { root: '/', files: [{ from: rel(j(src, e.name)), to: rel(j(dst, e.name)) }] })
  }
  if (mirror) {
    const gone = there.filter((x) => !from.some((e) => e.name === x.name)).filter((x) => {
      const r = prefix ? `${prefix}/${x.name}` : x.name
      return !kept(r) && !inside(r)
    })
    if (gone.length) await d.call('POST', `/api/servers/${uuid}/files/delete`, { root: dst, files: gone.map((x) => x.name) })
  }
}

type Run = { repo: RepoRow; server: { id: string; uuid: string; node_id: string }; trigger: Deploy['trigger']; commit?: { sha: string; message: string; author: string }; author: string }

export async function startDeploy(run: Run): Promise<string> {
  const c = run.commit
  const [row] = await sql`insert into git_deploys (repo_id, commit_sha, message, trigger, author, status) values (${run.repo.id}, ${c?.sha ?? ''}, ${c?.message ?? ''}, ${run.trigger}, ${c?.author || run.author}, 'queued') returning id::text`
  return row.id as string
}

async function afterDeploy(d: Daemon, repo: RepoRow, server: Run['server']): Promise<string | null> {
  if (repo.after === 'none') return null
  try {
    if (repo.after === 'restart') {
      await mayStart(server.id, false)
      await d.call('POST', `/api/servers/${server.uuid}/power`, { action: 'restart' })
    } else if (repo.command) await d.call('POST', `/api/servers/${server.uuid}/commands`, { commands: [repo.command] })
    return null
  } catch (e) {
    if (!(e instanceof ApiError)) throw e
    return `The files are in place, but the ${repo.after === 'restart' ? 'restart' : 'command'} did not work. ${e.message}`
  }
}

export async function runDeploy(id: string, run: Run): Promise<DeployRow> {
  const { repo, server } = run
  const tmp = `.imperium-deploy-${id}`
  const rest = keepAlive('deploy', id)
  let d: Daemon | undefined
  const fail = async (message: string) => {
    await sql`update git_deploys set status = 'failed', error = ${message}, finished_at = now() where id = ${id}`
  }
  try {
    await ensureFree(server.id)
    await sql`update git_deploys set status = 'running' where id = ${id}`
    const token = repo.token_enc ? await open(repo.token_enc) : null
    if (!run.commit) {
      const latest = await latestCommit(repo.repository, repo.branch, token)
      if (latest) await sql`update git_deploys set commit_sha = ${latest.sha}, message = ${latest.message}, author = case when author = '' then ${latest.author} else author end where id = ${id}`
    }
    const archive = token ? await privateArchive(repo.repository, repo.branch, token) : tarballUrl(repo.repository, repo.branch)
    d = await daemonFor(server.node_id)
    await d.call('POST', `/api/servers/${server.uuid}/files/create-directory`, { path: '/', name: tmp })
    await runWork(d, server.uuid, 'files/pull', { root: `/${tmp}`, url: archive, file_name: 'source.tar.gz' })
    await runWork(d, server.uuid, 'files/decompress', { root: `/${tmp}`, file: 'source.tar.gz' })
    const top = (await ls(d, server.uuid, `/${tmp}`)).find((e) => e.kind === 'directory' || (e.kind === undefined && e.name !== 'source.tar.gz'))
    if (!top) throw new ApiError(502, 'deploy', `GitHub sent an empty archive for ${repo.repository}@${repo.branch}.`)
    const src = j(tmp, top.name, repo.source_dir)
    await ensureDir(d, server.uuid, repo.target_dir)
    await place(d, server.uuid, src, repo.target_dir, repo.keep, '', repo.mode === 'mirror')
    await d.call('POST', `/api/servers/${server.uuid}/files/delete`, { root: '/', files: [tmp] }).catch(() => {})
    const note = await afterDeploy(d, repo, server)
    await sql`update git_deploys set status = 'success', error = ${note}, finished_at = now() where id = ${id}`
  } catch (e) {
    if (d) await d.call('POST', `/api/servers/${server.uuid}/files/delete`, { root: '/', files: [tmp] }).catch(() => {})
    await fail(e instanceof ApiError ? e.message.replace(/(https?:\/\/[^\s?]+)\?\S*/g, '$1') : 'The deploy failed on our side.')
  } finally {
    rest()
  }
  const [out] = await sql`select id::text, repo_id::text, commit_sha, message, trigger, author, status, error, started_at, finished_at from git_deploys where id = ${id}`
  return out as DeployRow
}

github.post('/servers/:id/github/:repo/deploy', async (c) => {
  const a = await access(c, 'settings.github')
  const r = await own(a, c.req.param('repo'))
  await ensureFree(a.server.id)
  const [busy] = await sql`select 1 from git_deploys where repo_id = ${r.id} and status in ('queued', 'running') and coalesce(beat_at, started_at) > now() - interval '3 minutes'`
  if (busy) throw conflict('A deploy is already running for this repository.')
  const run: Run = { repo: r, server: a.server, trigger: 'manual', author: a.user.username }
  const id = await startDeploy(run)
  const from = ip(c)
  const job = runDeploy(id, run).then(async (out) => {
    await log(a, out.status === 'success' ? 'github.deploy' : 'github.deploy.failed', r.repository, { deploy: out.id, commit: out.commit_sha }, from)
    return out
  })
  track(job)
  const out = await Promise.race([job, Bun.sleep(deployHold.ms).then(() => null)])
  if (out) return c.json(deployView(out), out.status === 'success' ? 201 : 202)
  const [now] = await sql`select id::text, repo_id::text, commit_sha, message, trigger, author, status, error, started_at, finished_at from git_deploys where id = ${id}`
  return c.json(deployView(now as DeployRow), 202)
})

export const deployHold = { ms: 10_000 }

const pending = new Set<Promise<unknown>>()
function track(job: Promise<unknown>) {
  const p = job.catch(() => {})
  pending.add(p)
  void p.finally(() => pending.delete(p))
}
export const settle = async () => {
  while (pending.size) await Promise.all([...pending])
}

export async function hook(c: Context) {
  const ref = c.req.param('repo')
  if (!ref || !/^\d{1,18}$/.test(ref)) throw notFound('Webhook')
  const raw = await c.req.text()
  const [r] = await sql`
    select g.id::text, g.server_id::text, g.name, g.repository, g.branch, g.source_dir, g.target_dir, g.mode, g.keep, g.token_enc, g.auto_deploy, g.after, g.command, g.webhook_secret_enc,
      s.uuid::text, s.node_id::text, s.status
    from git_repos g join servers s on s.id = g.server_id where g.id = ${ref}`
  if (!r) throw notFound('Webhook')
  if (!verifySignature(await open(r.webhook_secret_enc), raw, c.req.header('x-hub-signature-256'))) throw new ApiError(401, 'bad_signature', "The signature doesn't match. Copy the secret from the panel into the webhook on GitHub.")
  const event = c.req.header('x-github-event') ?? ''
  if (event === 'ping') return c.json({ ok: true, message: 'Webhook is connected.' })
  if (event !== 'push') return c.json({ ok: true, ignored: `GitHub ${event || 'unknown'} events don't deploy.` })
  let p: { ref?: string; after?: string; deleted?: boolean; head_commit?: { id?: string; message?: string; author?: { username?: string; name?: string } } | null; pusher?: { name?: string } }
  try {
    p = JSON.parse(raw)
  } catch {
    throw bad('The webhook body is not JSON. Set the content type to application/json on GitHub.')
  }
  if (p.ref !== `refs/heads/${r.branch}`) return c.json({ ok: true, ignored: `Only pushes to ${r.branch} deploy.` })
  if (p.deleted) return c.json({ ok: true, ignored: 'The branch was deleted.' })
  if (!r.auto_deploy) return c.json({ ok: true, ignored: 'Auto deploy is off for this repository.' })
  if (r.status === 'suspended') return c.json({ ok: true, ignored: 'The server is suspended.' })
  const repo = r as RepoRow
  const run: Run = {
    repo,
    server: { id: r.server_id, uuid: r.uuid, node_id: r.node_id },
    trigger: 'push',
    commit: { sha: String(p.head_commit?.id ?? p.after ?? '').slice(0, 40), message: String(p.head_commit?.message ?? '').split('\n')[0]!.slice(0, 200), author: String(p.head_commit?.author?.username ?? p.head_commit?.author?.name ?? p.pusher?.name ?? '').slice(0, 64) },
    author: 'github',
  }
  const id = await startDeploy(run)
  await webhookLog(r.server_id, 'github.push', r.repository, { deploy: id, commit: run.commit!.sha })
  track(runDeploy(id, run))
  return c.json({ ok: true, deploy: id }, 202)
}
