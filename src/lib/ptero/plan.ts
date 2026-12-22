import { locale as localeOf, timeZone } from '../../routes/account'
import { parseSshKey } from '../../routes/account'
import type { Permission } from '../../../contract/permissions'
import { sql, type Sql } from '../db'
import { ApiError } from '../http'
import type { TemplateVariable } from '../eggs'
import { openssh, reveal, type OldKeys } from './crypt'
import type { Row, Tables } from './dump'
import { adminIds, eggOf, fullName, mountsOf, mountTrouble, permissions, sameTemplate, schedule, serverOf, username, uuidOf, type Egg, type MountRow, type SchedulePlan, type ServerMap } from './map'
import { byId, flavourOf, group, json, num, when, yes, type Flavour } from './tables'
import type { Choice, GroupId, KeyState, Preview, Problem } from './types'

export type Link = { target: string; created: boolean; print: string }

export type Existing = {
  users: { id: string; uuid: string; username: string; email: string }[]
  nodes: { id: string; uuid: string; name: string; fqdn: string; linked: boolean }[]
  locations: { id: string; short: string }[]
  templates: { id: string; game: string; software: string; name: string; startup: string; installScript: string | null; variables: TemplateVariable[] }[]
  servers: { id: string; uuid: string; short: string; node: string }[]
  hosts: { id: string; host: string; port: number; username: string }[]
  mounts: { id: string; name: string }[]
  held: Set<string>
  moved: { machines: Set<string>; servers: Set<string> }
  links: Map<string, Link>
}

export const linkKey = (kind: string, ref: string) => `${kind}\0${ref}`

export async function existing(db: Sql = sql): Promise<Existing> {
  const [users, nodes, locations, templates, vars, servers, hosts, mounts, held, links, moved] = await Promise.all([
    db`select id::text, uuid::text, username::text, email::text from users`,
    db`select id::text, uuid::text, name, lower(fqdn) as fqdn, token_enc is not null as linked from nodes`,
    db`select id::text, short from locations`,
    db`select id::text, game, software, name, startup, install_script as "installScript" from templates`,
    db`select template_id::text, env from template_variables`,
    db`select id::text, uuid::text, short_id as short, node_id::text as node from servers`,
    db`select id::text, host, port, username from database_hosts`,
    db`select id::text, name from mounts`,
    db`select lower(n.fqdn) as fqdn, a.port, n.uuid::text from allocations a join nodes n on n.id = a.node_id where a.server_id is not null`,
    db`select kind, ref, target::text, created, print from ptero_links`,
    db`select node_id::text as node, array(select key from jsonb_each(t.servers) where value ->> 'state' = 'imperium') as servers from ptero_takeovers t where state <> 'done'`,
  ])
  const envs = group(vars as unknown as Row[], 'template_id')
  return {
    users: users as Existing['users'],
    nodes: nodes as Existing['nodes'],
    locations: locations as Existing['locations'],
    templates: templates.map((t: any) => ({ ...t, variables: (envs.get(t.id) ?? []).map((v) => ({ env: v.env! }) as TemplateVariable) })),
    servers: servers as Existing['servers'],
    hosts: hosts.map((h: any) => ({ ...h, port: Number(h.port) })),
    mounts: mounts as Existing['mounts'],
    held: new Set(held.map((h: any) => `${h.fqdn}:${h.port}:${h.uuid}`)),
    moved: { machines: new Set(moved.map((m: any) => m.node as string)), servers: new Set(moved.flatMap((m: any) => [...m.servers] as string[])) },
    links: new Map(links.map((l: any) => [linkKey(l.kind, l.ref), { target: l.target, created: l.created, print: l.print }])),
  }
}

