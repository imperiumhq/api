import { readdir } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { hash, seal, token } from '../lib/crypto'
import { sql, type Sql } from '../lib/db'
import { saveTemplate, type TemplateInput } from '../lib/eggs'
import { panelUrl } from '../lib/mail'
import { sanitizeCss } from '../plugins/css'
import { validateManifest } from '../plugins/sdk/manifest'
import { pruneVersions, sha256, sri, writePackage } from '../plugins/store'
import { hashOf, idFor, playersPool } from './daemon'
import { FAKE_MARK } from './guard'
import { DEMO_EMAIL, DEMO_PASSWORD, DEMO_USERNAME } from './mode'

const HOUR = 3_600_000
const DAY = 24 * HOUR
const ago = (ms: number) => new Date(Date.now() - ms)
const fake = (what: string) => `${FAKE_MARK}${what}_${token(9)}`

type Tpl = Omit<TemplateInput, 'description' | 'author' | 'stop' | 'configFiles' | 'configStartup' | 'configLogs' | 'installImage' | 'installEntrypoint' | 'installScript' | 'fileDenylist' | 'source'> & { description: string; stop?: string }

const v = (env: string, name: string, defaultValue: string, rules = 'required|string|max:64', description = '') => ({ env, name, description, defaultValue, rules, userViewable: true, userEditable: true })

const templates: Tpl[] = [
  { game: 'minecraft', software: 'paper', name: 'Paper', description: 'Fast, stable Minecraft server that runs Bukkit plugins.', images: [{ label: 'Java 21', image: 'ghcr.io/imperiumhq/java:21' }, { label: 'Java 17', image: 'ghcr.io/imperiumhq/java:17' }], startup: 'java -Xms128M -Xmx{{SERVER_MEMORY}}M -jar {{SERVER_JARFILE}}', stop: 'stop', features: ['eula', 'java_version', 'pid_limit'], variables: [v('MINECRAFT_VERSION', 'Minecraft version', 'latest'), v('SERVER_JARFILE', 'Server jar', 'server.jar'), v('BUILD_NUMBER', 'Build', 'latest')] },
  { game: 'minecraft', software: 'fabric', name: 'Fabric', description: 'Lightweight mod loader that updates quickly.', images: [{ label: 'Java 21', image: 'ghcr.io/imperiumhq/java:21' }], startup: 'java -Xms128M -Xmx{{SERVER_MEMORY}}M -jar {{SERVER_JARFILE}}', stop: 'stop', features: ['eula', 'java_version'], variables: [v('MC_VERSION', 'Minecraft version', '1.21.1'), v('FABRIC_VERSION', 'Loader version', 'latest'), v('SERVER_JARFILE', 'Server jar', 'fabric-server.jar')] },
  { game: 'rust', software: 'oxide', name: 'Rust (Oxide)', description: 'Rust dedicated server with the Oxide plugin framework.', images: [{ label: 'Rust', image: 'ghcr.io/imperiumhq/games:rust' }], startup: './RustDedicated -batchmode +server.port {{SERVER_PORT}} +server.hostname "{{HOSTNAME}}" +server.maxplayers {{MAX_PLAYERS}} +server.worldsize {{WORLD_SIZE}}', stop: 'quit', features: ['steam'], variables: [v('HOSTNAME', 'Server name', 'A Rust server'), v('MAX_PLAYERS', 'Max players', '100', 'required|integer|max:500'), v('WORLD_SIZE', 'World size', '4250', 'required|integer|min:1000|max:6000'), v('WORLD_SEED', 'World seed', '12345', 'required|integer')] },
  { game: 'rust', software: 'rust-vanilla', name: 'Rust (Vanilla)', description: 'Unmodded Rust, listed as vanilla.', images: [{ label: 'Rust', image: 'ghcr.io/imperiumhq/games:rust' }], startup: './RustDedicated -batchmode +server.port {{SERVER_PORT}} +server.hostname "{{HOSTNAME}}"', stop: 'quit', features: ['steam'], variables: [v('HOSTNAME', 'Server name', 'A Rust server'), v('WORLD_SIZE', 'World size', '3500', 'required|integer|min:1000|max:6000')] },
  { game: 'fivem', software: 'txadmin', name: 'FiveM (txAdmin)', description: 'FXServer with txAdmin and recipes.', images: [{ label: 'FXServer', image: 'ghcr.io/imperiumhq/games:fivem' }], startup: './run.sh +exec server.cfg +set serverProfile default +set txAdminPort {{TXADMIN_PORT}}', stop: 'quit', features: ['cfx'], variables: [v('FIVEM_VERSION', 'Build', 'recommended'), v('TXADMIN_PORT', 'txAdmin port', '40120', 'required|integer'), v('MAX_PLAYERS', 'Max players', '48', 'required|integer|max:2048')] },
  { game: 'gmod', software: 'srcds', name: "Garry's Mod", description: 'Sandbox dedicated server.', images: [{ label: 'Source', image: 'ghcr.io/imperiumhq/games:source' }], startup: './srcds_run -game garrysmod -console -port {{SERVER_PORT}} +map {{SRCDS_MAP}} +gamemode {{GAMEMODE}} +maxplayers {{MAX_PLAYERS}}', stop: 'quit', features: ['steam', 'workshop'], variables: [v('SRCDS_MAP', 'Map', 'gm_construct'), v('GAMEMODE', 'Gamemode', 'sandbox'), v('MAX_PLAYERS', 'Max players', '32', 'required|integer|max:128')] },
  { game: 'gmod', software: 'darkrp', name: 'DarkRP', description: 'The classic role-play gamemode.', images: [{ label: 'Source', image: 'ghcr.io/imperiumhq/games:source' }], startup: './srcds_run -game garrysmod -console +map rp_downtown_v4c_v2 +gamemode darkrp +maxplayers {{MAX_PLAYERS}}', stop: 'quit', features: ['steam', 'workshop'], variables: [v('MAX_PLAYERS', 'Max players', '48', 'required|integer|max:128')] },
  { game: 'gmod', software: 'ttt', name: 'Trouble in Terrorist Town', description: 'Find the traitors before they find you.', images: [{ label: 'Source', image: 'ghcr.io/imperiumhq/games:source' }], startup: './srcds_run -game garrysmod -console +map ttt_minecraft_b5 +gamemode terrortown +maxplayers {{MAX_PLAYERS}}', stop: 'quit', features: ['steam', 'workshop'], variables: [v('MAX_PLAYERS', 'Max players', '24', 'required|integer|max:64')] },
]

