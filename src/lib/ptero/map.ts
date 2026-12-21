import type { Permission } from '../../../contract/permissions'
import { allPermissions } from '../../../contract/permissions'
import { CronError, nextRun, normalise } from '../cron'
import { fromEgg, type TemplateInput, type TemplateVariable } from '../eggs'
import type { Row, Tables } from './dump'
import { byId, group, json, num, yes } from './tables'

const PERMISSIONS: Record<string, Permission[]> = {
  'websocket.connect': ['console.read'],
  'control.console': ['console.send', 'console.prompts'],
  'control.start': ['power.start'],
  'control.stop': ['power.stop', 'power.kill'],
  'control.restart': ['power.restart'],
  'user.read': ['people.read'],
  'user.create': ['people.invite'],
  'user.update': ['people.edit'],
  'user.delete': ['people.remove'],
  'file.read': ['files.read'],
  'file.read-content': ['files.read-content'],
  'file.create': ['files.write'],
  'file.update': ['files.write'],
  'file.delete': ['files.delete'],
  'file.archive': ['files.archive'],
  'file.sftp': ['files.sftp'],
  'backup.read': ['backups.read'],
  'backup.create': ['backups.create'],
  'backup.delete': ['backups.delete'],
  'backup.download': ['backups.download'],
  'backup.restore': ['backups.restore'],
  'allocation.read': ['network.read'],
  'allocation.create': ['network.ports'],
  'allocation.update': ['network.ports'],
  'allocation.delete': ['network.ports'],
  'startup.read': ['startup.read'],
  'startup.update': ['startup.write'],
  'startup.docker-image': ['startup.image'],
  'database.read': ['databases.read'],
  'database.create': ['databases.write'],
  'database.update': ['databases.write'],
  'database.delete': ['databases.write'],
  'database.view_password': ['databases.view-password'],
  'database.view-password': ['databases.view-password'],
  'schedule.read': ['schedules.read'],
  'schedule.create': ['schedules.write'],
  'schedule.update': ['schedules.write', 'schedules.run'],
  'schedule.delete': ['schedules.write'],
  'settings.rename': ['settings.rename'],
  'settings.reinstall': ['settings.reinstall'],
  'activity.read': ['activity.read'],
}

const WHOLE: [Permission, string[]][] = [
  ['files.write', ['file.create', 'file.update']],
  ['network.ports', ['allocation.create', 'allocation.update', 'allocation.delete']],
  ['databases.write', ['database.create', 'database.update', 'database.delete']],
  ['schedules.write', ['schedule.create', 'schedule.update', 'schedule.delete']],
]

export function permissions(raw: unknown): { granted: Permission[]; dropped: string[] } {
  const given = Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : []
  if (given.includes('*')) return { granted: [...allPermissions], dropped: [] }
  const out = new Set<Permission>()
  const dropped = new Set<string>()
  for (const p of given) {
    if (!Object.hasOwn(PERMISSIONS, p)) dropped.add(p)
    else for (const x of PERMISSIONS[p]!) out.add(x)
  }
  for (const [ours, all] of WHOLE) {
    if (!out.has(ours) || all.every((p) => given.includes(p))) continue
    out.delete(ours)
    for (const p of all) if (given.includes(p)) dropped.add(p)
  }
  return { granted: allPermissions.filter((p) => out.has(p)), dropped: [...dropped] }
}

