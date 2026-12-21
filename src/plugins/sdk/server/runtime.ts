import { Router, type Context, type FetchInit, type Handler, type Job, type PluginDefinition, type RouteContext } from './index'
import { decode, encode, jobProblem, lines, PROTOCOL, readActionFields, type ActionField, type ChildMessage, type ChildMethod, type HostCall, type HostMessage, type LogLevel, type PanelMethod, type PluginUser, type RouteRequest, type RouteResponse } from './protocol'

const id = process.env.IMPERIUM_PLUGIN_ID ?? ''
const version = process.env.IMPERIUM_PLUGIN_VERSION ?? ''
const trusted = process.env.IMPERIUM_PLUGIN_TRUSTED === '1'
const entry = process.argv[2] ?? ''

const stdoutWrite = process.stdout.write.bind(process.stdout)
const send = (m: ChildMessage) => stdoutWrite(encode(m))

const fmt = (a: unknown[]) =>
  a
    .map((x) => {
      if (typeof x === 'string') return x
      if (x instanceof Error) return x.stack ?? x.message
      try {
        return JSON.stringify(x)
      } catch {
        return String(x)
      }
    })
    .join(' ')
    .slice(0, 8000)

const logAt = (level: LogLevel) => (...a: unknown[]) => send({ t: 'log', level, message: fmt(a) })
const log = { debug: logAt('debug'), info: logAt('info'), warn: logAt('warn'), error: logAt('error') }
console.log = log.info
console.info = log.info
console.debug = log.debug
console.warn = log.warn
console.error = log.error
process.stdout.write = ((chunk: unknown) => {
  log.info(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk as Uint8Array))
  return true
}) as typeof process.stdout.write

const b64 = (s: string | Uint8Array) => Buffer.from(s).toString('base64')
const unb64 = (s: string | null | undefined) => (s ? new Uint8Array(Buffer.from(s, 'base64')) : new Uint8Array())

let seq = 0
const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()

class PluginError extends Error {
  constructor(public code: string, message: string, public status?: number) {
    super(message)
  }
}

function call<T>(method: ChildMethod, params: Record<string, unknown>, ctx?: string): Promise<T> {
  const n = ++seq
  return new Promise<T>((resolve, reject) => {
    pending.set(n, { resolve, reject })
    send({ t: 'call', id: n, method, params, ...(ctx ? { ctx } : {}) })
  })
}

function hostFetch(ctx: string) {
  return async (url: string, init: FetchInit = {}) => {
    const r = await call<{ status: number; headers: Record<string, string>; body: string; url?: string }>('fetch', { url: String(url), method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body === undefined ? null : b64(init.body), ...(init.redirect === 'manual' ? { redirect: 'manual' } : {}) }, ctx)
    const res = new Response(r.status === 204 || r.status === 304 ? null : unb64(r.body), { status: r.status, headers: r.headers })
    Object.defineProperty(res, 'url', { value: r.url ?? String(url) })
    return res
  }
}