type ServerSeed = { name: string; software: string; game: string; version: string; node: string; memory: number; disk: number; slots: number; owner: string; offline?: boolean; description: string; folder?: string; pinned?: boolean; tags?: string[] }

const servers: ServerSeed[] = [
  { name: 'Survival SMP', game: 'minecraft', software: 'paper', version: '1.21.4', node: 'fsn-1', memory: 8192, disk: 40960, slots: 40, owner: 'demo', description: 'The main survival world. Season 6.', folder: 'Minecraft', pinned: true, tags: ['main', 'public'] },
  { name: 'Creative Build', game: 'minecraft', software: 'paper', version: '1.21.4', node: 'fsn-1', memory: 6144, disk: 20480, slots: 20, owner: 'demo', offline: true, description: 'Plot world for builders.', folder: 'Minecraft', tags: ['staff'] },
  { name: 'Skyblock Network', game: 'minecraft', software: 'paper', version: '1.20.6', node: 'fsn-2', memory: 10240, disk: 30720, slots: 60, owner: 'demo', description: 'Islands, minions and a weekly leaderboard.', folder: 'Minecraft', tags: ['public'] },
  { name: 'Modded Fabric', game: 'minecraft', software: 'fabric', version: '1.21.1', node: 'ash-1', memory: 12288, disk: 51200, slots: 20, owner: 'alex', description: 'Create, Sodium and friends.', tags: ['modded'] },
  { name: 'Rust Main 2x', game: 'rust', software: 'oxide', version: 'Release', node: 'ash-1', memory: 16384, disk: 61440, slots: 150, owner: 'demo', description: '2x gather, weekly wipes on Thursday.', folder: 'Rust', pinned: true, tags: ['public'] },
  { name: 'Rust Vanilla Monthly', game: 'rust', software: 'rust-vanilla', version: 'Release', node: 'fsn-2', memory: 12288, disk: 51200, slots: 100, owner: 'demo', description: 'Vanilla rules, monthly forced wipe.', folder: 'Rust' },
  { name: 'Los Santos RP', game: 'fivem', software: 'txadmin', version: 'Recommended', node: 'ash-1', memory: 8192, disk: 40960, slots: 64, owner: 'demo', description: 'Serious role-play on Qbox.', folder: 'Roleplay', tags: ['whitelist'] },
  { name: 'Vice RP Dev', game: 'fivem', software: 'txadmin', version: 'Latest', node: 'fsn-2', memory: 4096, disk: 20480, slots: 32, owner: 'priya', offline: true, description: 'Staging server for new scripts.', folder: 'Roleplay', tags: ['dev'] },
  { name: 'TTT Classic', game: 'gmod', software: 'ttt', version: 'Public', node: 'sgp-1', memory: 4096, disk: 20480, slots: 24, owner: 'demo', description: 'Classic TTT map rotation.' },
  { name: 'DarkRP City', game: 'gmod', software: 'darkrp', version: 'Public', node: 'sgp-1', memory: 6144, disk: 30720, slots: 48, owner: 'marco', description: 'Downtown DarkRP with custom jobs.' },
  { name: 'Prop Hunt', game: 'gmod', software: 'srcds', version: 'Public', node: 'sgp-1', memory: 3072, disk: 15360, slots: 16, owner: 'demo', offline: true, description: 'Hide as a barrel, win as a barrel.' },
  { name: 'Lobby Hub', game: 'minecraft', software: 'paper', version: '1.21.4', node: 'fsn-1', memory: 2048, disk: 10240, slots: 100, owner: 'demo', description: 'Hub that links the network together.', folder: 'Minecraft' },
]