export function username(raw: string, taken: (name: string) => boolean): string {
  let base = raw.trim().replace(/[^a-zA-Z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32)
  if (base.length < 2) base = `user-${base || 'x'}`
  if (!taken(base)) return base
  for (let i = 2; ; i++) {
    const end = `-${i}`
    const next = base.slice(0, 32 - end.length) + end
    if (!taken(next)) return next
  }
}

export const fullName = (u: Row) => [u.name_first, u.name_last].filter(Boolean).join(' ').trim().slice(0, 64)

export type Egg = { id: string; uuid: string; nest: string; template: TemplateInput; envs: Map<string, string>; skipped: string[] }

function inherited(egg: Row, eggs: Map<string, Row>, link: string, column: string): string | null {
  const seen = new Set<string>()
  let at: Row | undefined = egg
  while (at && !seen.has(at.id!)) {
    seen.add(at.id!)
    if (at[column]) return at[column]!
    at = at[link] ? eggs.get(at[link]!) : undefined
  }
  return null
}

function script(egg: Row, eggs: Map<string, Row>) {
  const seen = new Set<string>()
  let at: Row | undefined = egg
  while (at && !seen.has(at.id!)) {
    seen.add(at.id!)
    if (at.script_install) return { script: at.script_install, container: at.script_container, entrypoint: at.script_entry }
    at = at.copy_script_from ? eggs.get(at.copy_script_from) : undefined
  }
  return {}
}

const plainImage = (x: string) => x.trim().replace(/^~/, '')

function images(egg: Row): Record<string, string> {
  const v = json(egg.docker_images)
  const out: Record<string, string> = {}
  if (Array.isArray(v)) for (const x of v) if (typeof x === 'string') out[plainImage(x)] = plainImage(x)
  if (v && !Array.isArray(v) && typeof v === 'object') for (const [k, x] of Object.entries(v)) if (typeof x === 'string') out[k] = plainImage(x)
  if (!Object.keys(out).length && egg.docker_image) out[egg.docker_image] = plainImage(egg.docker_image)
  return out
}

function startup(egg: Row) {
  if (egg.startup) return egg.startup
  const list = json(egg.startup_commands)
  if (!list || typeof list !== 'object') return ''
  return (Object.values(list).find((x) => typeof x === 'string' && x) as string | undefined) ?? ''
}

export const ENV = /^[A-Za-z_][A-Za-z0-9_]{0,190}$/

const NESTS: [RegExp, string][] = [
  [/minecraft/i, 'minecraft'],
  [/^rust$/i, 'rust'],
]

export function eggOf(egg: Row, eggs: Map<string, Row>, nests: Map<string, Row>, vars: Row[]): Egg {
  const nest = nests.get(egg.nest_id ?? '')?.name ?? ''
  const skipped: string[] = []
  const variables: TemplateVariable[] = []
  const envs = new Map<string, string>()
  const seen = new Set<string>()
  for (const v of [...vars].sort((a, b) => num(a.sort) - num(b.sort) || num(a.id) - num(b.id))) {
    const env = (v.env_variable ?? '').trim()
    if (!ENV.test(env) || seen.has(env)) {
      skipped.push(env || v.name || '?')
      continue
    }
    seen.add(env)
    const rules = v.rules?.startsWith('[') ? json(v.rules) : v.rules
    envs.set(v.id!, env)
    variables.push({
      env,
      name: (v.name ?? '').trim().slice(0, 191) || env,
      description: v.description ?? '',
      defaultValue: v.default_value ?? '',
      rules: Array.isArray(rules) ? rules.filter((x) => typeof x === 'string').join('|') : ((rules as string | null) ?? ''),
      userViewable: yes(v.user_viewable),
      userEditable: yes(v.user_editable),
    })
  }
  const raw = {
    meta: { version: 'PTDL_v2' },
    uuid: egg.uuid,
    name: egg.name,
    author: egg.author,
    description: egg.description,
    features: json(egg.features),
    docker_images: images(egg),
    file_denylist: json(egg.file_denylist),
    startup: startup(egg),
    config: {
      files: inherited(egg, eggs, 'config_from', 'config_files'),
      startup: inherited(egg, eggs, 'config_from', 'config_startup'),
      logs: inherited(egg, eggs, 'config_from', 'config_logs'),
      stop: inherited(egg, eggs, 'config_from', 'config_stop'),
    },
    scripts: { installation: script(egg, eggs) },
  }
  const template = { ...fromEgg(raw), variables }
  if (template.game === 'generic') template.game = NESTS.find(([re]) => re.test(nest))?.[1] ?? template.game
  return { id: egg.id!, uuid: egg.uuid ?? '', nest, template, envs, skipped }
}

type Shape = Pick<TemplateInput, 'startup' | 'installScript' | 'variables'>
const envList = (v: TemplateVariable[]) => v.map((x) => x.env).sort().join('\n')

export const sameTemplate = (a: Shape, b: Shape) => a.startup === b.startup && (a.installScript ?? '') === (b.installScript ?? '') && envList(a.variables) === envList(b.variables)

export type Step = { action: 'command' | 'power' | 'backup'; payload: string; delaySecs: number; continueOnFailure: boolean }
export type SchedulePlan = { name: string; cron: string; enabled: boolean; onlyWhenOnline: boolean; steps: Step[] }

const MAX_STEPS = 20
const MAX_DELAY = 900

export function schedule(s: Row, tasks: Row[], timezone: string): { plan: SchedulePlan } | { why: string } {
  const text = [s.cron_minute, s.cron_hour, s.cron_day_of_month, s.cron_month, s.cron_day_of_week].map((x) => (x ?? '*').trim() || '*').join(' ')
  let cron: string
  try {
    cron = normalise(text)
    nextRun(cron, timezone, new Date())
  } catch (e) {
    if (e instanceof CronError || e instanceof RangeError) return { why: `its times (${text}) are not valid` }
    throw e
  }
  const steps: Step[] = []
  for (const t of [...tasks].sort((a, b) => num(a.sequence_id) - num(b.sequence_id))) {
    const payload = (t.payload ?? '').trim()
    const base = { delaySecs: Math.min(MAX_DELAY, Math.max(0, num(t.time_offset))), continueOnFailure: yes(t.continue_on_failure) }
    if (t.action === 'command') {
      if (!payload || /[\r\n\0]/.test(payload) || payload.length > 2000) return { why: 'one of its commands is empty or longer than one line' }
      steps.push({ action: 'command', payload, ...base })
    } else if (t.action === 'power') {
      if (!['start', 'stop', 'restart', 'kill'].includes(payload)) return { why: `it uses the power action ${payload || 'nothing'}` }
      steps.push({ action: 'power', payload, ...base })
    } else if (t.action === 'backup') steps.push({ action: 'backup', payload: payload.slice(0, 4000), ...base })
    else return { why: `it uses the task type ${t.action}, which Imperium does not have` }
  }
  if (!steps.length) return { why: 'it has no tasks' }
  if (steps.length > MAX_STEPS) return { why: `it has more than ${MAX_STEPS} tasks` }
  return { plan: { name: (s.name ?? '').trim().slice(0, 100) || 'Schedule', cron, enabled: yes(s.is_active), onlyWhenOnline: yes(s.only_when_online), steps } }
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n))
const INT = 2_000_000_000
export const OPEN_DATABASES = 100

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