function makeContext(ctx: string, user: PluginUser | null): Context {
  const panel = <T>(method: PanelMethod, params: Record<string, unknown> = {}) => call<T>('panel', { method, params }, ctx)
  return {
    plugin: { id, version },
    user,
    db: { query: async (text, params = []) => (await call<{ rows: any[] }>('db.query', { text, params }, ctx)).rows },
    kv: {
      get: (key) => call('kv.get', { key }, ctx),
      set: async (key, value) => void (await call('kv.set', { key, value }, ctx)),
      delete: async (key) => void (await call('kv.delete', { key }, ctx)),
      list: (prefix = '') => call('kv.list', { prefix }, ctx),
    },
    settings: {
      all: () => call('settings.get', {}, ctx),
      get: async (key) => ((await call<Record<string, unknown>>('settings.get', {}, ctx)) as Record<string, any>)[key],
    },
    server: {
      game: (server) => call('server.game', { server }, ctx),
      settings: {
        all: (server) => call('server.settings.get', { server }, ctx),
        get: async (server, key) => ((await call<Record<string, unknown>>('server.settings.get', { server }, ctx)) as Record<string, any>)[key],
      },
      kv: {
        get: (server, key) => call('server.kv.get', { server, key }, ctx),
        set: async (server, key, value) => void (await call('server.kv.set', { server, key, value }, ctx)),
        delete: async (server, key) => void (await call('server.kv.delete', { server, key }, ctx)),
        list: (server, prefix = '') => call('server.kv.list', { server, prefix }, ctx),
      },
    },
    schedules: {
      set: (server, key, input) => call('schedules.set', { server, key, ...input }, ctx),
      get: (server, key) => call('schedules.get', { server, key }, ctx),
      list: (server) => call('schedules.list', server === undefined ? {} : { server }, ctx),
      delete: async (server, key) => void (await call('schedules.delete', { server, key }, ctx)),
    },
    panel: {
      call: panel,
      capabilities: () => call('capabilities', {}, ctx),
      servers: {
        list: () => panel('servers.list'),
        get: (server) => panel('servers.get', { server }),
        power: (server, signal) => panel('servers.power', { server, signal }),
        waitFor: (server, state, timeout = 60_000) => panel('servers.waitFor', { server, state, timeout }),
        startup: {
          get: (server) => panel('servers.startup.get', { server }),
          images: (server) => panel('servers.startup.images', { server }),
          setImage: (server, image) => panel('servers.startup.setImage', { server, image }),
        },
        variables: { get: (server) => panel('servers.variables.get', { server }), set: (server, values) => panel('servers.variables.set', { server, values }) },
        reinstall: (server) => panel('servers.reinstall', { server }),
        setSoftware: (server, installed) => panel('servers.setSoftware', { server, software: installed?.software, version: installed?.version }),
        backups: {
          create: (server, opts = {}) => panel('servers.backups.create', { server, ...opts }),
          list: (server) => panel('servers.backups.list', { server }),
          get: (server, backup) => panel('servers.backups.get', { server, backup }),
          wait: (server, backup, timeout = 600_000) => panel('servers.backups.wait', { server, backup, timeout }),
        },
        content: { export: (server) => panel('servers.content.export', { server }) },
      },
      console: { send: (server, command) => panel('console.send', { server, command }), logs: (server, lines = 100) => panel('console.logs', { server, lines }) },
      game: { query: (server, opts = {}) => panel('game.query', { server, ...opts }), rcon: (server, opts) => panel('game.rcon', { server, command: opts?.command }) },
      files: {
        list: (server, path = '/') => panel('files.list', { server, path }),
        read: (server, path) => panel('files.read', { server, path }),
        readBytes: async (server, path, opts = {}) => {
          const r = await panel<{ data: string; offset: number; length: number; size: number; end: boolean }>('files.readBytes', { server, path, ...opts })
          return { ...r, data: unb64(r.data) }
        },
        write: (server, path, content) => panel('files.write', { server, path, content }),
        writeBytes: (server, path, data) => panel('files.writeBytes', { server, path, data: typeof data === 'string' ? data : b64(data) }),
        stat: (server, path) => panel('files.stat', { server, path }),
        search: (server, query, opts = {}) => panel('files.search', { server, query, ...opts }),
        mkdir: (server, path) => panel('files.mkdir', { server, path }),
        rename: (server, from, to) => panel('files.rename', { server, from, to }),
        copy: (server, path) => panel('files.copy', { server, path }),
        delete: (server, paths, opts = {}) => panel('files.delete', { server, paths: Array.isArray(paths) ? paths : [paths], ...opts }),
        compress: (server, paths, opts = {}) => panel('files.compress', { server, paths: Array.isArray(paths) ? paths : [paths], ...opts }),
        decompress: (server, path, opts = {}) => panel('files.decompress', { server, path, ...opts }),
        pull: (server, opts) => panel('files.pull', { server, ...opts }),
        tasks: {
          start: (server, work) => panel('files.task.start', { server, ...work }),
          get: (server, task) => panel('files.task.get', { server, task }),
          wait: (server, task, timeout = 600_000) => panel('files.task.wait', { server, task, timeout }),
        },
      },
      players: {
        list: (server) => panel('players.list', { server }),
        get: (server, player) => panel('players.get', { server, player }),
        action: (server, player, action) => panel('players.action', { server, player, ...action }),
      },
      databases: { list: (server) => panel('databases.list', { server }) },
      users: { list: (query = {}) => panel('users.list', query) },
      nodes: { list: () => panel('nodes.list') },
    },
    fetch: hostFetch(ctx),
    log,
  }
}