export type Item<T> = T & { ref: string; match: string | null }
export type PlanUser = Item<{ id: string; uuid: string; username: string; email: string; name: string; password: string | null; totp: string | null; admin: boolean; locale: string; timeZone: string; suspended: Date | null; created: Date | null; renamed: boolean }>
export type PlanServer = Item<{ id: string; row: ServerMap; owner: string; node: string; egg: string; short: string | null; allocation: string | null; values: { env: string; value: string }[]; members: { user: string; permissions: Permission[] }[]; schedules: { id: string; plan: SchedulePlan }[]; databases: { host: string; name: string; username: string; password: string; remote: string }[]; mounts: string[]; backups: { uuid: string; name: string; bytes: number; locked: boolean; ignored: string[]; stored: boolean; created: Date; completed: Date }[]; created: Date | null; onImperium: boolean }>
export type Plan = {
  flavour: Flavour
  key: KeyState
  locations: Item<{ id: string; short: string; name: string }>[]
  eggs: Item<{ egg: Egg; name: string }>[]
  users: PlanUser[]
  keys: { user: string; name: string; publicKey: string; fingerprint: string; ref: string }[]
  nodes: Item<{ id: string; uuid: string; name: string; fqdn: string; location: string | null; public: boolean; memory: number; memoryOver: number; disk: number; diskOver: number; sftp: number | null; created: Date | null }>[]
  allocations: Map<string, Row[]>
  hosts: Item<{ id: string; name: string; host: string; port: number; username: string; password: string; max: number | null; node: string | null }>[]
  mounts: Item<{ mount: MountRow }>[]
  servers: PlanServer[]
  problems: Problem[]
  preview: Preview
}

export const ITEMS = 200

export class Problems {
  private all = new Map<string, Problem>()

  add(level: Problem['level'], where: Problem['group'], title: string, body: string, item?: string) {
    const key = `${level}${where}${title}`
    let p = this.all.get(key)
    if (!p) this.all.set(key, (p = { level, group: where, title, body, items: [], total: 0 }))
    if (item === undefined) return
    p.total++
    if (p.items.length < ITEMS) p.items.push(item.slice(0, 200))
  }

  list() {
    const order = { stop: 0, warn: 1, note: 2 }
    return [...this.all.values()].sort((a, b) => order[a.level] - order[b.level])
  }
}

const safe = <T>(f: () => T, fallback: T) => {
  try {
    return f()
  } catch (e) {
    if (e instanceof ApiError || e instanceof RangeError) return fallback
    throw e
  }
}