export const uuidOf = (v: string | null | undefined) => {
  const u = (v ?? '').trim().toLowerCase()
  return UUID.test(u) ? u : null
}

export type ServerMap = NonNullable<ReturnType<typeof serverOf>>

export function serverOf(s: Row) {
  const uuid = uuidOf(s.uuid)
  if (!uuid) return null
  const old = s.status ?? (yes(s.suspended) ? 'suspended' : null)
  const failed = old === 'reinstall_failed' ? 'reinstall_failed' : old === 'installing' || old === 'install_failed' ? 'install_failed' : null
  const status = old === 'suspended' ? ('suspended' as const) : (failed as 'install_failed' | 'reinstall_failed' | null)
  const oomOff = 'oom_killer' in s ? !yes(s.oom_killer) : yes(s.oom_disabled)
  const open = s.database_limit === null || s.database_limit === undefined
  return {
    uuid,
    short: uuid.slice(0, 8),
    name: (s.name ?? '').trim().slice(0, 64) || `Server ${s.id}`,
    description: (s.description ?? '').slice(0, 4000),
    status,
    installed: status === null || status === 'suspended' || status === 'reinstall_failed',
    memory: clamp(num(s.memory), 0, INT),
    swap: clamp(num(s.swap), -1, INT),
    disk: clamp(num(s.disk), 0, INT),
    cpu: clamp(num(s.cpu), 0, 100_000),
    io: clamp(num(s.io, 500), 10, 1000),
    threads: /^\d+(-\d+)?(,\d+(-\d+)?)*$/.test(s.threads ?? '') ? s.threads! : null,
    oomKiller: !oomOff,
    databases: open ? OPEN_DATABASES : clamp(num(s.database_limit), 0, 100_000),
    backups: clamp(num(s.backup_limit), 0, 100_000),
    ports: clamp(num(s.allocation_limit) - 1, 0, 100_000),
    startup: (s.startup ?? '').trim(),
    image: plainImage(s.image ?? ''),
  }
}