const people = [
  { username: 'alex', name: 'Alex Rivera', role: 'Support' },
  { username: 'priya', name: 'Priya Shah', role: 'Infrastructure' },
  { username: 'marco', name: 'Marco Bianchi', role: null },
  { username: 'jun', name: 'Jun Watanabe', role: 'Auditors' },
  { username: 'sofia', name: 'Sofia Lindqvist', role: null },
  { username: 'liam', name: 'Liam O\'Connor', role: null },
  { username: 'noor', name: 'Noor Haddad', role: null, suspended: 'Chargeback on the hosting invoice.' },
]

export async function ipTriggers(db: Sql = sql) {
  await db.unsafe(`
    create or replace function demo_drop_ip() returns trigger language plpgsql as $$
    begin
      if coalesce(current_setting('imperium.demo_seed', true), '') <> 'on' then
        new.ip := null;
        if tg_table_name = 'sessions' then new.user_agent := ''; new.city := ''; end if;
      end if;
      return new;
    end $$;
    drop trigger if exists demo_drop_ip on sessions;
    drop trigger if exists demo_drop_ip on activity;
    drop trigger if exists demo_drop_ip on audit_log;
    create trigger demo_drop_ip before insert or update on sessions for each row execute function demo_drop_ip();
    create trigger demo_drop_ip before insert or update on activity for each row execute function demo_drop_ip();
    create trigger demo_drop_ip before insert or update on audit_log for each row execute function demo_drop_ip();
  `)
}

const pluginDir = join(import.meta.dir, '../../scripts/demo/plugins')

async function walk(dir: string): Promise<string[]> {
  const out: string[] = []
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, e.name)
    if (e.isDirectory()) out.push(...(await walk(full)))
    else out.push(full)
  }
  return out
}

async function installPlugin(db: Sql, id: string, userId: string, enabled: boolean) {
  const root = join(pluginDir, id)
  const files = new Map<string, Uint8Array>()
  for (const f of (await walk(root)).sort()) files.set(relative(root, f), await Bun.file(f).bytes())
  const r = validateManifest(JSON.parse(new TextDecoder().decode(files.get('imperium.json')!)), { files: files.keys() })
  if (!r.ok) throw new Error(`${id}: ${r.problems.map((p) => p.message).join(' ')}`)
  const m = r.manifest
  if (m.kind === 'theme' && m.css) files.set(m.css, new TextEncoder().encode(sanitizeCss(new TextDecoder().decode(files.get(m.css)!), m.css, new Set(files.keys()))))
  const original = new TextEncoder().encode(JSON.stringify([...files].map(([k, b]) => [k, Buffer.from(b).toString('base64')])))
  const pkg = sha256(original)
  const infos = Object.fromEntries([...files].map(([k, b]) => [k, { size: b.length, sri: sri(b) }]))
  await writePackage(m.id, pkg, files, original)
  await pruneVersions(m.id, pkg)
  const granted = m.kind === 'plugin' ? m.permissions : []
  await db`insert into plugins (id, version, kind, manifest, files, package_hash, signature, verified_at, installed_by, enabled, enabled_by, enabled_at, granted, installed_at)
    values (${m.id}, ${m.version}, ${m.kind}, ${m}, ${infos}, ${pkg}, 'unverified', now(), ${userId}, ${enabled}, ${enabled ? userId : null}, ${enabled ? new Date() : null}, ${granted}, ${ago(5 * DAY)})`
}