function lockDown() {
  const blocked = (what: string) => () => {
    throw new Error(`${what} is turned off for sandboxed plugins. Use ctx.fetch for the domains in your manifest.`)
  }
  const replace = (target: object, key: string, value: unknown) => {
    try {
      Object.defineProperty(target, key, { value, configurable: false, writable: false })
    } catch {}
  }
  replace(globalThis, 'fetch', async () => blocked('Direct network access')())
  for (const k of ['WebSocket', 'EventSource', 'XMLHttpRequest']) replace(globalThis, k, blocked(k))
  for (const k of ['connect', 'listen', 'serve', 'udpSocket', 'spawn', 'spawnSync', '$', 'file', 'write', 'dlopen', 'openInEditor']) replace(Bun, k, blocked(`Bun.${k}`))
}

function toRequest(req: RouteRequest, params: Record<string, string>) {
  const body = unb64(req.body)
  const lower = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), v]))
  const qs = new URLSearchParams(req.query).toString()
  return {
    method: req.method,
    path: req.path,
    url: `${req.path}${qs ? `?${qs}` : ''}`,
    headers: lower,
    header: (name: string) => lower[name.toLowerCase()],
    query: (name: string) => req.query[name],
    param: (name: string) => params[name],
    text: async () => new TextDecoder().decode(body),
    json: async <T>() => JSON.parse(new TextDecoder().decode(body) || 'null') as T,
    bytes: async () => body,
  }
}

const respond = (value: string | Uint8Array | null, status = 200, headers: Record<string, string> = {}, type?: string) =>
  new Response(value as BodyInit | null, { status, headers: { ...(type ? { 'content-type': type } : {}), ...headers } })

async function runRoute(router: Router, ctx: string, req: RouteRequest): Promise<RouteResponse> {
  const hit = router.match(req.method, req.path)
  if (!hit) return { status: 404, headers: { 'content-type': 'application/json' }, body: b64(JSON.stringify({ error: { code: 'not_found', message: 'This plugin has no such route.' } })) }
  const request = toRequest(req, hit.params)
  const c: RouteContext = {
    ...makeContext(ctx, req.user),
    req: request,
    param: request.param,
    query: request.query,
    json: (v, status = 200, headers = {}) => respond(JSON.stringify(v), status, headers, 'application/json'),
    text: (v, status = 200, headers = {}) => respond(v, status, headers, 'text/plain; charset=utf-8'),
    body: (v, status = 200, headers = {}) => respond(v, status, headers),
  }
  const res = await (hit.handler as Handler)(c)
  if (!(res instanceof Response)) throw new PluginError('bad_response', 'Route handlers must return c.json(), c.text() or a Response.')
  const headers: Record<string, string> = {}
  res.headers.forEach((v, k) => {
    headers[k] = v
  })
  return { status: res.status, headers, body: b64(new Uint8Array(await res.arrayBuffer())) }
}

