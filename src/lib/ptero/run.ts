import { seal } from '../crypto'
import { nextRun } from '../cron'
import { sql, type Sql } from '../db'
import { ApiError, conflict } from '../http'
import { isIP } from 'node:net'
import { destination } from '../storage'
import type { TemplateInput } from '../eggs'
import type { Row, Tables } from './dump'
import { eventOf } from './map'
import { existing, linkKey, planImport, Problems, type Existing, type Plan, type PlanServer, type PlanUser } from './plan'
import { Beat, choiceOf, j, keysOf, loadTables, type ImportRow } from './store'
import { group, json, num, when } from './tables'
import type { GroupId, Progress, Report, Tally } from './types'

type Kind = 'location' | 'template' | 'user' | 'ssh_key' | 'node' | 'allocation' | 'database_host' | 'mount' | 'server' | 'schedule' | 'database' | 'backup'

const print = (v: unknown) => new Bun.CryptoHasher('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 32)

const PARTS: GroupId[] = ['locations', 'nodes', 'templates', 'users', 'hosts', 'mounts', 'servers', 'activity']

export const pgText = (s: string) => s.replace(/\0/g, '')

class Runner {
  ids = { locations: new Map<string, string>(), nodes: new Map<string, string>(), eggs: new Map<string, string>(), users: new Map<string, string>(), hosts: new Map<string, string>(), ports: new Map<string, string>(), mounts: new Map<string, string>() }
  tally: Partial<Record<GroupId, Tally>> = {}
  problems = new Problems()

  constructor(
    private row: ImportRow,
    private plan: Plan,
    private now: Existing,
    private beat: Beat,
  ) {}

  private count(id: GroupId, what: keyof Tally, n = 1) {
    const t = (this.tally[id] ??= { created: 0, updated: 0, same: 0, skipped: 0 })
    t[what] += n
  }

  private link(tx: Sql, kind: Kind, ref: string, target: string, created: boolean, mark = '', parent: string | null = null) {
    return tx`insert into ptero_links (kind, ref, target, created, print, parent, import_id) values (${kind}, ${ref}, ${target}, ${created}, ${mark}, ${parent}, ${this.row.id}::uuid)
      on conflict (kind, ref) do update set target = excluded.target, print = excluded.print, linked_at = now(),
        created = case when ptero_links.target = excluded.target then ptero_links.created else excluded.created end,
        import_id = case when ptero_links.target = excluded.target then ptero_links.import_id else excluded.import_id end`
  }

  private old(kind: Kind, ref: string) {
    return this.now.links.get(linkKey(kind, ref))
  }

  private async each<T>(id: GroupId, list: T[], label: (x: T) => string, work: (x: T) => Promise<'created' | 'updated' | 'same' | 'skipped'>) {
    const part = PARTS.indexOf(id)
    const at = (done: number, detail: string): Progress => ({ step: id, detail, done, total: list.length, part, parts: PARTS.length })
    await this.beat.at(at(0, ''), true)
    for (const [i, x] of list.entries()) {
      await this.beat.at(at(i, label(x)))
      try {
        this.count(id, await work(x))
      } catch (e) {
        if (!(e instanceof ApiError) && !(e instanceof Bun.SQL.PostgresError)) throw e
        const code = e instanceof Bun.SQL.PostgresError ? String(e.errno ?? e.code ?? '') : ''
        if (/^(08|53|57|58)/.test(code)) throw e
        this.count(id, 'skipped')
        this.problems.add('warn', id, 'Some things could not be saved', 'Everything else went on. Sync again to retry them.', `${label(x)}: ${e instanceof ApiError ? e.message : code === '23505' ? 'something with the same name or address was added meanwhile' : 'the panel database refused it'}`)
      }
    }
    await this.beat.at(at(list.length, ''), true)
  }

  async all(tables: Tables, activity: boolean) {
    const p = this.plan
    await this.each('locations', p.locations, (x) => x.name, (x) => this.location(x))
    await this.each('nodes', p.nodes, (x) => x.name, (x) => this.node(x))
    await this.each('templates', p.eggs, (x) => x.name, (x) => this.template(x))
    await this.each('users', p.users, (x) => x.username, (x) => this.user(x))
    await this.sshKeys()
    await this.each('hosts', p.hosts, (x) => x.name, (x) => this.host(x))
    await this.each('mounts', p.mounts, (x) => x.mount.name, (x) => this.mount(x))
    await this.each('servers', p.servers, (x) => x.row.name, (x) => this.server(x))
    if (activity) await this.activity(tables)
  }

  private async location(l: Plan['locations'][number]) {
    if (l.match) {
      this.ids.locations.set(l.id, l.match)
      if (!this.old('location', l.ref)) await this.link(sql, 'location', l.ref, l.match, false)
      return 'same' as const
    }
    await sql.begin(async (tx) => {
      const [r] = await tx`insert into locations (short, name) values (${pgText(l.short)}, ${pgText(l.name)}) returning id::text`
      await this.link(tx as unknown as Sql, 'location', l.ref, r.id, true)
      this.ids.locations.set(l.id, r.id)
    })
    return 'created' as const
  }

  private async node(n: Plan['nodes'][number]) {
    const rows = this.plan.allocations.get(n.id) ?? []
    const mark = print([n.fqdn, n.public, n.memory, n.memoryOver, n.disk, n.diskOver, rows.map((a) => [a.ip, a.port, a.ip_alias])])
    const link = this.old('node', n.ref)
    let state: 'created' | 'updated' | 'same' = 'same'
    await sql.begin(async (tx) => {
      const db = tx as unknown as Sql
      let id = n.match
      if (!id) {
        const [r] = await tx`insert into nodes (uuid, location_id, name, fqdn, public, memory_mib, memory_over, disk_mib, disk_over, sftp_port)
          values (${n.uuid}::uuid, ${(n.location && this.ids.locations.get(n.location)) ?? null}, ${pgText(n.name)}, ${pgText(n.fqdn)}, ${n.public}, ${n.memory}, ${n.memoryOver}, ${n.disk}, ${n.diskOver}, ${n.sftp}) returning id::text`
        id = r.id as string
        await this.link(db, 'node', n.ref, id, true, mark)
        state = 'created'
      } else if (!link) await this.link(db, 'node', n.ref, id, false, mark)
      else if (link.print !== mark) {
        if (link.created) await tx`update nodes set fqdn = ${pgText(n.fqdn)}, public = ${n.public}, memory_mib = ${n.memory}, memory_over = ${n.memoryOver}, disk_mib = ${n.disk}, disk_over = ${n.diskOver} where id = ${id} and token_enc is null`
        await this.link(db, 'node', n.ref, id, link.created, mark)
        state = 'updated'
      }
      this.ids.nodes.set(n.id, id!)
      for (let i = 0; i < rows.length; i += 5000) {
        const part = rows.slice(i, i + 5000).filter((a) => isIP(a.ip!)).map((a) => ({ ip: a.ip, port: num(a.port), alias: a.ip_alias?.slice(0, 253) || null, note: (a.notes ?? '').slice(0, 255) }))
        const made = await tx`insert into allocations (node_id, ip, port, alias, note) select ${id}, x.ip::inet, x.port, x.alias, x.note from jsonb_to_recordset(${JSON.stringify(part)}::text::jsonb) as x (ip text, port int, alias text, note text)
          on conflict (node_id, ip, port) do nothing returning id::text`
        this.count('allocations', 'created', made.length)
        this.count('allocations', 'same', part.length - made.length)
        if (n.match && !link?.created && made.length)
          await tx`insert into ptero_links (kind, ref, target, created, import_id) select 'allocation', 'id:' || x, x::bigint, true, ${this.row.id}::uuid from unnest(${sql.array(made.map((m: { id: string }) => m.id), 'TEXT')}) as x on conflict do nothing`
      }
      const saved = await tx`select id::text, host(ip) as ip, port from allocations where node_id = ${id}`
      const byAddress = new Map<string, string>(saved.map((a: any) => [`${a.ip} ${a.port}`, a.id as string]))
      const plain = await tx`select x.raw, host(x.raw::inet) as ip from unnest(${sql.array([...new Set(rows.filter((a) => isIP(a.ip!)).map((a) => a.ip!))], 'TEXT')}) as x (raw)`
      const shown = new Map<string, string>(plain.map((x: any) => [x.raw as string, x.ip as string]))
      for (const a of rows) {
        const at = byAddress.get(`${shown.get(a.ip!)} ${num(a.port)}`)
        if (at) this.ids.ports.set(a.id!, at)
      }
    })
    return state
  }

  private async writeTemplate(tx: Sql, t: TemplateInput, name: string, id: string | null) {
    const [r] = id
      ? await tx`update templates set description = ${pgText(t.description)}, author = ${pgText(t.author)}, images = ${j(t.images)}::text::jsonb, startup = ${pgText(t.startup)}, stop = ${pgText(t.stop)}, config_files = ${j(t.configFiles)}::text::jsonb, config_startup = ${j(t.configStartup)}::text::jsonb,
          config_logs = ${j(t.configLogs)}::text::jsonb, install_image = ${t.installImage}, install_entry = ${t.installEntrypoint}, install_script = ${t.installScript}, features = ${sql.array(t.features, 'TEXT')}, file_denylist = ${sql.array(t.fileDenylist, 'TEXT')}, source = ${j(t.source)}::text::jsonb, updated_at = now() where id = ${id} returning id::text`
      : await tx`insert into templates (game, software, name, description, author, images, startup, stop, config_files, config_startup, config_logs, install_image, install_entry, install_script, features, file_denylist, source)
          values (${t.game}, ${t.software}, ${pgText(name)}, ${pgText(t.description)}, ${pgText(t.author)}, ${j(t.images)}::text::jsonb, ${pgText(t.startup)}, ${pgText(t.stop)}, ${j(t.configFiles)}::text::jsonb, ${j(t.configStartup)}::text::jsonb, ${j(t.configLogs)}::text::jsonb,
            ${t.installImage}, ${t.installEntrypoint}, ${t.installScript}, ${sql.array(t.features, 'TEXT')}, ${sql.array(t.fileDenylist, 'TEXT')}, ${j(t.source)}::text::jsonb) returning id::text`
    for (const [i, v] of t.variables.entries())
      await tx`insert into template_variables (template_id, env, name, description, default_value, rules, user_viewable, user_editable, sort) values (${r.id}, ${v.env}, ${pgText(v.name)}, ${pgText(v.description)}, ${pgText(v.defaultValue)}, ${pgText(v.rules)}, ${v.userViewable}, ${v.userEditable}, ${i})
        on conflict (template_id, env) do update set name = excluded.name, description = excluded.description, default_value = excluded.default_value, rules = excluded.rules, user_viewable = excluded.user_viewable, user_editable = excluded.user_editable, sort = excluded.sort`
    return r.id as string
  }

  private async template(e: Plan['eggs'][number]) {
    const { source: _, ...shape } = e.egg.template
    const mark = print(shape)
    const link = this.old('template', e.ref)
    if (e.match && (!link?.created || link.print === mark)) {
      this.ids.eggs.set(e.egg.id, e.match)
      if (!link) await this.link(sql, 'template', e.ref, e.match, false, mark)
      return 'same' as const
    }
    await sql.begin(async (tx) => {
      const db = tx as unknown as Sql
      const id = await this.writeTemplate(db, e.egg.template, e.name, e.match)
      await this.link(db, 'template', e.ref, id, true, mark)
      this.ids.eggs.set(e.egg.id, id)
    })
    return e.match ? ('updated' as const) : ('created' as const)
  }

  private async user(u: PlanUser) {
    const mark = print([u.email, u.name, u.password, u.totp, u.admin, u.suspended])
    const link = this.old('user', u.ref)
    if (u.match) {
      this.ids.users.set(u.id, u.match)
      if (!link) await this.link(sql, 'user', u.ref, u.match, false, mark)
      if (!link?.created || link.print === mark) return 'same' as const
    }
    const totp = u.totp ? await seal(u.totp) : null
    await sql.begin(async (tx) => {
      const db = tx as unknown as Sql
      if (u.match) {
        const [other] = await tx`select 1 from users where email = ${u.email}::citext and id <> ${u.match}`
        await tx`update users set email = case when ${!!other} then email else ${u.email}::citext end, name = ${pgText(u.name)}, password_hash = coalesce(${u.password}, password_hash), totp_secret = ${totp}, totp_enabled_at = case when ${!!totp} then coalesce(totp_enabled_at, now()) end,
          admin = ${u.admin}, suspended_at = ${u.suspended}, updated_at = now() where id = ${u.match}`
        await this.link(db, 'user', u.ref, u.match, true, mark)
        return
      }
      const [r] = await tx`insert into users (uuid, username, email, email_verified_at, name, password_hash, admin, suspended_at, totp_secret, totp_enabled_at, locale, time_zone, created_at)
        values (${u.uuid}::uuid, ${u.username}, ${u.email}, now(), ${pgText(u.name)}, ${u.password}, ${u.admin}, ${u.suspended}, ${totp}, ${totp ? new Date() : null}, ${u.locale}, ${u.timeZone}, ${u.created ?? new Date()}) returning id::text`
      await this.link(db, 'user', u.ref, r.id, true, mark)
      this.ids.users.set(u.id, r.id)
    })
    return u.match ? ('updated' as const) : ('created' as const)
  }

  private async sshKeys() {
    for (const k of this.plan.keys) {
      const user = this.ids.users.get(k.user)
      if (!user) continue
      const [r] = await sql`insert into ssh_keys (user_id, name, fingerprint, public_key) values (${user}, ${pgText(k.name)}, ${k.fingerprint}, ${k.publicKey}) on conflict (user_id, fingerprint) do nothing returning id::text`
      if (r) await this.link(sql, 'ssh_key', k.ref, r.id, true)
      this.count('keys', r ? 'created' : 'same')
    }
  }

  private async host(h: Plan['hosts'][number]) {
    const mark = print([h.password, h.max])
    const link = this.old('database_host', h.ref)
    if (h.match) {
      this.ids.hosts.set(h.id, h.match)
      if (!link) await this.link(sql, 'database_host', h.ref, h.match, false, mark)
      if (!link?.created || link.print === mark) return 'same' as const
      await sql`update database_hosts set password_enc = ${await seal(h.password)}, max_databases = ${h.max} where id = ${h.match}`
      await this.link(sql, 'database_host', h.ref, h.match, true, mark)
      return 'updated' as const
    }
    const password = await seal(h.password)
    await sql.begin(async (tx) => {
      const [r] = await tx`insert into database_hosts (name, host, port, username, password_enc, node_id, max_databases) values (${pgText(h.name)}, ${h.host}, ${h.port}, ${h.username}, ${password}, ${(h.node && this.ids.nodes.get(h.node)) ?? null}, ${h.max}) returning id::text`
      await this.link(tx as unknown as Sql, 'database_host', h.ref, r.id, true, mark)
      this.ids.hosts.set(h.id, r.id)
    })
    return 'created' as const
  }

  private async mount(m: Plan['mounts'][number]) {
    if (m.match) {
      this.ids.mounts.set(m.ref, m.match)
      return 'same' as const
    }
    const nodes = m.mount.nodes.map((n) => this.ids.nodes.get(n)).filter((x): x is string => !!x)
    if (!nodes.length) return 'skipped' as const
    await sql.begin(async (tx) => {
      const [r] = await tx`insert into mounts (name, description, source, target, read_only, user_mountable) values (${pgText(m.mount.name)}, ${pgText(m.mount.description)}, ${pgText(m.mount.source)}, ${pgText(m.mount.target)}, ${m.mount.readOnly}, ${m.mount.userMountable}) returning id::text`
      for (const n of nodes) await tx`insert into mount_nodes (mount_id, node_id) values (${r.id}, ${n}) on conflict do nothing`
      await this.link(tx as unknown as Sql, 'mount', m.ref, r.id, true)
      this.ids.mounts.set(m.ref, r.id)
    })
    return 'created' as const
  }

  private async server(s: PlanServer) {
    if (s.onImperium) return 'same' as const
    const node = this.ids.nodes.get(s.node)
    const owner = this.ids.users.get(s.owner)
    const template = this.ids.eggs.get(s.egg)
    if (!node || !owner || !template) throw conflict('its node, owner or template could not be saved')
    const ports = (this.plan.allocations.get(s.node) ?? []).filter((a) => a.server_id === s.id).map((a) => this.ids.ports.get(a.id!)).filter((x): x is string => !!x)
    const primary = (s.allocation && this.ids.ports.get(s.allocation)) || null
    const mark = print([s.row, node, owner, template, ports, primary, s.values, s.members, s.schedules, s.databases, s.mounts, s.backups])
    const link = this.old('server', s.ref)
    if (s.match && link?.print === mark) {
      this.kids(s, 'same')
      return 'same' as const
    }
    const storage = s.backups.some((b) => b.stored) ? await destination(choiceOf(this.row.choice).backupStorage) : null
    const passwords = await Promise.all(s.databases.map((d) => seal(d.password)))
    await sql.begin(async (tx) => {
      const db = tx as unknown as Sql
      const [t] = await tx`select game, software, startup, images from templates where id = ${template}`
      const r = s.row
      const startup = pgText(r.startup || t.startup)
      const image = pgText(r.image || t.images?.[0]?.image || '')
      let id = s.match
      if (id) {
        const [free] = await tx`select s.id from servers s join nodes n on n.id = s.node_id where s.id = ${id} and (n.token_enc is null or exists (select 1 from ptero_takeovers t where t.node_id = n.id and t.state <> 'done' and t.servers -> (s.uuid::text) ->> 'state' is distinct from 'imperium')) for update of s`
        if (!free) throw conflict('it runs on Imperium already')
        await tx`update servers set owner_id = ${owner}, node_id = ${node}, template_id = ${template}, name = ${pgText(r.name)}, description = ${pgText(r.description)}, game = ${t.game}, software = ${t.software}, status = ${r.status}, suspended_at = case when ${r.status === 'suspended'} then coalesce(suspended_at, now()) end, memory_mib = ${r.memory}, swap_mib = ${r.swap}, disk_mib = ${r.disk},
          cpu_pct = ${r.cpu}, io_weight = ${r.io}, threads = ${r.threads}, oom_killer = ${r.oomKiller}, database_limit = ${r.databases}, backup_limit = ${r.backups}, port_limit = ${r.ports}, startup = ${startup}, image = ${image}, updated_at = now() where id = ${id}`
        await tx`update allocations set server_id = null where server_id = ${id}`
        await tx`delete from server_variables where server_id = ${id}`
        await tx`delete from server_members where server_id = ${id}`
        await tx`delete from schedules where id in (select target from ptero_links where kind = 'schedule' and parent = ${s.ref}) and server_id = ${id}`
        await tx`delete from ptero_links where kind = 'schedule' and parent = ${s.ref}`
      } else {
        const [made] = await tx`insert into servers (uuid, short_id, owner_id, node_id, template_id, name, description, game, software, status, suspended_at, memory_mib, swap_mib, disk_mib, cpu_pct, io_weight, threads, oom_killer, database_limit, backup_limit, port_limit, startup, image, installed_at, created_at)
          values (${r.uuid}::uuid, coalesce(${s.short}, substr(md5(random()::text), 1, 8)), ${owner}, ${node}, ${template}, ${pgText(r.name)}, ${pgText(r.description)}, ${t.game}, ${t.software}, ${r.status}, ${r.status === 'suspended' ? new Date() : null}, ${r.memory}, ${r.swap}, ${r.disk}, ${r.cpu}, ${r.io}, ${r.threads}, ${r.oomKiller},
            ${r.databases}, ${r.backups}, ${r.ports}, ${startup}, ${image}, ${r.installed ? (s.created ?? new Date()) : null}, ${s.created ?? new Date()}) returning id::text`
        id = made.id as string
      }
      await this.link(db, 'server', s.ref, id!, true, mark)
      if (r.external) await tx`update servers set external_id = ${pgText(r.external)} where id = ${id} and not exists (select 1 from servers where external_id = ${pgText(r.external)})`
      await tx`delete from server_mounts where server_id = ${id} and mount_id in (select target from ptero_links where kind = 'mount')`
      for (const m of s.mounts) if (this.ids.mounts.has(m)) await tx`insert into server_mounts (server_id, mount_id) values (${id}, ${this.ids.mounts.get(m)!}) on conflict do nothing`
      if (ports.length) {
        const got = await tx`update allocations set server_id = ${id} where id::text = any(${sql.array(ports, 'TEXT')}) and server_id is null returning id::text`
        if (got.length < ports.length) this.problems.add('warn', 'allocations', 'Some ports were in use already', 'Another server in Imperium holds them.', `${r.name}: ${ports.length - got.length}`)
        await tx`update servers set allocation_id = (select id from allocations where id = ${primary} and server_id = ${id}) where id = ${id}`
      }
      const vars = new Map<string, string>((await tx`select env, id::text from template_variables where template_id = ${template}`).map((v: any) => [v.env, v.id]))
      for (const v of s.values) if (vars.has(v.env)) await tx`insert into server_variables (server_id, variable_id, value) values (${id}, ${vars.get(v.env)}, ${pgText(v.value)}) on conflict (server_id, variable_id) do update set value = excluded.value`
      for (const m of s.members) {
        const who = this.ids.users.get(m.user)
        if (who && who !== owner) await tx`insert into server_members (server_id, user_id, permissions) values (${id}, ${who}, ${sql.array(m.permissions, 'TEXT')}) on conflict (server_id, user_id) do update set permissions = excluded.permissions`
      }
      const zone = choiceOf(this.row.choice).timezone
      for (const x of s.schedules) {
        const [made] = await tx`insert into schedules (server_id, name, cron, timezone, enabled, only_when_online, next_run_at) values (${id}, ${pgText(x.plan.name)}, ${x.plan.cron}, ${zone}, ${x.plan.enabled}, ${x.plan.onlyWhenOnline}, ${x.plan.enabled ? nextRun(x.plan.cron, zone, new Date()) : null}) returning id::text`
        for (const [i, st] of x.plan.steps.entries()) await tx`insert into schedule_steps (schedule_id, sort, action, payload, delay_secs, continue_on_failure) values (${made.id}, ${i}, ${st.action}, ${pgText(st.payload)}, ${st.delaySecs}, ${st.continueOnFailure})`
        await this.link(db, 'schedule', `${s.ref}:${x.id}`, made.id, true, '', s.ref)
      }
      for (const [i, d] of s.databases.entries()) {
        const host = this.ids.hosts.get(d.host)
        if (!host) continue
        const ref = `${s.ref}:${host}:${d.name}`
        const [made] = await tx`insert into server_databases (server_id, host_id, name, username, password_enc, remote) values (${id}, ${host}, ${pgText(d.name)}, ${pgText(d.username)}, ${passwords[i]!}, ${d.remote}) on conflict (host_id, name) do nothing returning id::text`
        if (made) await this.link(db, 'database', ref, made.id, true, '', s.ref)
        else await tx`update server_databases set password_enc = ${passwords[i]!}, username = ${pgText(d.username)}, remote = ${d.remote} where host_id = ${host} and name = ${d.name} and server_id = ${id}`
      }
      for (const b of s.backups) {
        const object = b.stored && storage?.bucket ? { key: `${r.uuid}/${b.uuid}.tar.gz`, bucket: storage.bucket.bucket, endpoint: storage.bucket.endpoint } : null
        if (b.stored && !object) continue
        const [made] = await tx`insert into backups (uuid, server_id, destination_id, name, ignored, locked, bytes, ok, created_at, completed_at, daemon_id, node_id, source, via, on_node, object, upload_state, stored_at, uploaded)
          values (${b.uuid}::uuid, ${id}, ${object ? storage!.id : null}, ${pgText(b.name)}, ${sql.array(b.ignored.map(pgText), 'TEXT')}, ${b.locked}, ${b.bytes}, true, ${b.created}, ${b.completed}, ${b.uuid}, ${node}, 'manual', ${object ? 'panel' : 'node'}, ${!object}, ${object ? j(object) : null}::text::jsonb, ${object ? 'stored' : null}, ${object ? b.completed : null}, ${object ? b.bytes : 0})
          on conflict (uuid) do nothing returning id::text`
        if (made) await this.link(db, 'backup', b.uuid, made.id, true, '', s.ref)
      }
    })
    this.kids(s, s.match ? 'updated' : 'created')
    return s.match ? ('updated' as const) : ('created' as const)
  }

  private kids(s: PlanServer, what: keyof Tally) {
    this.count('people', what, s.members.length)
    this.count('schedules', what, s.schedules.length)
    this.count('databases', what, s.databases.length)
    this.count('backups', what, s.backups.length)
  }

  private async activity(t: Tables) {
    const after = BigInt(this.row.activity_at)
    const servers = new Map(this.plan.servers.map((s) => [s.id, s.ref]))
    const targets = new Map<string, string>((await sql`select ref, target::text from ptero_links where kind = 'server'`).map((r: any) => [r.ref, r.target]))
    const subject = new Map<string, string>()
    for (const [log, rows] of group(t.activity_log_subjects, 'activity_log_id')) {
      const s = rows.find((r) => /(^|\\)server$/i.test(r.subject_type ?? ''))
      const id = s && targets.get(servers.get(s.subject_id ?? '') ?? '')
      if (id) subject.set(log, id)
    }
    const logs = (t.activity_logs ?? []).filter((a) => subject.has(a.id!) && BigInt(a.id!) > after && eventOf(a.event ?? ''))
    let last = after
    for (let i = 0; i < logs.length; i += 1000) {
      const part = logs.slice(i, i + 1000)
      const rows = part.map((a: Row) => {
        const props = json(a.properties)
        const extra = props && typeof props === 'object' && !Array.isArray(props) && (a.properties ?? '').length < 4000 ? props : {}
        const actor = /(^|\\)user$/i.test(a.actor_type ?? '') ? (this.ids.users.get(a.actor_id ?? '') ?? null) : null
        return { server_id: subject.get(a.id!), actor_id: actor, actor_kind: actor ? 'user' : 'system', event: eventOf(a.event!), properties: extra, ip: isIP(a.ip ?? '') ? a.ip : null, at: (when(a.timestamp) ?? new Date()).toISOString() }
      })
      for (const a of part) if (BigInt(a.id!) > last) last = BigInt(a.id!)
      await sql.begin(async (tx) => {
        await tx`insert into activity (server_id, actor_id, actor_kind, event, properties, ip, created_at)
          select x.server_id, x.actor_id, x.actor_kind, x.event, x.properties, x.ip, x.at from jsonb_to_recordset(${JSON.stringify(rows).replace(/\\u0000/g, '')}::text::jsonb) as x (server_id bigint, actor_id bigint, actor_kind text, event text, properties jsonb, ip inet, at timestamptz)`
        await tx`update ptero_imports set activity_at = ${last.toString()}::bigint where id = ${this.row.id}::uuid`
      })
      await this.beat.at({ step: 'activity', detail: '', done: i + part.length, total: logs.length, part: PARTS.indexOf('activity'), parts: PARTS.length })
      this.count('activity', 'created', part.length)
    }
  }
}

export async function planFor(r: ImportRow, tables?: Tables): Promise<{ plan: Plan; tables: Tables; now: Existing }> {
  const t = tables ?? (await loadTables(r.id))
  if (!t.servers) throw conflict('Read the old panel first.')
  const now = await existing()
  return { plan: planImport(t, await keysOf(r), choiceOf(r.choice), now), tables: t, now }
}

export async function runImport(r: ImportRow): Promise<Report> {
  const beat = new Beat(r.id, 'importing')
  await beat.at({ step: 'saving', detail: '', done: 0, total: 1, part: 0, parts: PARTS.length }, true)
  const { plan, tables, now } = await planFor(r)
  if (plan.preview.blocked) throw conflict('Something has to be fixed before the import can start. The list says what.')
  const runner = new Runner(r, plan, now, beat)
  await runner.all(tables, choiceOf(r.choice).activity)
  const here = new Set((tables.servers ?? []).map((s) => (s.uuid ?? '').toLowerCase()))
  const gone = (await sql`select s.name, l.ref from ptero_links l join servers s on s.id = l.target where l.kind = 'server' and l.import_id = ${r.id}::uuid`).filter((x: any) => !here.has(x.ref)).map((x: any) => x.name as string)
  return { groups: runner.tally, problems: [...runner.problems.list(), ...plan.problems], gone: gone.slice(0, 200) }
}