function keyState(t: Tables, keys: OldKeys | null): KeyState {
  const sealed = [...(t.users ?? []).map((u) => u.totp_secret ?? u.mfa_app_secret), ...(t.nodes ?? []).map((n) => n.daemon_token), ...(t.database_hosts ?? []).map((h) => h.password), ...(t.databases ?? []).slice(0, 50).map((d) => d.password)].filter((x): x is string => !!x)
  if (!sealed.length) return 'unneeded'
  if (!keys) return 'missing'
  return sealed.slice(0, 50).some((s) => reveal(keys, s) !== null) ? 'ok' : 'wrong'
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

const free = (want: string, taken: Set<string>, max: number) => {
  let name = want.slice(0, max)
  for (let i = 2; taken.has(name.toLowerCase()); i++) name = `${want.slice(0, max - 6)} (${i})`
  taken.add(name.toLowerCase())
  return name
}

export function planImport(t: Tables, keys: OldKeys | null, choice: Choice, now: Existing): Plan {
  const flavour = flavourOf(t)
  const old = flavour === 'pelican' ? 'Pelican' : 'Pterodactyl'
  const key = keyState(t, keys)
  const p = new Problems()
  const found: Partial<Record<GroupId, number>> = {}
  const linked = (kind: string, ref: string) => now.links.get(linkKey(kind, ref))

  if (key === 'missing') p.add('warn', 'panel', 'The APP_KEY is missing', `Without the APP_KEY from the old panel's .env file, database passwords can not be read and two-step sign-in can not come along.`)
  if (key === 'wrong') p.add('stop', 'panel', 'The APP_KEY does not fit', `Nothing in this database opens with that key. Copy the APP_KEY line from the .env file of the same panel.`)

  const serverRows = t.servers ?? []
  const perNode = group(serverRows, 'node_id')
  const chosenNodes = new Set((t.nodes ?? []).filter((n) => choice.nodes === null || choice.nodes.includes(n.id!)).map((n) => n.id!))

  const eggRows = byId(t.eggs)
  const nestRows = byId(t.nests)
  const varRows = group(t.egg_variables, 'egg_id')
  const wantedServers = choice.servers ? serverRows.filter((s) => chosenNodes.has(s.node_id ?? '') && !s.deleted_at) : []
  const usedEggs = new Set(wantedServers.map((s) => s.egg_id))
  const eggs = new Map<string, Plan['eggs'][number]>()
  const takenTemplates = new Set(now.templates.map((x) => `${x.game}\0${x.software}\0${x.name}`.toLowerCase()))
  for (const row of eggRows.values()) {
    if (choice.templates === 'used' && !usedEggs.has(row.id!)) continue
    let egg: Egg
    try {
      egg = eggOf(row, eggRows, nestRows, varRows.get(row.id!) ?? [])
    } catch (e) {
      if (!(e instanceof ApiError)) throw e
      p.add(usedEggs.has(row.id!) ? 'warn' : 'note', 'templates', 'Some eggs can not be used', 'Servers that use them stay on the old panel until the egg is fixed there.', `${row.name}: ${e.message}`)
      continue
    }
    for (const s of egg.skipped) p.add('warn', 'templates', 'Some egg variables have names that can not be used', 'Names may only hold letters, numbers and underscores, and may not start with a number.', `${row.name}: ${s}`)
    const ref = uuidOf(egg.uuid) ?? `${old}:${egg.nest}:${row.name}`
    const link = linked('template', ref)
    const known = link && now.templates.some((x) => x.id === link.target) ? link.target : null
    const twin = known ? null : now.templates.find((x) => x.game === egg.template.game && x.software === egg.template.software && x.name === egg.template.name && sameTemplate(x, egg.template))
    let name = egg.template.name
    if (!known && !twin) {
      const at = (n: string) => `${egg.template.game}\0${egg.template.software}\0${n}`.toLowerCase()
      for (let i = 1; takenTemplates.has(at(name)); i++) name = `${egg.template.name.slice(0, 160)} (${i === 1 ? old : `${old} ${i}`})`
      takenTemplates.add(at(name))
      if (name !== egg.template.name) p.add('note', 'templates', 'Some templates get another name', 'Imperium already has a different template with the same name.', `${egg.template.name} becomes ${name}`)
    }
    eggs.set(row.id!, { egg, name, ref, match: known ?? twin?.id ?? null })
  }
  found.templates = eggRows.size

  const subusers = group(t.subusers, 'server_id')
  const needed = new Set<string>()
  for (const s of wantedServers) {
    if (s.owner_id) needed.add(s.owner_id)
    for (const m of subusers.get(s.id!) ?? []) if (m.user_id) needed.add(m.user_id)
  }
  const admins = adminIds(t)
  const byUuid = new Map(now.users.map((u) => [u.uuid, u]))
  const byEmail = new Map(now.users.map((u) => [u.email.toLowerCase(), u]))
  const byUser = new Map(now.users.map((u) => [u.id, u]))
  const names = new Set(now.users.map((u) => u.username.toLowerCase()))
  const users = new Map<string, PlanUser>()
  const emails = new Set<string>()
  for (const u of t.users ?? []) {
    if (choice.users === 'needed' && !needed.has(u.id!)) continue
    const uuid = uuidOf(u.uuid)
    const email = (u.email ?? '').trim().toLowerCase()
    if (!uuid || !EMAIL.test(email) || email.length > 254 || emails.has(email)) {
      p.add('warn', 'users', 'Some accounts can not come over', 'They have no valid email address, or share one with another account. Fix them in the old panel, then sync again.', `${u.username ?? u.id}`)
      continue
    }
    emails.add(email)
    const link = linked('user', uuid)
    const match = (link && byUser.get(link.target)) || byUuid.get(uuid) || byEmail.get(email) || null
    const wantsTotp = yes(u.use_totp) || !!u.mfa_app_secret
    const secret = wantsTotp ? reveal(keys, u.totp_secret ?? u.mfa_app_secret) : null
    const totp = secret && /^[A-Z2-7=\s]{16,}$/i.test(secret) ? secret.replace(/[\s=]/g, '').toUpperCase() : null
    const given = u.username ?? ''
    let name = match?.username ?? ''
    if (!match) {
      name = username(given, (n) => names.has(n.toLowerCase()))
      names.add(name.toLowerCase())
    }
    const hash = /^\$2[aby]\$\d\d\$[./A-Za-z0-9]{53}$|^\$argon2id?\$/.test(u.password ?? '') ? u.password! : null
    const lost = wantsTotp && !totp
    users.set(u.id!, {
      id: u.id!,
      ref: uuid,
      match: match?.id ?? null,
      uuid,
      username: name,
      email,
      name: fullName(u),
      password: lost ? null : hash,
      totp,
      admin: choice.admins && admins.has(u.id!),
      locale: u.language ? safe(() => localeOf(u.language), 'en') : 'en',
      timeZone: u.timezone ? safe(() => timeZone(u.timezone), 'UTC') : 'UTC',
      suspended: when(u.suspended_at),
      created: when(u.created_at),
      renamed: !match && name !== given,
    })
    if (match && !link?.created) p.add('note', 'users', 'Some people already have an account here', 'Their servers are added to the account they have in Imperium. Its password, sign-in, SSH keys and rights stay as they are.', `${given} (${email})`)
    else if (match) p.add('note', 'users', 'People from an earlier sync keep their account', 'What changed in the old panel since then, like a password, two-step sign-in, a name or rights, does not come over any more.', given)
    else if (!match && name !== given) p.add('warn', 'users', 'Some people get another username', 'The name is taken or too long here. They sign in with the new name or their email address, and their SFTP name changes too.', `${given} becomes ${name}`)
    if (!match && lost) p.add('warn', 'users', 'Some people have to set a new password', `They use two-step sign-in, and its secret could not be read. So that nobody gets in with only a password, they set a new one with Forgot password.`, `${given} (${email})`)
    else if (!match && !hash) p.add('note', 'users', 'Some accounts come without a password', 'The source does not hold their password. They set one with Forgot password, so set up email first.', `${given} (${email})`)
    if (!match) p.add('note', 'users', 'Email addresses count as confirmed', 'Pterodactyl never asks people to confirm theirs, so check the addresses of new accounts you do not know.', `${given} (${email})`)
    if (!match && totp) p.add('note', 'users', 'Two-step recovery codes stay behind', 'Their authenticator app keeps working. They can make new recovery codes in their account.', `${given}`)
  }
  found.users = (t.users ?? []).length

  const sshKeys: Plan['keys'] = []
  for (const k of t.user_ssh_keys ?? []) {
    const u = users.get(k.user_id ?? '')
    if (!u || k.deleted_at) continue
    const text = openssh(k.public_key ?? '')
    const parsed = text ? safe(() => parseSshKey(text), null) : null
    if (!text || !parsed) p.add('note', 'keys', 'Some SSH keys can not be used', 'They are of a kind that is not supported here.', `${u.username}: ${k.name ?? ''}`)
    else sshKeys.push({ user: u.id, name: (k.name ?? 'SSH key').slice(0, 64), publicKey: parsed.publicKey, fingerprint: parsed.fingerprint, ref: `${u.uuid}:${parsed.fingerprint}` })
  }
  found.keys = (t.user_ssh_keys ?? []).length

  const locationIds = new Set((t.nodes ?? []).filter((n) => chosenNodes.has(n.id!)).map((n) => n.location_id))
  const shorts = new Set<string>()
  const locations = (t.locations ?? []).filter((l) => locationIds.has(l.id!)).map((l) => {
    let short = (l.short ?? '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || `location-${l.id}`
    if (shorts.has(short)) short = `${short.slice(0, 24)}-${l.id}`
    shorts.add(short)
    const link = linked('location', short)
    return { id: l.id!, short, name: (l.long || l.short || short).slice(0, 64), ref: short, match: (link && now.locations.find((x) => x.id === link.target)?.id) ?? now.locations.find((x) => x.short === short)?.id ?? null }
  })
  found.locations = (t.locations ?? []).length

  const nodeNames = new Set(now.nodes.map((n) => n.name.toLowerCase()))
  const nodes: Plan['nodes'] = []
  const linkedNodes = new Set<string>()
  for (const n of t.nodes ?? []) {
    if (!chosenNodes.has(n.id!)) continue
    const uuid = uuidOf(n.uuid)
    const fqdn = (n.fqdn ?? '').trim().toLowerCase().slice(0, 253)
    if (!uuid || !fqdn) {
      p.add('stop', 'nodes', 'A node has no id or address', 'Open it in the old panel and save it once.', n.name ?? n.id!)
      continue
    }
    const link = linked('node', uuid)
    const match = (link && now.nodes.find((x) => x.id === link.target)) || now.nodes.find((x) => x.uuid === uuid) || null
    if (match?.linked) linkedNodes.add(n.id!)
    const given = (n.name ?? fqdn).trim()
    const name = match?.name ?? free(given, nodeNames, 64)
    if (!match && name !== given) p.add('note', 'nodes', 'Some nodes get another name', 'Imperium already has a node with that name.', `${given} becomes ${name}`)
    if (yes(n.behind_proxy)) p.add('warn', 'nodes', 'Some nodes sit behind a proxy', 'The panel has to reach the Imperium daemon there on its own port. Open that port, or point the proxy at it.', given)
    nodes.push({ id: n.id!, ref: uuid, match: match?.id ?? null, uuid, name, fqdn, location: n.location_id, public: n.public === undefined ? true : yes(n.public), memory: Math.max(0, num(n.memory)), memoryOver: Math.min(1000, Math.max(-1, num(n.memory_overallocate))), disk: Math.max(0, num(n.disk)), diskOver: Math.min(1000, Math.max(-1, num(n.disk_overallocate))), sftp: num(n.daemonSFTP ?? n.daemon_sftp) || null, created: when(n.created_at) })
  }
  found.nodes = (t.nodes ?? []).length

  const allocations = new Map<string, Row[]>()
  const allocationById = new Map<string, Row>()
  const mine = new Map(nodes.map((n) => [n.id, n]))
  const serverName = new Map(serverRows.map((s) => [s.id!, s.name ?? s.id!]))
  for (const [id, rows] of group(t.allocations, 'node_id')) {
    const node = mine.get(id)
    if (!node) continue
    const good = rows.filter((a) => num(a.port) >= 1 && num(a.port) <= 65535 && !!a.ip)
    allocations.set(id, good)
    for (const a of good) {
      allocationById.set(a.id!, a)
      if (!a.server_id) continue
      const clash = now.nodes.find((x) => x.fqdn === node.fqdn && x.uuid !== node.uuid && now.held.has(`${x.fqdn}:${num(a.port)}:${x.uuid}`))
      if (clash) p.add('warn', 'allocations', 'Some ports are already in use on the same machine', `A server in Imperium already uses them on ${clash.name}, which has the same address. Give one of the two another port before moving.`, `${node.name}: port ${a.port} (${serverName.get(a.server_id) ?? 'a server'})`)
      if (num(a.port) === 8090) p.add('warn', 'allocations', 'A server uses port 8090', 'The Imperium daemon uses that port. When you move that machine, add --port with another number to the command.', `${node.name}: ${serverName.get(a.server_id) ?? 'a server'}`)
    }
  }
  found.allocations = (t.allocations ?? []).length

  const firstNode = new Map((t.database_host_node ?? []).map((x) => [x.database_host_id!, x.node_id]))
  const databaseRows = group(t.databases, 'server_id')
  const hosts = new Map<string, Plan['hosts'][number]>()
  if (choice.databases) {
    const wantedHosts = new Set(wantedServers.flatMap((s) => (databaseRows.get(s.id!) ?? []).map((d) => d.database_host_id)))
    for (const h of t.database_hosts ?? []) {
      const label = `${h.name} (${h.host})`
      const password = reveal(keys, h.password)
      const host = (h.host ?? '').trim()
      if (password === null || !/^[a-zA-Z0-9.:_-]+$/.test(host)) {
        p.add('warn', 'hosts', 'Some database hosts can not come over', 'Their password could not be read. The databases keep working for the game servers, but Imperium does not know about them.', label)
        continue
      }
      const port = num(h.port, 3306)
      const user = (h.username ?? '').slice(0, 64)
      const ref = `${host.toLowerCase()}:${port}:${user}`
      const link = linked('database_host', ref)
      const match = (link && now.hosts.find((x) => x.id === link.target)) || now.hosts.find((x) => x.host.toLowerCase() === host.toLowerCase() && x.port === port && x.username === user) || null
      if (/^(localhost|127\.|::1)/.test(host)) p.add('warn', 'hosts', 'Some database hosts use a local address', 'That only worked because the old panel ran on the same machine. Change the address under Database hosts after the import if Imperium runs elsewhere.', label)
      if (wantedHosts.has(h.id!) || choice.nodes === null) hosts.set(h.id!, { id: h.id!, ref, match: match?.id ?? null, name: (h.name ?? host).slice(0, 64), host, port, username: user, password, max: h.max_databases ? num(h.max_databases) : null, node: h.node_id ?? firstNode.get(h.id!) ?? null })
    }
  }
  found.hosts = (t.database_hosts ?? []).length

  const allMounts = mountsOf(t)
  const mounts: Plan['mounts'] = []
  if (choice.mounts) {
    const mountNames = new Set(now.mounts.map((m) => m.name.toLowerCase()))
    for (const m of allMounts) {
      const why = mountTrouble(m)
      if (why) {
        p.add(m.servers.length ? 'warn' : 'note', 'mounts', 'Some mounts stay behind', 'Add them by hand under Mounts if you need them.', `${m.name}: ${why}`)
        continue
      }
      const link = linked('mount', `${m.source}:${m.target}`)
      const match = link && now.mounts.find((x) => x.id === link.target) ? link.target : null
      mounts.push({ mount: match ? m : { ...m, name: free(m.name, mountNames, 64) }, ref: `${m.source}:${m.target}`, match })
    }
  }
  found.mounts = allMounts.length

  const values = group(t.server_variables, 'server_id')
  const schedules = group(t.schedules, 'server_id')
  const tasks = group(t.tasks, 'schedule_id')
  const backups = group(t.backups, 'server_id')
  const shortTaken = new Map(now.servers.map((s) => [s.short, s.uuid]))
  const servers: PlanServer[] = []
  const seen = new Set<string>()
  const moving = new Set((t.server_transfers ?? []).filter((x) => x.successful === null).map((x) => x.server_id))
  const counts = { people: 0, schedules: 0, databases: 0, backups: 0 }
  for (const s of wantedServers) {
    const label = `${s.name ?? s.id} (${(s.uuid ?? '').slice(0, 8)})`
    const row = serverOf(s)
    const node = mine.get(s.node_id ?? '')
    const egg = eggs.get(s.egg_id ?? '')
    const owner = users.get(s.owner_id ?? '')
    counts.people += (subusers.get(s.id!) ?? []).length
    counts.schedules += (schedules.get(s.id!) ?? []).length
    counts.databases += (databaseRows.get(s.id!) ?? []).length
    counts.backups += (backups.get(s.id!) ?? []).filter((b) => !b.deleted_at).length
    const why = !row || seen.has(row.uuid) ? 'it has no valid id' : !node ? 'its node is missing' : !owner ? 'its owner can not come over' : !egg ? 'its egg can not be used' : null
    if (why || !row || !node || !owner || !egg) {
      p.add('warn', 'servers', 'Some servers can not come over', 'They keep running on the old panel. Fix the cause there, then sync again.', `${label}: ${why}`)
      continue
    }
    seen.add(row.uuid)
    const link = linked('server', row.uuid)
    const match = now.servers.find((x) => x.uuid === row.uuid) ?? null
    if (link && !match) {
      p.add('note', 'servers', 'Some servers were deleted here after an earlier import', 'They are left alone.', label)
      continue
    }
    if (match && !link) {
      p.add('warn', 'servers', 'Some servers are in Imperium already', 'A server with the same id exists and was not made by an import, so it is left alone.', label)
      continue
    }
    if (moving.has(s.id!)) p.add('warn', 'servers', 'Some servers are moving between nodes right now', 'Wait for the move to finish in the old panel, then sync again.', label)
    if ((s.name ?? '').trim().length > 64) p.add('note', 'servers', 'Some server names are cut to 64 characters', 'Change them in Imperium if the short name is unclear.', label)
    if (row.status === 'install_failed') p.add('warn', 'servers', 'Some servers never finished installing', 'They come over marked as a failed install.', label)
    if (s.database_limit === null) p.add('note', 'servers', 'Some servers had no database limit', 'Imperium needs a number, so they get 100.', label)
    const clash = shortTaken.get(row.short)
    const short = clash && clash !== row.uuid ? null : row.short
    if (!short && !match) p.add('warn', 'servers', 'Some servers get a new short id', 'Another server here starts with the same id, so their SFTP name changes.', label)
    if (short) shortTaken.set(short, row.uuid)
    const primary = allocationById.get(s.allocation_id ?? '')
    if (!primary) p.add('warn', 'servers', 'Some servers have no main port', 'Give them one in Imperium before you start them.', label)

    const set = (values.get(s.id!) ?? []).flatMap((v) => {
      const env = egg.egg.envs.get(v.variable_id ?? '')
      return env ? [{ env, value: v.variable_value ?? '' }] : []
    })
    const members = (subusers.get(s.id!) ?? []).flatMap((m) => {
      const who = users.get(m.user_id ?? '')
      if (!who || who.id === owner.id) return []
      const r = permissions(json(m.permissions))
      if (r.dropped.length) p.add('note', 'people', 'Some rights are not given to subusers', 'Imperium has one right where the old panel had several. People only get it if they had all of them, so nobody gains anything.', `${who.username} on ${label}: ${r.dropped.join(', ')}`)
      return [{ user: who.id, permissions: r.granted }]
    })
    const plans = !choice.schedules ? [] : (schedules.get(s.id!) ?? []).flatMap((x) => {
      const r = schedule(x, tasks.get(x.id!) ?? [], choice.timezone)
      if ('plan' in r) return [{ id: x.id!, plan: r.plan }]
      p.add('warn', 'schedules', 'Some schedules can not come over', 'Make them again in Imperium if they are still needed.', `${x.name ?? x.id} on ${label}: ${r.why}`)
      return []
    })
    const dbs = !choice.databases ? [] : (databaseRows.get(s.id!) ?? []).flatMap((d) => {
      const host = hosts.get(d.database_host_id ?? '')
      const password = reveal(keys, d.password)
      if (host && password !== null && d.database && d.username) return [{ host: host.id, name: d.database, username: d.username, password, remote: (d.remote ?? '%').slice(0, 64) }]
      p.add('warn', 'databases', 'Some databases are not listed in Imperium', 'Their host or password could not be read. The databases themselves are not touched and keep working.', `${d.database ?? d.id} on ${label}`)
      return []
    })
    const copies = !choice.backups ? [] : (backups.get(s.id!) ?? []).flatMap((b) => {
      const uuid = uuidOf(b.uuid)
      const done = when(b.completed_at)
      if (b.deleted_at) return []
      if (!uuid || !yes(b.is_successful) || !done) return []
      const local = b.disk === 'wings' || b.disk === 'local'
      if (!local && !(b.disk === 's3' && choice.backupStorage)) {
        p.add('warn', 'backups', b.disk === 's3' ? 'Some backups are in S3 storage' : 'Some backups are kept in a way Imperium can not read', b.disk === 's3' ? 'Add the same bucket under Backup storage, then pick it here. Without it these backups stay where they are.' : 'They stay where they are.', `${b.name ?? uuid} of ${label}`)
        return []
      }
      const ignored = json(b.ignored_files)
      return [{ uuid, name: (b.name ?? 'Backup').slice(0, 191), bytes: Math.max(0, num(b.bytes)), locked: yes(b.is_locked), ignored: Array.isArray(ignored) ? ignored.filter((x): x is string => typeof x === 'string').slice(0, 200) : [], stored: !local, created: when(b.created_at) ?? done, completed: done }]
    })
    servers.push({ id: s.id!, ref: row.uuid, match: match?.id ?? null, row, owner: owner.id, node: node.id, egg: egg.egg.id, short, allocation: primary?.id ?? null, values: set, members, schedules: plans, databases: dbs, mounts: mounts.filter((m) => m.mount.servers.includes(s.id!)).map((m) => m.ref), backups: copies, created: when(s.created_at), onImperium: !!match && (match.node !== node.match || (linkedNodes.has(node.id) && (!now.moved.machines.has(match.node) || now.moved.servers.has(row.uuid)))) })
  }
  found.servers = serverRows.length
  found.people = counts.people
  found.schedules = counts.schedules
  found.databases = counts.databases
  found.backups = counts.backups
  found.activity = (t.activity_logs ?? []).length

  const later = servers.filter((s) => s.onImperium)
  if (later.length) for (const s of later) p.add('note', 'servers', 'Some servers already run on Imperium', 'They have left the old panel, so a sync does not change them any more.', s.row.name)
  if (!t.user_ssh_keys) p.add('note', 'panel', 'The application API only shows part of a panel', 'Passwords, two-step sign-in, SSH keys, schedules, databases, mounts, backups and activity can not be read through it. Connect to the database or upload a dump to bring those too.')
  if (t.backups?.some((b) => !b.deleted_at && (b.disk === 'wings' || b.disk === 'local'))) p.add('note', 'backups', 'Backups on the nodes work after the machine is moved', 'They are listed now, and can be restored once their machine runs Imperium.')
  const apiKeys = t.api_keys ?? []
  if (apiKeys.length) {
    p.add('note', 'panel', 'API keys do not come over', `Imperium has a different API, so old keys would not work with it. Make new ones and change the programs that use them.`)
    const owners = new Map((t.users ?? []).map((u) => [u.id!, u.username ?? u.id!]))
    for (const k of apiKeys) p.add('note', 'panel', 'API keys do not come over', '', `${k.memo || 'No description'} (${owners.get(k.user_id ?? k.tokenable_id ?? '') ?? 'unknown'}, ${k.identifier ?? ''})`)
  }
  if (choice.schedules && counts.schedules) p.add('note', 'schedules', `Schedules run in the ${choice.timezone} time zone`, `The old panel's time zone is not in its database. Pick the APP_TIMEZONE from its .env file if this is wrong.`)
  const promoted = [...users.values()].filter((u) => u.admin && !u.match)
  const lostAdmins = [...users.values()].filter((u) => u.admin && u.match && !linked('user', u.uuid)?.created)
  for (const u of lostAdmins) p.add('note', 'users', 'Some admins keep the rights they have here', 'They had an account in Imperium before the import, and it is not made an admin by it.', u.username)

  const count = (id: GroupId, list: { match?: string | null }[], total = found[id] ?? 0) => ({ id, found: total, fresh: list.filter((x) => !x.match).length, matched: list.filter((x) => x.match).length, left: Math.max(0, total - list.length) })
  const kids = (id: GroupId, pick: (s: PlanServer) => number) => {
    const n = servers.reduce((a, s) => a + pick(s), 0)
    return { id, found: found[id] ?? 0, fresh: n, matched: 0, left: Math.max(0, (found[id] ?? 0) - n) }
  }
  const ports = [...allocations.values()].reduce((a, x) => a + x.length, 0)
  const problems = p.list()
  const preview: Preview = {
    flavour,
    key,
    groups: [
      count('locations', locations),
      count('nodes', nodes),
      { id: 'allocations', found: found.allocations!, fresh: ports, matched: 0, left: found.allocations! - ports },
      count('templates', [...eggs.values()]),
      count('users', [...users.values()]),
      { id: 'keys', found: found.keys!, fresh: sshKeys.length, matched: 0, left: found.keys! - sshKeys.length },
      count('servers', servers),
      kids('people', (s) => s.members.length),
      kids('schedules', (s) => s.schedules.length),
      count('hosts', [...hosts.values()]),
      kids('databases', (s) => s.databases.length),
      count('mounts', mounts),
      kids('backups', (s) => s.backups.length),
      { id: 'activity', found: found.activity!, fresh: choice.activity ? found.activity! : 0, matched: 0, left: choice.activity ? 0 : found.activity! },
    ],
    nodes: (t.nodes ?? []).map((n) => ({ id: n.id!, name: n.name ?? n.id!, fqdn: n.fqdn ?? '', servers: (perNode.get(n.id!) ?? []).length, chosen: chosenNodes.has(n.id!) })),
    admins: promoted.map((u) => `${u.username} (${u.email})`).slice(0, ITEMS),
    problems,
    blocked: problems.some((x) => x.level === 'stop'),
  }
  return { flavour, key, locations, eggs: [...eggs.values()], users: [...users.values()], keys: sshKeys, nodes, allocations, hosts: [...hosts.values()], mounts, servers, problems, preview }
}