export type MountRow = { id: string; name: string; description: string; source: string; target: string; readOnly: boolean; userMountable: boolean; eggs: string[]; nodes: string[]; servers: string[] }

export function mountsOf(t: Tables): MountRow[] {
  const pivots = (name: string, key: string) => new Map([...group(t[name], 'mount_id')].map(([id, rows]) => [id, rows.map((r) => r[key]).filter((x): x is string => !!x)]))
  const eggs = pivots('egg_mount', 'egg_id')
  const nodes = pivots('mount_node', 'node_id')
  const servers = pivots('mount_server', 'server_id')
  for (const r of t.mountables ?? []) {
    const type = (r.mountable_type ?? '').toLowerCase().split('\\').pop()!
    const to = type === 'egg' ? eggs : type === 'node' ? nodes : type === 'server' ? servers : null
    if (to && r.mount_id && r.mountable_id) to.set(r.mount_id, [...(to.get(r.mount_id) ?? []), r.mountable_id])
  }
  const path = (v: string | null) => (v ?? '').replace(/\/+$/, '') || '/'
  return (t.mounts ?? []).map((m) => ({
    id: m.id!,
    name: (m.name ?? '').trim().slice(0, 64) || `Mount ${m.id}`,
    description: (m.description ?? '').slice(0, 500),
    source: path(m.source ?? null),
    target: path(m.target ?? null),
    readOnly: yes(m.read_only),
    userMountable: yes(m.user_mountable),
    eggs: eggs.get(m.id!) ?? [],
    nodes: nodes.get(m.id!) ?? [],
    servers: servers.get(m.id!) ?? [],
  }))
}

const BLOCKED = ['/etc/imperium', '/var/lib/imperium', '/etc/pterodactyl', '/var/lib/pterodactyl', '/srv/daemon-data', '/proc', '/sys', '/dev', '/boot', '/root', '/etc/ssh', '/var/run/docker.sock', '/run']

const cleanPath = (p: string) => p.startsWith('/') && !p.split('/').includes('..') && !p.includes('\0') && p.length <= 1024

export function mountTrouble(m: MountRow, servers: Row[]): string | null {
  if (!cleanPath(m.source) || m.source === '/' || BLOCKED.some((b) => m.source === b || m.source.startsWith(`${b}/`) || b.startsWith(`${m.source}/`))) return `${m.source} may not be mounted into servers`
  if (!cleanPath(m.target) || m.target === '/' || m.target === '/home/container') return `it would cover ${m.target} inside the server`
  const could = servers.filter((s) => m.eggs.includes(s.egg_id ?? '') && m.nodes.includes(s.node_id ?? ''))
  const without = could.filter((s) => !m.servers.includes(s.id!))
  if (without.length) return `only some of the servers that could use it have it, and in Imperium every server of the template would get it`
  if (!m.servers.length) return 'no server uses it'
  return null
}

export function adminIds(t: Tables): Set<string> {
  const out = new Set<string>()
  for (const u of t.users ?? []) if (yes(u.root_admin)) out.add(u.id!)
  const roles = byId(t.roles)
  for (const r of t.model_has_roles ?? []) {
    const name = roles.get(r.role_id ?? '')?.name ?? ''
    if (/^root[ _-]?admin$/i.test(name) && /user$/i.test(r.model_type ?? 'user') && r.model_id) out.add(r.model_id)
  }
  return out
}

const EVENTS: [RegExp, string][] = [
  [/^server:power\.(\w+)$/, 'server.power.$1'],
  [/^server:console\.command$/, 'console.command'],
  [/^server:subuser\.(\w+)$/, 'people.$1'],
  [/^server:allocation\.(\w+)$/, 'network.$1'],
  [/^server:(file|sftp|backup|database|schedule|startup|settings)\.([\w-]+)$/, '$1.$2'],
  [/^server:([\w.-]+)$/, 'server.$1'],
]

export function eventOf(event: string): string | null {
  for (const [re, to] of EVENTS) if (re.test(event)) return event.replace(re, to).slice(0, 100)
  return null
}