export async function seedDemo(db: Sql = sql) {
  await db`select set_config('imperium.demo_seed', 'on', false)`
  const [demo] = await db`insert into users (username, email, name, password_hash, admin, email_verified_at, created_at, time_zone) values (${DEMO_USERNAME}, ${DEMO_EMAIL}, 'Demo Admin', ${await Bun.password.hash(DEMO_PASSWORD)}, true, now(), ${ago(90 * DAY)}, 'UTC') returning id::text`
  const roles: Record<string, string> = {}
  for (const [name, description, perms] of [
    ['Support', 'Helps customers with their servers.', ['admin.overview', 'admin.users', 'admin.servers']],
    ['Infrastructure', 'Runs nodes, templates and storage.', ['admin.overview', 'admin.nodes', 'admin.templates', 'admin.resources']],
    ['Auditors', 'Read the audit log.', ['admin.overview', 'admin.audit']],
  ] as const) {
    const [r] = await db`insert into admin_roles (name, description, permissions) values (${name}, ${description}, ${perms as unknown as string[]}) returning id::text`
    roles[name] = r.id
  }
  const users: Record<string, string> = { demo: demo.id }
  for (const [k, p] of people.entries()) {
    const [u] = await db`insert into users (username, email, name, admin, email_verified_at, admin_role_id, suspended_at, suspended_reason, created_at)
      values (${p.username}, ${`${p.username}@example.com`}, ${p.name}, false, now(), ${p.role ? roles[p.role] : null}, ${p.suspended ? ago(3 * DAY) : null}, ${p.suspended ?? null}, ${ago((80 - k * 9) * DAY)}) returning id::text`
    users[p.username] = u.id
  }

  const locs: Record<string, string> = {}
  for (const [short, name, country] of [['fsn', 'Falkenstein', 'DE'], ['ash', 'Ashburn', 'US'], ['sgp', 'Singapore', 'SG']]) {
    const [l] = await db`insert into locations (short, name, country) values (${short}, ${name}, ${country}) returning id::text`
    locs[short] = l.id
  }
  const daemonUrl = (process.env.DEMO_DAEMON_URL || `${panelUrl()}/demo-daemon`).replace(/\/+$/, '')
  const nodes: Record<string, string> = {}
  const nodeIps: Record<string, string> = {}
  for (const [name, loc, ip, mem, disk, threads] of [
    ['fsn-1', 'fsn', '203.0.113.10', 131072, 2048000, 32],
    ['fsn-2', 'fsn', '203.0.113.11', 65536, 1024000, 16],
    ['ash-1', 'ash', '198.51.100.20', 131072, 2048000, 32],
    ['sgp-1', 'sgp', '192.0.2.30', 65536, 1024000, 16],
  ] as const) {
    const [n] = await db`insert into nodes (location_id, name, fqdn, memory_mib, disk_mib, cpu_threads, daemon_version, api_url, token_enc, last_seen_at, facts, created_at)
      values (${locs[loc]}, ${name}, ${`${name}.nodes.example.net`}, ${mem}, ${disk}, ${threads}, '1.0.0', ${daemonUrl}, ${await seal(fake('node_token'))}, now(), ${{ os: 'Ubuntu 24.04 LTS', kernel: '6.8.0-51-generic', cpu: threads === 32 ? 'AMD EPYC 9354P' : 'AMD Ryzen 9 7950X', docker: '28.1.1' }}, ${ago(60 * DAY)}) returning id::text`
    nodes[name] = n.id
    nodeIps[name] = ip
    for (const [from, count] of [[25565, 12], [28015, 6], [30120, 6], [27015, 6]] as const) {
      for (let p = from; p < from + count; p++) await db`insert into allocations (node_id, ip, port, alias) values (${n.id}, ${ip}, ${p}, ${`${name}.play.example.net`})`
    }
  }

  const tpl: Record<string, string> = {}
  for (const t of templates) {
    const input: TemplateInput = { ...t, author: 'imperium@imperiumpanel.com', stop: t.stop ?? 'stop', configFiles: {}, configStartup: {}, configLogs: {}, installImage: 'ghcr.io/imperiumhq/installers:debian', installEntrypoint: 'bash', installScript: '#!/bin/bash\necho "installing"\n', fileDenylist: [], source: null }
    tpl[`${t.game}/${t.software}`] = await saveTemplate(db, input)
  }

  const firstPort: Record<string, number> = { minecraft: 25565, rust: 28015, fivem: 30120, gmod: 27015 }
  const created: { id: string; uuid: string; short: string; seed: ServerSeed }[] = []
  const folders: Record<string, string> = {}
  for (const [i, s] of servers.entries()) {
    const tid = tpl[`${s.game}/${s.software}`]!
    const [t] = await db`select startup, images from templates where id = ${tid}`
    const [alloc] = await db`select id::text from allocations where node_id = ${nodes[s.node]} and server_id is null and port >= ${firstPort[s.game]} order by port limit 1`
    const [row] = await db`insert into servers (short_id, owner_id, node_id, template_id, allocation_id, name, description, game, software, version, memory_mib, disk_mib, cpu_pct, slots, database_limit, backup_limit, port_limit, startup, image, installed_at, created_at)
      values (${hashOf(`demo:${s.name}`).toString(16).padStart(8, '0')}, ${users[s.owner]}, ${nodes[s.node]}, ${tid}, ${alloc.id}, ${s.name}, ${s.description}, ${s.game}, ${s.software}, ${s.version}, ${s.memory}, ${s.disk}, ${s.memory >= 8192 ? 400 : 200}, ${s.slots}, 2, 10, 3, ${t.startup}, ${(t.images as { image: string }[])[0]!.image}, ${ago((50 - i * 3) * DAY)}, ${ago((50 - i * 3) * DAY)})
      returning id::text, uuid::text, short_id`
    await db`update allocations set server_id = ${row.id} where id = ${alloc.id}`
    for (const tv of await db`select id::text, env, default_value from template_variables where template_id = ${tid}`) {
      const value = tv.env === 'HOSTNAME' ? s.name : tv.env === 'MAX_PLAYERS' ? String(s.slots) : tv.env === 'MINECRAFT_VERSION' ? s.version : tv.default_value
      await db`insert into server_variables (server_id, variable_id, value) values (${row.id}, ${tv.id}, ${value})`
    }
    if (s.folder && !folders[s.folder]) {
      const [f] = await db`insert into folders (user_id, name, sort) values (${demo.id}, ${s.folder}, ${Object.keys(folders).length}) returning id::text`
      folders[s.folder] = f.id
    }
    await db`insert into server_places (user_id, server_id, folder_id, tags, pinned) values (${demo.id}, ${row.id}, ${s.folder ? folders[s.folder] : null}, ${s.tags ?? []}, ${!!s.pinned})`
    created.push({ id: row.id, uuid: row.uuid, short: row.short_id, seed: s })
  }
  await db`insert into panel_settings (key, value) values ('demo.offline', ${servers.filter((s) => s.offline).map((s) => s.name)})`

  const byName = (n: string) => created.find((c) => c.seed.name === n)!
  const memberPerms = ['console.read', 'console.send', 'power.start', 'power.restart', 'players.read', 'players.kick', 'players.message', 'players.notes', 'backups.read', 'schedules.read', 'activity.read', 'files.read', 'files.read-content']
  for (const [server, who, perms] of [
    ['Survival SMP', 'alex', memberPerms],
    ['Survival SMP', 'sofia', ['console.read', 'players.read', 'players.notes', 'activity.read']],
    ['Rust Main 2x', 'liam', memberPerms],
    ['Los Santos RP', 'priya', [...memberPerms, 'players.ban', 'files.write']],
    ['Modded Fabric', 'demo', memberPerms],
    ['DarkRP City', 'demo', memberPerms],
  ] as const) {
    await db`insert into server_members (server_id, user_id, permissions, created_at) values (${byName(server).id}, ${users[who]}, ${perms as unknown as string[]}, ${ago(20 * DAY)})`
  }

  for (const c of created) {
    const s = c.seed
    const pool = playersPool(s.game)
    const pids: string[] = []
    for (const [k, name] of pool.entries()) {
      const gid = idFor(s.game, name, k)
      const ids = s.game === 'minecraft' ? { uuid: gid } : s.game === 'fivem' ? { license: gid.replace('license:', ''), discord: String(100000000000000000n + BigInt(k * 7919)) } : { steam: gid }
      const [p] = await db`insert into game_players (server_id, game_id, name, identifiers, first_seen, last_seen, playtime_secs, watched)
        values (${c.id}, ${gid}, ${name}, ${ids}, ${ago((30 - k) * DAY)}, ${ago(k * 2 * HOUR)}, ${3600 * (5 + ((k * 37) % 140))}, ${k === 4})
        returning id::text`
      pids.push(p.id)
    }
    await db`insert into game_bans (server_id, player_id, identifier, name, reason, by_user, created_at, expires_at)
      values (${c.id}, ${pids[8]}, ${idFor(s.game, pool[8]!, 8)}, ${pool[8]}, 'Griefing spawn after two warnings.', ${demo.id}, ${ago(2 * DAY)}, null)`
    await db`insert into game_bans (server_id, player_id, identifier, name, reason, by_user, created_at, expires_at)
      values (${c.id}, ${pids[9]}, ${idFor(s.game, pool[9]!, 9)}, ${pool[9]}, 'Spamming chat.', ${users.alex}, ${ago(10 * HOUR)}, ${new Date(Date.now() + 2 * DAY)})`
    await db`insert into game_player_notes (server_id, player_id, kind, body, by_user, created_at) values
      (${c.id}, ${pids[4]}, 'watch', 'Reported for x-ray twice this week. Keep an eye on ore counts.', ${users.alex}, ${ago(26 * HOUR)}),
      (${c.id}, ${pids[1]}, 'note', 'Runs the weekly build contest. Trusted.', ${demo.id}, ${ago(4 * DAY)}),
      (${c.id}, ${pids[8]}, 'warning', 'Second warning for breaking builds at spawn.', ${demo.id}, ${ago(2 * DAY + HOUR)})`
    for (const [k, [action, reason, pk]] of ([['warn', 'Breaking builds at spawn', 8], ['kick', 'AFK in the arena', 6], ['ban', 'Griefing spawn after two warnings.', 8], ['message', 'Welcome back!', 1], ['mute', 'Spamming chat', 9]] as const).entries()) {
      await db`insert into game_actions (server_id, player_id, action, by_user, reason, created_at) values (${c.id}, ${pids[pk]}, ${action}, ${demo.id}, ${reason}, ${ago((k + 1) * 9 * HOUR)})`
    }
    await db`insert into broadcasts (server_id, message, every_mins, enabled) values
      (${c.id}, ${s.game === 'rust' ? 'Wipe is Thursday at 19:00 UTC. Join the Discord for raid alerts.' : 'Vote for us daily to get a crate key.'}, 30, true),
      (${c.id}, 'Read the rules with /rules. Be kind.', 60, true)`

    for (let k = 0; k < 5; k++) {
      const failed = k === 3 && s.game === 'rust'
      await db`insert into backups (server_id, name, locked, checksum, bytes, ok, error, created_at, completed_at, daemon_id)
        values (${c.id}, ${k === 0 ? 'Before 1.21.4 update' : `Nightly ${new Date(Date.now() - k * DAY).toISOString().slice(0, 10)}`}, ${k === 0}, ${failed ? null : `sha256:${hash(`${c.uuid}${k}`)}`}, ${failed ? null : Math.round(s.disk * 1048576 * (0.12 + k * 0.01))}, ${!failed}, ${failed ? 'The node ran out of disk while compressing.' : null}, ${ago(k * DAY + 4 * HOUR)}, ${ago(k * DAY + 4 * HOUR - 5 * 60_000)}, ${crypto.randomUUID()})`
    }

    const schedules: [string, string, boolean, [string, string, number][]][] = [
      ['Nightly restart', '0 4 * * *', true, [['announce', 'Restarting in 5 minutes.', 0], ['wait', '300', 0], ['power', 'restart', 0]]],
      ['Nightly backup', '30 3 * * *', true, [['backup', '', 0]]],
    ]
    if (s.game === 'minecraft') schedules.push(['Save the world', '*/15 * * * *', true, [['command', 'save-all', 0]]])
    if (s.game === 'rust') schedules.push(['Weekly wipe', '0 19 * * 4', false, [['announce', 'Wipe in 10 minutes!', 0], ['wait', '600', 0], ['power', 'stop', 0]]])
    for (const [name, cron, enabled, steps] of schedules) {
      const [sc] = await db`insert into schedules (server_id, name, cron, timezone, enabled, last_run_at, next_run_at, daemon_id) values (${c.id}, ${name}, ${cron}, 'UTC', ${enabled}, ${ago(20 * HOUR)}, ${enabled ? new Date(Date.now() + 4 * HOUR) : null}, ${crypto.randomUUID()}) returning id::text`
      for (const [k, [action, payload, delay]] of steps.entries()) await db`insert into schedule_steps (schedule_id, sort, action, payload, delay_secs) values (${sc.id}, ${k}, ${action}, ${payload}, ${delay})`
    }

    const events: [string, string, string, string | null][] = [
      ['server.power.start', '', 'demo', '198.51.100.7'],
      ['server.console.command', s.game === 'minecraft' ? 'whitelist add pixelfox' : 'status', 'demo', '198.51.100.7'],
      ['file.write', s.game === 'minecraft' ? '/server.properties' : '/server.cfg', 'alex', '203.0.113.54'],
      ['backup.create', 'Before 1.21.4 update', 'demo', '198.51.100.7'],
      ['player.ban', pool[8]!, 'demo', '198.51.100.7'],
      ['schedule.run', 'Nightly restart', 'schedule', null],
      ['server.power.restart', '', 'schedule', null],
      ['settings.rename', s.name, 'demo', '198.51.100.7'],
      ['player.kick', pool[6]!, 'alex', '203.0.113.54'],
      ['startup.variable', 'MAX_PLAYERS', 'demo', '198.51.100.7'],
    ]
    for (const [k, [event, subject, who, ip]] of events.entries()) {
      const kind = who === 'schedule' ? 'schedule' : 'user'
      await db`insert into activity (server_id, actor_id, actor_kind, event, subject, ip, created_at) values (${c.id}, ${kind === 'user' ? users[who] : null}, ${kind}, ${event}, ${subject}, ${ip}, ${ago((k + 1) * 5 * HOUR)})`
    }

    if (!s.offline) {
      await db`insert into usage_samples (server_id, at, cpu_pct, cpu_peak, mem_mib, disk_mib, rx_bytes, tx_bytes, players)
        select ${c.id}, g, x.cpu, x.cpu * 1.3, x.mem, ${Math.round(s.disk * 0.2)}, (extract(epoch from g)::bigint % 100000) * 900, (extract(epoch from g)::bigint % 100000) * 1500, x.players
        from generate_series(date_trunc('minute', now()) - interval '7 days', date_trunc('minute', now()) - interval '1 minute', interval '10 minutes') g,
        lateral (select greatest(2, 22 + 14 * sin(extract(epoch from g) / 5400 + ${created.indexOf(c)}) + 9 * sin(extract(epoch from g) / 900))::real as cpu,
          round(${s.memory} * (0.5 + 0.12 * sin(extract(epoch from g) / 20000 + ${created.indexOf(c)})))::int as mem,
          greatest(0, round(${Math.min(s.slots, pool.length)} * (0.4 + 0.35 * sin(extract(epoch from g) / 43200 * 3.14159 + ${created.indexOf(c)}))))::int as players) x
        on conflict do nothing`
    }
  }

  const smp = byName('Survival SMP')
  const fabric = byName('Modded Fabric')
  const rust = byName('Rust Main 2x')
  const rp = byName('Los Santos RP')
  const ttt = byName('TTT Classic')

  const oom = ['[14:02:11 WARN]: Can\'t keep up! Is the server overloaded? Running 5012ms or 100 ticks behind', '[14:02:40 ERROR]: Encountered an unexpected exception', 'java.lang.OutOfMemoryError: Java heap space', '\tat net.minecraft.world.level.chunk.LevelChunk.<init>(LevelChunk.java:142)', '\tat com.simibubi.create.content.trains.entity.Carriage.tick(Carriage.java:318)']
  await db`insert into crash_reports (server_id, file, exception, diagnoses, log, reason, exit_code, oom_killed, created_at) values
    (${fabric.id}, ${String(Math.floor((Date.now() - 30 * HOUR) / 1000))}, 'java.lang.OutOfMemoryError: Java heap space', ${[{ code: 'out_of_memory', title: 'The server ran out of memory', advice: 'Give the server more memory, lower the view distance, or remove plugins and mods that use a lot of memory.' }]}, ${oom.join('\n')}, 'Out of memory', 137, true, ${ago(30 * HOUR)})`

  for (const [server, kind, source, project, name, version, path] of [
    [smp, 'plugin', 'hangar', 'EssentialsX', 'EssentialsX', '2.21.0', 'plugins/EssentialsX.jar'],
    [smp, 'plugin', 'modrinth', 'luckperms', 'LuckPerms', '5.4.150', 'plugins/LuckPerms.jar'],
    [smp, 'plugin', 'modrinth', 'worldedit', 'WorldEdit', '7.3.10', 'plugins/WorldEdit.jar'],
    [smp, 'plugin', 'modrinth', 'coreprotect', 'CoreProtect', '22.4', 'plugins/CoreProtect.jar'],
    [fabric, 'mod', 'modrinth', 'create-fabric', 'Create', '0.5.1', 'mods/create.jar'],
    [fabric, 'mod', 'modrinth', 'sodium', 'Sodium', '0.6.5', 'mods/sodium.jar'],
    [fabric, 'mod', 'modrinth', 'lithium', 'Lithium', '0.14.3', 'mods/lithium.jar'],
    [rust, 'plugin', 'umod', 'kits', 'Kits', '4.4.6', 'oxide/plugins/Kits.cs'],
    [rust, 'plugin', 'umod', 'remover-tool', 'Remover Tool', '4.3.42', 'oxide/plugins/RemoverTool.cs'],
    [rust, 'plugin', 'umod', 'better-chat', 'Better Chat', '5.2.14', 'oxide/plugins/BetterChat.cs'],
    [ttt, 'workshop', 'steam', '160250458', 'Wiremod', '', 'garrysmod/addons/wiremod'],
    [ttt, 'workshop', 'steam', '2811958911', 'TTT Minecraft B5', '', 'garrysmod/addons/ttt_minecraft_b5'],
  ] as const) {
    await db`insert into content_installs (server_id, kind, source, project_id, name, version_name, path, installed_by, installed_at) values (${server.id}, ${kind}, ${source}, ${project}, ${name}, ${version}, ${path}, ${users.demo}, ${ago(12 * DAY)})`
  }

  await db`insert into map_places (server_id, world, name, x, z, kind) values
    (${rust.id}, 'procedural', 'Outpost', 1210, -340, 'monument'), (${rust.id}, 'procedural', 'Launch Site', -1450, 980, 'monument'), (${rust.id}, 'procedural', 'Clan base', 420, 1630, 'base'),
    (${smp.id}, 'overworld', 'Spawn', 0, 0, 'place'), (${smp.id}, 'overworld', 'Market', 240, -180, 'place')`

  const [mysql] = await db`insert into database_hosts (name, host, port, username, password_enc, node_id, max_databases) values ('MySQL fsn', 'db.fsn.example.net', 3306, 'imperium', ${await seal(fake('db_host'))}, ${nodes['fsn-1']}, 200) returning id::text`
  await db`insert into server_databases (server_id, host_id, name, username, password_enc, remote, state) values (${smp.id}, ${mysql.id}, ${`s${smp.short}_luckperms`}, ${`u${smp.short}_lp`}, ${await seal(fake('db'))}, '%', 'ready')`
  await db`insert into server_databases (server_id, host_id, name, username, password_enc, remote, state) values (${rp.id}, ${mysql.id}, ${`s${rp.short}_qbox`}, ${`u${rp.short}_qb`}, ${await seal(fake('db'))}, '%', 'ready')`
  await db`insert into backup_destinations (name, kind, config_enc, is_default) values ('Local disk', 'local', null, true), ('Backblaze B2', 'b2', ${await seal(JSON.stringify({ bucket: 'imperium-backups', keyId: fake('b2_key_id'), key: fake('b2_key') }))}, false)`
  const [mount] = await db`insert into mounts (name, source, target, read_only, user_mountable, description) values ('Shared maps', '/srv/shared/maps', '/maps', true, true, 'Custom maps shared by every Rust server.') returning id::text`
  await db`insert into mount_nodes (mount_id, node_id) values (${mount.id}, ${nodes['ash-1']}), (${mount.id}, ${nodes['fsn-2']})`
  await db`insert into server_secrets (server_id, key, value_enc) values (${rust.id}, 'rcon_password', ${await seal(fake('rcon'))}), (${rp.id}, 'cfx_license', ${await seal(fake('cfx'))})`
  await db`insert into subdomains (server_id, name, zone, records) values (${smp.id}, 'smp', 'play.example.net', '[]')`
  await db`insert into custom_domains (server_id, domain, kind, port, status, verified_at, cert_expires_at) values (${smp.id}, 'mc.example.org', 'game', 25565, 'active', ${ago(9 * DAY)}, null)`
  const [repo] = await db`insert into git_repos (server_id, name, repository, branch, target_dir, auto_deploy, after, webhook_secret_enc, token_enc) values (${rp.id}, 'Resources', 'https://github.com/example/los-santos-resources', 'main', '/resources/[custom]', true, 'restart', ${await seal(fake('webhook'))}, ${await seal(fake('github_token'))}) returning id::text`
  for (const [k, [sha, msg, who]] of ([['4f9c2a1', 'Add the impound lot', 'priya'], ['b81e07d', 'Fix the bank heist timer', 'liam'], ['e02d5c3', 'Raise vehicle stock limits', 'priya']] as const).entries()) {
    await db`insert into git_deploys (repo_id, commit_sha, message, trigger, author, status, started_at, finished_at) values (${repo.id}, ${sha}, ${msg}, 'push', ${who}, 'success', ${ago((k + 1) * 30 * HOUR)}, ${ago((k + 1) * 30 * HOUR - 40_000)})`
  }
  await db`insert into import_profiles (server_id, name, protocol, host, port, username, path, secret_enc) values (${smp.id}, 'Old host', 'sftp', 'sftp.oldhost.example.com', 2022, 'smp.4f2a', '/', ${await seal(fake('sftp'))})`

  for (const [kind, title, body, server, read, when] of [
    ['crash', 'Modded Fabric crashed', 'The server ran out of memory and was restarted.', fabric.id, false, 30 * HOUR],
    ['backup', 'Backup failed on Rust Main 2x', 'The node ran out of disk while compressing.', rust.id, false, 3 * DAY],
    ['login', 'New sign-in', 'Someone signed in to your account from a new browser.', null, true, 2 * DAY],
    ['plugin', 'Player notes was installed', 'Acme Player notes 1.2.0 is on.', null, true, 5 * DAY],
    ['update', 'Paper 1.21.4 build 232 is out', 'Survival SMP can update the next time it restarts.', smp.id, false, 8 * HOUR],
  ] as const) {
    await db`insert into notifications (user_id, server_id, kind, title, body, read_at, created_at) values (${demo.id}, ${server}, ${kind}, ${title}, ${body}, ${read ? ago(when - HOUR) : null}, ${ago(when)})`
  }
  await db`insert into api_keys (user_id, name, prefix, secret_hash, scopes, created_at, used_at) values (${demo.id}, 'CI deploys', ${`imp_${token(6)}`}, ${hash(fake('api_key'))}, ${['console.read', 'power.restart']}, ${ago(40 * DAY)}, ${ago(6 * HOUR)})`
  await db`insert into ssh_keys (user_id, name, fingerprint, public_key, created_at) values (${demo.id}, 'Laptop', 'SHA256:q8m0wXbS1Yt1jW3vB9mF4xS7rLwV2aQeN5cK8uZ0pHs', 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDemoKeyNotRealDemoKeyNotRealDemoKeyNotReal demo@laptop', ${ago(30 * DAY)})`

  for (const [k, [action, target, who, ip]] of ([
    ['users.update', 'noor', 'demo', '198.51.100.7'],
    ['nodes.create', 'sgp-1', 'priya', '203.0.113.88'],
    ['templates.update', 'Paper', 'priya', '203.0.113.88'],
    ['settings.update', 'mail', 'demo', '198.51.100.7'],
    ['roles.create', 'Auditors', 'demo', '198.51.100.7'],
    ['plugins.install', 'acme.player-notes', 'demo', '198.51.100.7'],
    ['servers.suspend', 'Old Factions', 'alex', '203.0.113.54'],
  ] as const).entries()) {
    await db`insert into audit_log (actor_id, action, target, ip, created_at) values (${users[who]}, ${action}, ${target}, ${ip}, ${ago((k + 1) * 11 * HOUR)})`
  }

  const settings: Record<string, unknown> = {
    general: { name: 'Imperium Demo', url: panelUrl() },
    registration: 'off',
    creation: 'admins',
    mail: { provider: 'smtp', from: 'Imperium Demo <panel@example.net>', replyTo: '', host: 'smtp.example.net', port: 587, user: 'panel@example.net', secure: 'starttls', password_enc: Buffer.from(await seal(fake('smtp'))).toString('base64') },
  }
  for (const [key, value] of Object.entries(settings)) await db`insert into panel_settings (key, value, updated_by) values (${key}, ${value as never}, ${demo.id}) on conflict (key) do update set value = excluded.value`

  await installPlugin(db, 'acme.player-notes', demo.id, true)
  await installPlugin(db, 'acme.midnight', demo.id, true)
  await db`insert into plugin_kv (plugin_id, user_id, key, value) values ('acme.player-notes', null, ${`notes:${smp.short}`}, ${[
    { id: 2, server: smp.short, player: 'mossy_mira', body: 'Won the November build contest. Give the trophy on Friday.', author: 'alex', at: ago(20 * HOUR).toISOString() },
    { id: 1, server: smp.short, player: 'lavalamp42', body: 'Asked about a refund for the lost elytra. Restored from backup.', author: 'demo', at: ago(3 * DAY).toISOString() },
  ]})`
  await db`select set_config('imperium.demo_seed', 'off', false)`
  return { demo: demo.id, servers: created.length }
}

export async function resetDemo(db: Sql = sql) {
  return db.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(424242)`
    const kept = await tx`select s.id, s.two_factor_ok, s.created_at, s.seen_at, s.expires_at, s.remember from sessions s join users u on u.id = s.user_id where u.username = ${DEMO_USERNAME} and s.expires_at > now()`
    const tables = (await tx`select tablename from pg_tables where schemaname = 'public' and tablename <> 'schema_migrations'`).map((r: { tablename: string }) => `"${r.tablename}"`)
    await tx.unsafe(`truncate ${tables.join(', ')} restart identity cascade`)
    await ipTriggers(tx)
    const out = await seedDemo(tx)
    for (const s of kept) await tx`insert into sessions (id, user_id, two_factor_ok, created_at, seen_at, expires_at, remember) values (${s.id}, ${out.demo}, ${s.two_factor_ok}, ${s.created_at}, ${s.seen_at}, ${s.expires_at}, ${s.remember})`
    await tx`insert into panel_settings (key, value) values ('demo.reset_at', ${{ at: new Date().toISOString() }})`
    return { ...out, sessions: kept.length }
  })
}
