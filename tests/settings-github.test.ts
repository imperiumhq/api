import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { open } from '../src/lib/crypto'
import { sql } from '../src/lib/db'
import { sign, useGithubFetch } from '../src/lib/github'
import { settle } from '../src/routes/settings/github'
import { api, calls, reply, signIn, user, world, type Call } from './helpers'

async function member(serverId: string, permissions: string[]) {
  const u = await user()
  await sql`insert into server_members (server_id, user_id, permissions) values (${serverId}, ${u.id}, ${permissions})`
  return { ...u, cookie: await signIn(u.id) }
}

beforeEach(() =>
  useGithubFetch(async () => new Response(JSON.stringify({ sha: '4f9c2e1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', commit: { message: 'Raise spawn protection\n\nmore', author: { name: 'Mara' } }, author: { login: 'mara-okafor' } }), { status: 200 })),
)
afterEach(() => useGithubFetch())

const repo = { repository: 'https://github.com/example/server-config.git', branch: 'main', targetDir: '/plugins', keep: 'LuckPerms, CoreProtect/database.db', autoDeploy: true, after: 'restart' }

async function connect(w: Awaited<ReturnType<typeof world>>, extra: Record<string, unknown> = {}) {
  const r = await api('POST', '/servers/smp00001/github', { cookie: w.cookie, body: { ...repo, ...extra } })
  expect(r.status).toBe(201)
  return r.data as { repo: any; secret: string }
}

function fakeFiles() {
  const tree: Record<string, { name: string; kind: string }[]> = {
    '/.imperium-deploy-1': [{ name: 'source.tar.gz', kind: 'file' }, { name: 'server-config-main', kind: 'directory' }],
    '/.imperium-deploy-1/server-config-main': [{ name: 'Essentials', kind: 'directory' }, { name: 'LuckPerms', kind: 'directory' }, { name: 'CoreProtect', kind: 'directory' }],
    '/.imperium-deploy-1/server-config-main/CoreProtect': [{ name: 'config.yml', kind: 'file' }, { name: 'database.db', kind: 'file' }],
    '/plugins': [{ name: 'Essentials', kind: 'directory' }, { name: 'LuckPerms', kind: 'directory' }, { name: 'CoreProtect', kind: 'directory' }, { name: 'Old', kind: 'directory' }],
    '/plugins/CoreProtect': [{ name: 'config.yml', kind: 'file' }, { name: 'database.db', kind: 'file' }],
  }
  reply('GET /api/servers/.*/files/list-directory', (c: Call) => tree[c.query!.directory!] ?? [])
}

describe('repositories', () => {
  test('connect seals the token and secret, lists without them', async () => {
    const w = await world()
    const r = await connect(w, { token: 'ghp_abcdefghijklmnopqrstuvwxyz0123' })
    expect(r.secret).toMatch(/^whsec_[A-Za-z0-9]{24}$/)
    expect(r.repo).toMatchObject({ name: 'server-config', repository: 'example/server-config', branch: 'main', sourceDir: '/', targetDir: '/plugins', mode: 'overwrite', keep: ['LuckPerms', 'CoreProtect/database.db'], private: true, autoDeploy: true, after: 'restart' })
    expect(r.repo.webhookUrl).toEndWith(`/api/hooks/github/${r.repo.id}`)
    const [row] = await sql`select token_enc, webhook_secret_enc from git_repos`
    expect(await open(row.token_enc)).toBe('ghp_abcdefghijklmnopqrstuvwxyz0123')
    expect(await open(row.webhook_secret_enc)).toBe(r.secret)
    const list = await api('GET', '/servers/smp00001/github', { cookie: w.cookie })
    expect(list.data.items.length).toBe(1)
    expect(JSON.stringify(list.data)).not.toContain(r.secret)
    expect(JSON.stringify(list.data)).not.toContain('ghp_')
  })

  test('edit, new secret, disconnect', async () => {
    const w = await world()
    const r = await connect(w)
    const e = await api('PUT', `/servers/smp00001/github/${r.repo.id}`, { cookie: w.cookie, body: { branch: 'dev', mode: 'mirror', after: 'command', command: 'reload' } })
    expect(e.status).toBe(200)
    expect(e.data.repo).toMatchObject({ branch: 'dev', mode: 'mirror', after: 'command', command: 'reload', targetDir: '/plugins' })
    const s = await api('POST', `/servers/smp00001/github/${r.repo.id}/secret`, { cookie: w.cookie })
    expect(s.data.secret).not.toBe(r.secret)
    expect((await api('DELETE', `/servers/smp00001/github/${r.repo.id}`, { cookie: w.cookie })).status).toBe(204)
    expect((await api('DELETE', `/servers/smp00001/github/${r.repo.id}`, { cookie: w.cookie })).status).toBe(404)
  })

  test('validation and the limit', async () => {
    const w = await world()
    const post = (body: Record<string, unknown>) => api('POST', '/servers/smp00001/github', { cookie: w.cookie, body: { ...repo, ...body } })
    expect((await post({ repository: 'nope' })).status).toBe(422)
    expect((await post({ branch: '../main' })).status).toBe(422)
    expect((await post({ targetDir: '/../etc' })).status).toBe(422)
    expect((await post({ mode: 'yolo' })).status).toBe(422)
    expect((await post({ after: 'command', command: '' })).status).toBe(422)
    expect((await post({ token: 'password123' })).status).toBe(422)
    for (let i = 0; i < 3; i++) expect((await post({})).status).toBe(201)
    expect((await post({})).status).toBe(409)
  })
})

