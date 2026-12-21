import { fetchAt } from '../net'
import { DumpError, type Row, type Tables } from './dump'

export type ApiSource = { url: string; key: string }

type Item = { object?: string; attributes: Record<string, any> }

const PAGE = 100
const MAX_PAGES = 5000
const MAX_BODY = 64 * 1024 * 1024

const cell = (v: unknown): string | null => (v === null || v === undefined ? null : typeof v === 'boolean' ? (v ? '1' : '0') : typeof v === 'object' ? JSON.stringify(v) : String(v))

const row = (o: Record<string, unknown>): Row => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, cell(v)]))

const inner = (a: Record<string, any>, name: string): Item[] => {
  const r = a.relationships?.[name]
  return Array.isArray(r?.data) ? r.data.filter((x: any) => x && typeof x.attributes === 'object') : r?.attributes ? [r] : []
}

export class PanelApi {
  constructor(
    private src: ApiSource,
    private ips: string[],
  ) {}

  async get(path: string, missing = false): Promise<any> {
    for (let tries = 0; ; tries++) {
      let res: Response
      try {
        res = await fetchAt(`${this.src.url}/api/application${path}`, { headers: { authorization: `Bearer ${this.src.key}`, accept: 'application/json', 'user-agent': 'Imperium-Import' }, signal: AbortSignal.timeout(60_000) }, this.ips)
      } catch {
        if (tries < 3) {
          await Bun.sleep(1000 * 2 ** tries)
          continue
        }
        throw new DumpError('The old panel stopped answering. Check that it is online and try again.')
      }
      if (res.status === 429 && tries < 20) {
        await Bun.sleep(Math.min(60, Math.max(1, Number(res.headers.get('retry-after')) || 10)) * 1000)
        continue
      }
      if (res.status >= 500 && tries < 3) {
        await Bun.sleep(1000 * 2 ** tries)
        continue
      }
      if (missing && (res.status === 404 || res.status === 403)) return null
      if (res.status === 401) throw new DumpError('The old panel did not accept that key. Use an application API key, from its admin area.')
      if (res.status === 403) throw new DumpError(`The key may not read ${path.split(/[/?]/)[1]}. Give it read access to everything and try again.`)
      if (res.status >= 300 && res.status < 400) throw new DumpError('The old panel sent us somewhere else. Enter its exact address, with https.')
      if (!res.ok) throw new DumpError(`The old panel answered with error ${res.status}.`)
      const text = await res.text()
      if (text.length > MAX_BODY) throw new DumpError('The old panel sent an answer that is too big.')
      try {
        return JSON.parse(text)
      } catch {
        throw new DumpError('That address does not answer like a Pterodactyl panel.')
      }
    }
  }

  async all(path: string): Promise<Item[]> {
    const out: Item[] = []
    for (let page = 1; page <= MAX_PAGES; page++) {
      const r = await this.get(`${path}${path.includes('?') ? '&' : '?'}per_page=${PAGE}&page=${page}`)
      if (!Array.isArray(r?.data)) throw new DumpError('That address does not answer like a Pterodactyl panel.')
      out.push(...r.data.filter((x: any) => x && typeof x.attributes === 'object'))
      if (page >= Number(r.meta?.pagination?.total_pages ?? 1)) return out
    }
    throw new DumpError('The old panel lists more than one import can hold.')
  }
}

export function apiEgg(a: Record<string, any>, nest: unknown): { egg: Row; variables: Row[] } {
  const config = a.config && typeof a.config === 'object' ? a.config : {}
  const script = a.script && typeof a.script === 'object' ? a.script : {}
  const egg = row({
    id: a.id,
    uuid: a.uuid,
    nest_id: a.nest ?? nest,
    author: a.author,
    name: a.name,
    description: a.description,
    features: a.features ?? null,
    docker_images: a.docker_images && Object.keys(a.docker_images).length ? a.docker_images : a.docker_image ? { [a.docker_image]: a.docker_image } : null,
    file_denylist: config.file_denylist ?? null,
    config_files: config.files ?? null,
    config_startup: config.startup ?? null,
    config_logs: config.logs ?? null,
    config_stop: config.stop,
    config_from: config.extends,
    startup: a.startup,
    script_install: script.install,
    script_entry: script.entry,
    script_container: script.container,
    copy_script_from: script.extends,
  })
  return { egg, variables: inner(a, 'variables').map((v) => row({ ...v.attributes, egg_id: v.attributes.egg_id ?? a.id })) }
}