async function main() {
  if (!trusted) lockDown()
  let def: PluginDefinition
  try {
    const mod = await import(entry)
    def = (mod.default ?? mod.plugin) as PluginDefinition
    if (!def || typeof def !== 'object') throw new Error('The server module must export default definePlugin({ ... }).')
  } catch (e) {
    send({ t: 'fatal', message: e instanceof Error ? e.message : String(e) })
    process.exit(1)
  }
  const router = new Router()
  if (def.routes) def.routes(router)
  const jobs = new Map<string, Job>()
  for (const j of def.jobs ?? []) {
    const problem = !j || typeof j.id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,39}$/.test(j.id) || typeof j.run !== 'function' ? 'needs an id and a run function' : jobProblem(j)
    if (problem) {
      send({ t: 'fatal', message: `Job ${String(j?.id)} ${problem}.` })
      process.exit(1)
    }
    jobs.set(j.id, j)
  }
  const events = def.events ?? {}
  const migrations = def.migrations ?? []
  if (!Array.isArray(migrations) || migrations.some((m) => typeof m !== 'string')) {
    send({ t: 'fatal', message: 'migrations must be a list of SQL strings.' })
    process.exit(1)
  }

  const actions: string[] = []
  const inputs: Record<string, ActionField[]> = {}
  for (const a of def.players && Array.isArray(def.players.actions) ? def.players.actions : []) {
    const name = typeof a === 'string' ? a : a?.id
    if (typeof name !== 'string' || !/^[a-z_]{1,32}$/.test(name)) continue
    if (typeof a !== 'string') {
      const fields = readActionFields(a.inputs ?? [])
      if (typeof fields === 'string') {
        send({ t: 'fatal', message: `The player action ${name} is not right: ${fields}.` })
        process.exit(1)
      }
      if (fields.length) inputs[name] = fields
    }
    actions.push(name)
  }
  const handle = async (m: HostCall) => {
    try {
      let value: unknown = null
      if (m.kind === 'route') value = await runRoute(router, m.ctx, m.req)
      else if (m.kind === 'job') {
        const j = jobs.get(m.job)
        if (!j) throw new PluginError('not_found', `No job called ${m.job}.`)
        await j.run(makeContext(m.ctx, null))
      } else if (m.kind === 'event') {
        const h = events[m.event]
        if (h) await h(m.payload, makeContext(m.ctx, null))
      } else if (m.kind === 'schedule') {
        if (!def.schedule) throw new PluginError('not_found', 'This plugin has no schedule handler.')
        await def.schedule(m.run, makeContext(m.ctx, null))
      } else if (m.kind === 'players') {
        const pr = def.players
        if (!pr) throw new PluginError('not_found', 'This plugin does not provide players.')
        const c = makeContext(m.ctx, m.user)
        if (m.op === 'list') {
          const list = await pr.list(m.server, c)
          if (!Array.isArray(list)) throw new PluginError('bad_response', 'players.list must return a list.')
          value = list
        } else {
          if (!pr.action || !actions.includes(m.input.action)) throw new PluginError('unsupported', `This plugin cannot ${m.input.action} players.`)
          value = (await pr.action(m.server, m.input, c)) ?? {}
        }
      }
      send({ t: 'reply', id: m.id, ok: true, value })
    } catch (e) {
      const err = e instanceof PluginError ? { code: e.code, message: e.message, status: e.status } : { code: 'plugin_error', message: e instanceof Error ? e.message : String(e) }
      if (!(e instanceof PluginError)) log.error(e)
      send({ t: 'reply', id: m.id, ok: false, error: err })
    }
  }

  const feed = lines(
    (line) => {
      const m = decode<HostMessage>(line)
      if (!m) return
      if (m.t === 'reply') {
        const p = pending.get(m.id)
        if (!p) return
        pending.delete(m.id)
        if (m.ok) p.resolve(m.value)
        else p.reject(new PluginError(m.error.code, m.error.message, m.error.status))
      } else if (m.t === 'call') void handle(m)
      else if (m.t === 'stop') process.exit(0)
    },
    () => process.exit(2),
  )

  send({ t: 'hello', protocol: PROTOCOL, migrations, jobs: [...jobs.values()].map((j) => (j.cron !== undefined ? { id: j.id, cron: j.cron.trim(), ...(j.timezone ? { timezone: j.timezone } : {}) } : { id: j.id, every: String(j.every) })), events: Object.keys(events), routes: router.entries.length > 0, players: def.players && typeof def.players.list === 'function' ? { actions: typeof def.players.action === 'function' ? actions : [], ...(Object.keys(inputs).length ? { inputs } : {}) } : null, schedules: typeof def.schedule === 'function' })
  if (def.start) {
    try {
      await def.start(makeContext('start', null))
    } catch (e) {
      log.error(e)
    }
  }
  for await (const chunk of Bun.stdin.stream()) feed(chunk)
  process.exit(0)
}

await main()