describe('deploys', () => {
  test('manual deploy pulls the tarball, honours keep and restarts', async () => {
    const w = await world()
    const r = await connect(w)
    fakeFiles()
    const d = await api('POST', `/servers/smp00001/github/${r.repo.id}/deploy`, { cookie: w.cookie })
    expect(d.status).toBe(201)
    expect(d.data).toMatchObject({ status: 'success', trigger: 'manual', commit: '4f9c2e1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', message: 'Raise spawn protection', author: 'owner', error: null })
    const pull = calls.find((c) => c.path.endsWith('/files/pull'))!
    expect(pull.body).toEqual({ root: '/.imperium-deploy-1', url: 'https://codeload.github.com/example/server-config/tar.gz/main', file_name: 'source.tar.gz' })
    const renames = calls.filter((c) => c.path.endsWith('/files/rename')).map((c) => (c.body as any).files[0])
    expect(renames).toEqual([
      { from: '.imperium-deploy-1/server-config-main/Essentials', to: 'plugins/Essentials' },
      { from: '.imperium-deploy-1/server-config-main/CoreProtect/config.yml', to: 'plugins/CoreProtect/config.yml' },
    ])
    const deletes = calls.filter((c) => c.path.endsWith('/files/delete')).map((c) => c.body)
    expect(deletes).toContainEqual({ root: '/plugins', files: ['Essentials'] })
    expect(deletes).toContainEqual({ root: '/plugins/CoreProtect', files: ['config.yml'] })
    expect(deletes).not.toContainEqual({ root: '/plugins', files: ['Old'] })
    expect(deletes.at(-1)).toEqual({ root: '/', files: ['.imperium-deploy-1'] })
    expect(calls.find((c) => c.path.endsWith('/power'))!.body).toEqual({ action: 'restart' })
    const hist = await api('GET', '/servers/smp00001/github/deploys', { cookie: w.cookie })
    expect(hist.data.items.length).toBe(1)
  })

  test('mirror mode removes files that are not in the repo', async () => {
    const w = await world()
    const r = await connect(w, { mode: 'mirror', after: 'command', command: 'lp sync' })
    fakeFiles()
    await api('POST', `/servers/smp00001/github/${r.repo.id}/deploy`, { cookie: w.cookie })
    expect(calls.filter((c) => c.path.endsWith('/files/delete')).map((c) => c.body)).toContainEqual({ root: '/plugins', files: ['Old'] })
    expect(calls.find((c) => c.path.endsWith('/commands'))!.body).toEqual({ commands: ['lp sync'] })
  })

  test('failures are recorded with a message and the scratch folder is cleaned', async () => {
    const w = await world()
    const r = await connect(w)
    const { ApiError } = await import('../src/lib/http')
    reply('POST /api/servers/.*/files/pull', () => {
      throw new ApiError(502, 'daemon_error', 'https://codeload.github.com/... answered 404 Not Found')
    })
    const d = await api('POST', `/servers/smp00001/github/${r.repo.id}/deploy`, { cookie: w.cookie })
    expect(d.status).toBe(202)
    expect(d.data.status).toBe('failed')
    expect(d.data.error).toContain('404')
    expect(calls.at(-1)!.body).toEqual({ root: '/', files: ['.imperium-deploy-1'] })
  })

  test('a private repository goes through a short link, the token never reaches the node', async () => {
    const w = await world()
    const token = 'ghp_abcdefghijklmnopqrstuvwxyz0123'
    const r = await connect(w, { token })
    const asked: string[] = []
    useGithubFetch(async (url, init) => {
      asked.push(url)
      if (!url.includes('/tarball/')) return new Response('{}', { status: 404 })
      expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${token}`)
      return new Response(null, { status: 302, headers: { location: 'https://codeload.github.com/example/server-config/legacy.tar.gz/refs/heads/main?token=SHORT' } })
    })
    fakeFiles()
    const d = await api('POST', `/servers/smp00001/github/${r.repo.id}/deploy`, { cookie: w.cookie })
    expect(d.data.status).toBe('success')
    expect((calls.find((c) => c.path.endsWith('/files/pull'))!.body as { url: string }).url).toContain('codeload.github.com')
    expect(JSON.stringify(calls)).not.toContain(token)
    const { ApiError } = await import('../src/lib/http')
    reply('POST /api/servers/.*/files/pull', () => {
      throw new ApiError(502, 'daemon_error', 'https://codeload.github.com/example/x?token=SHORT answered 404')
    })
    const bad = await api('POST', `/servers/smp00001/github/${r.repo.id}/deploy`, { cookie: w.cookie })
    expect(bad.data.error).toBe('https://codeload.github.com/example/x answered 404')
  })

  test('a token without access is explained, and links to elsewhere are refused', async () => {
    const w = await world()
    const r = await connect(w, { token: 'ghp_abcdefghijklmnopqrstuvwxyz0123' })
    const answer = async (res: Response) => {
      useGithubFetch(async () => res.clone())
      return (await api('POST', `/servers/smp00001/github/${r.repo.id}/deploy`, { cookie: w.cookie })).data.error as string
    }
    expect(await answer(new Response('', { status: 404 }))).toContain('does not show example/server-config@main')
    expect(await answer(new Response('', { status: 401 }))).toContain('refused the token')
    expect(await answer(new Response(null, { status: 302, headers: { location: 'https://evil.example/x' } }))).toContain('answered 302')
    expect(calls.filter((c) => c.path.endsWith('/files/pull'))).toHaveLength(0)
  })

  test('files stay in place when only the restart is refused', async () => {
    const w = await world()
    const r = await connect(w)
    fakeFiles()
    await sql`update nodes set maintenance = true`
    const d = await api('POST', `/servers/smp00001/github/${r.repo.id}/deploy`, { cookie: w.cookie })
    expect(d.data).toMatchObject({ status: 'success' })
    expect(d.data.error).toContain('under maintenance')
  })
})

describe('webhook', () => {
  const push = (body: unknown, secret: string, event = 'push') => {
    const raw = JSON.stringify(body)
    return { raw, headers: { 'x-hub-signature-256': sign(secret, raw), 'x-github-event': event, 'content-type': 'application/json' } }
  }
  const hook = async (id: string, raw: string, headers: Record<string, string>) => {
    const res = await (await import('./helpers')).app.request(`/api/hooks/github/${id}`, { method: 'POST', headers, body: raw })
    return { status: res.status, data: await res.json() }
  }
  const payload = { ref: 'refs/heads/main', after: 'b71a0d8bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', head_commit: { id: 'b71a0d8bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', message: 'Add the summer crate', author: { username: 'theo-l' } } }

  test('a signed push to the branch deploys', async () => {
    const w = await world()
    const r = await connect(w)
    fakeFiles()
    const p = push(payload, r.secret)
    const res = await hook(r.repo.id, p.raw, p.headers)
    expect(res.status).toBe(202)
    await settle()
    const [d] = await sql`select trigger, commit_sha, author, message, status from git_deploys`
    expect(d).toEqual({ trigger: 'push', commit_sha: payload.after, author: 'theo-l', message: 'Add the summer crate', status: 'success' })
    const [act] = await sql`select actor_kind, event from activity where event = 'github.push'`
    expect(act.actor_kind).toBe('webhook')
  })

  test('bad or missing signatures are refused', async () => {
    const w = await world()
    const r = await connect(w)
    const p = push(payload, 'whsec_wrong')
    expect((await hook(r.repo.id, p.raw, p.headers)).status).toBe(401)
    expect((await hook(r.repo.id, p.raw, { 'x-github-event': 'push' })).status).toBe(401)
    const good = push(payload, r.secret)
    expect((await hook(r.repo.id, good.raw + ' ', good.headers)).status).toBe(401)
    expect((await hook('999999', good.raw, good.headers)).status).toBe(404)
    expect((await sql`select 1 from git_deploys`).length).toBe(0)
  })

  test('ping answers 200, other branches and events are ignored, auto deploy must be on', async () => {
    const w = await world()
    const r = await connect(w)
    const ping = push({ zen: 'Keep it logically awesome.' }, r.secret, 'ping')
    const pr = await hook(r.repo.id, ping.raw, ping.headers)
    expect(pr.status).toBe(200)
    expect(pr.data.ok).toBe(true)
    const other = push({ ...payload, ref: 'refs/heads/dev' }, r.secret)
    expect((await hook(r.repo.id, other.raw, other.headers)).data.ignored).toContain('main')
    const issue = push({ action: 'opened' }, r.secret, 'issues')
    expect((await hook(r.repo.id, issue.raw, issue.headers)).data.ignored).toBeDefined()
    await api('PUT', `/servers/smp00001/github/${r.repo.id}`, { cookie: w.cookie, body: { autoDeploy: false } })
    const p = push(payload, r.secret)
    expect((await hook(r.repo.id, p.raw, p.headers)).data.ignored).toContain('Auto deploy')
    expect((await sql`select 1 from git_deploys`).length).toBe(0)
  })

  test('rotating the secret invalidates the old one', async () => {
    const w = await world()
    const r = await connect(w)
    const s = await api('POST', `/servers/smp00001/github/${r.repo.id}/secret`, { cookie: w.cookie })
    const old = push({ zen: 'x' }, r.secret, 'ping')
    expect((await hook(r.repo.id, old.raw, old.headers)).status).toBe(401)
    const fresh = push({ zen: 'x' }, s.data.secret, 'ping')
    expect((await hook(r.repo.id, fresh.raw, fresh.headers)).status).toBe(200)
  })
})

test('what runs after a deploy needs the right to do it by hand', async () => {
  const w = await world()
  const m = await member(w.server.id, ['settings.github'])
  const { after: _, command: __, ...plain } = repo as Record<string, unknown>
  const add = (more: object) => api('POST', '/servers/smp00001/github', { cookie: m.cookie, body: { ...plain, ...more } })
  expect((await add({ after: 'restart' })).status).toBe(403)
  expect((await add({ after: 'command', command: 'op me' })).status).toBe(403)
  const made = await add({})
  expect([made.status, made.data.repo.after]).toEqual([201, 'none'])
  const at = `/servers/smp00001/github/${made.data.repo.id}`
  expect((await api('PUT', at, { cookie: w.cookie, body: { after: 'command', command: 'reload' } })).status).toBe(200)
  expect((await api('PUT', at, { cookie: m.cookie, body: { branch: 'next' } })).status).toBe(200)
  expect((await api('PUT', at, { cookie: m.cookie, body: { command: 'op me' } })).status).toBe(403)
})

test('github routes need settings.github', async () => {
  const w = await world()
  const m = await member(w.server.id, ['settings.import'])
  expect((await api('GET', '/servers/smp00001/github', { cookie: m.cookie })).status).toBe(403)
  expect((await api('POST', '/servers/smp00001/github', { cookie: m.cookie, body: repo })).status).toBe(403)
  expect((await api('GET', '/servers/smp00001/github/deploys', { cookie: m.cookie })).status).toBe(403)
  const s = await user()
  expect((await api('GET', '/servers/smp00001/github', { cookie: await signIn(s.id) })).status).toBe(404)
})