export function apiServer(a: Record<string, any>) {
  const l = a.limits ?? {}
  const f = a.feature_limits ?? {}
  const server = row({
    id: a.id,
    uuid: a.uuid,
    uuidShort: a.identifier,
    external_id: a.external_id,
    name: a.name,
    description: a.description,
    status: a.status ?? (a.suspended ? 'suspended' : null),
    memory: l.memory,
    swap: l.swap,
    disk: l.disk,
    io: l.io,
    cpu: l.cpu,
    threads: l.threads,
    oom_disabled: l.oom_disabled === undefined ? !l.oom_killer : l.oom_disabled,
    database_limit: f.databases,
    allocation_limit: f.allocations,
    backup_limit: f.backups,
    owner_id: a.user,
    node_id: a.node,
    allocation_id: a.allocation,
    nest_id: a.nest,
    egg_id: a.egg,
    startup: a.container?.startup_command,
    image: a.container?.image,
    created_at: a.created_at,
  })
  return {
    server,
    allocations: inner(a, 'allocations').map((x) => cell(x.attributes.id)!),
    variables: inner(a, 'variables').map((x) => ({ env: String(x.attributes.env_variable ?? ''), value: cell(x.attributes.server_value) })),
    subusers: inner(a, 'subusers').map((x) => row({ id: x.attributes.id, user_id: x.attributes.user_id, server_id: x.attributes.server_id ?? a.id, permissions: x.attributes.permissions })),
  }
}

export async function readApi(src: ApiSource, ips: string[], onTable: (name: string, done: number, total: number) => Promise<void> | void): Promise<Tables> {
  const api = new PanelApi(src, ips)
  const t: Record<string, Row[]> = { locations: [], nodes: [], allocations: [], nests: [], eggs: [], egg_variables: [], users: [], servers: [], server_variables: [], subusers: [] }
  const steps = 5
  await onTable('locations', 0, steps)
  t.locations = ((await api.get('/locations?per_page=1', true)) ? await api.all('/locations') : []).map((x) => row(x.attributes))
  await onTable('nodes', 1, steps)
  for (const { attributes: a } of await api.all('/nodes')) {
    const conf = await api.get(`/nodes/${a.id}/configuration`, true)
    t.nodes!.push(row({ ...a, daemonListen: a.daemon_listen, daemonSFTP: a.daemon_sftp, daemonBase: a.daemon_base, plain_token: typeof conf?.token === 'string' ? conf.token : null, relationships: null, mounts: null, allocated_resources: null }))
    for (const x of await api.all(`/nodes/${a.id}/allocations`)) t.allocations!.push(row({ id: x.attributes.id, node_id: a.id, ip: x.attributes.ip, ip_alias: x.attributes.alias, port: x.attributes.port, notes: x.attributes.notes, server_id: null }))
  }
  await onTable('eggs', 2, steps)
  const nests = await api.get('/nests?per_page=1', true)
  const eggs: { egg: Row; variables: Row[] }[] = []
  if (nests) {
    for (const { attributes: n } of await api.all('/nests')) {
      t.nests!.push(row(n))
      const list = await api.get(`/nests/${n.id}/eggs?include=config,script,variables`)
      for (const e of list?.data ?? []) if (e?.attributes) eggs.push(apiEgg(e.attributes, n.id))
    }
  } else {
    delete (t as Partial<typeof t>).nests
    const list = await api.get('/eggs?include=config,script,variables')
    for (const e of list?.data ?? []) if (e?.attributes) eggs.push(apiEgg(e.attributes, null))
  }
  for (const e of eggs) {
    t.eggs!.push(e.egg)
    t.egg_variables!.push(...e.variables)
  }
  await onTable('users', 3, steps)
  t.users = (await api.all('/users')).map(({ attributes: a }) => row({ id: a.id, uuid: a.uuid, external_id: a.external_id, username: a.username, email: a.email, name_first: a.first_name, name_last: a.last_name, language: a.language, root_admin: a.root_admin, use_totp: a['2fa_enabled'] ?? a['2fa'] ?? false, suspended_at: a.suspended_at, created_at: a.created_at }))
  await onTable('servers', 4, steps)
  const owner = new Map<string, string>()
  const vars = new Map(t.egg_variables!.map((v) => [`${v.egg_id}\0${v.env_variable}`, v.id!]))
  for (const { attributes: a } of await api.all('/servers?include=allocations,variables,subusers')) {
    const s = apiServer(a)
    t.servers!.push(s.server)
    for (const id of s.allocations) owner.set(id, s.server.id!)
    for (const v of s.variables) {
      const id = vars.get(`${s.server.egg_id}\0${v.env}`)
      if (id && v.value !== null) t.server_variables!.push({ id: null, server_id: s.server.id!, variable_id: id, variable_value: v.value })
    }
    t.subusers!.push(...s.subusers)
  }
  for (const a of t.allocations!) a.server_id = owner.get(a.id!) ?? null
  return t as Tables
}
