import type { Daemon, Method } from '../daemon/client'
import { sql } from '../lib/db'
import { ApiError } from '../lib/http'

export type Power = 'offline' | 'starting' | 'running' | 'stopping'
export type Event = { event: string; args: unknown[] }

type Info = { id: string; name: string; game: string; software: string; version: string; memory: number; disk: number; slots: number }
type State = { uuid: string; info: Info; power: Power; since: number; lines: string[]; files: Map<string, string>; listeners: Set<(e: Event) => void>; timers: ReturnType<typeof setTimeout>[] }

const states = new Map<string, State>()
const tokens = new Map<string, { uuid: string; expires: number; control: boolean }>()

export const hashOf = (s: string) => {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619)
  return h >>> 0
}

const pick = <T>(list: T[], n: number) => list[n % list.length]!

const names = {
  minecraft: ['Notch_Jr', 'pixelfox', 'Kiwi_Builds', 'RedstoneRae', 'oakleaf', 'mossy_mira', 'Skybound', 'creeperhugs', 'lavalamp42', 'Tidewalker', 'emberly', 'quartzqueen', 'BlockSmith', 'nether_nate', 'frostbyte'],
  rust: ['Raider Jim', 'scrap_king', 'Hazmat Hal', 'oil_rig_olly', 'Bambi', 'sulfur_sam', 'TC_Tess', 'Rocket Rick', 'doorcamper', 'ZergLord', 'fishing_fin', 'Naked Ned'],
  fivem: ['Marcus Vale', 'Lena Cruz', 'Officer Diaz', 'Tony Moretti', 'Jade Harlow', 'EMS Kim', 'Sam Okafor', 'Rico Banks', 'Nina Park', 'Dex Morgan', 'Ava Stone', 'Leo Grant'],
  gmod: ['Garry', 'prop_hunter', 'Dr. Kleiner', 'wiremod_wes', 'ttt_traitor', 'physgun_pat', 'Melon Man', 'sandboxer', 'e2_ella', 'DarkRP_Dan'],
} as Record<string, string[]>

export const playersPool = (game: string) => names[game] ?? names.minecraft!

export const idFor = (game: string, name: string, k: number) => {
  const n = [...name].reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) >>> 0, 7)
  if (game === 'minecraft') return `${n.toString(16).padStart(8, '0')}-${(n >>> 3).toString(16).slice(0, 4).padStart(4, '0')}-4${k.toString(16).padStart(3, '0')}-a${(n % 4096).toString(16).padStart(3, '0')}-${(n * 7).toString(16).padStart(12, '0').slice(0, 12)}`
  if (game === 'fivem') return `license:${((n * 2654435761) >>> 0).toString(16).padStart(8, '0')}${n.toString(16).padStart(8, '0')}`
  return `7656119${(800000000 + (n % 199999999)).toString().padStart(10, '0')}`
}

const clock = (t: number) => new Date(t).toISOString().slice(11, 19)

function bootLines(i: Info, t: number): string[] {
  const at = (l: string, k: number) => (i.game === 'minecraft' ? `[${clock(t + k * 400)} INFO]: ${l}` : l)
  if (i.game === 'minecraft')
    return [
      `Starting minecraft server version ${i.version || '1.21.4'}`,
      'Loading properties',
      'Default game type: SURVIVAL',
      `Starting Minecraft server on *:25565`,
      'Using epoll channel type',
      'Preparing level "world"',
      'Preparing start region for dimension minecraft:overworld',
      'Preparing spawn area: 84%',
      `Done (${(3 + (hashOf(i.id) % 40) / 10).toFixed(3)}s)! For help, type "help"`,
    ].map(at)
  if (i.game === 'rust')
    return ['Loading Prefab Bundle', 'Initializing 2873 entity save data', 'Spawning world of size 4250', 'Loaded 31 plugins', 'Calling OnServerInitialized', 'Server startup complete', `SteamServer Initialized. Hostname: ${i.name}`]
  if (i.game === 'fivem')
    return ['Creating script environments for sessionmanager', 'Started resource oxmysql', 'Started resource ox_lib', 'Started resource qbx_core', 'Started resource qbx_vehicles', 'Started resource pma-voice', 'Server license key authentication succeeded. Welcome!', 'Authenticated with cfx.re Nucleus']
  return ['Garry\'s Mod Dedicated Server', 'Executing dedicated server config file server.cfg', 'Adding Filesystem Addon \'wiremod\'', 'Started map gm_construct', 'Initializing Lua...', 'VAC secure mode is activated.', 'Connection to Steam servers successful.']
}

function chatter(i: Info, n: number, t: number): string {
  const who = pick(playersPool(i.game), n)
  const other = pick(playersPool(i.game), n + 3)
  const kind = n % 7
  if (i.game === 'minecraft') {
    const l = [`${who} joined the game`, `<${who}> anyone got spare iron?`, `${who} has made the advancement [Diamonds!]`, `<${other}> on my way`, `${who} left the game`, `<${who}> gg`, `Saved the game`][kind]
    return `[${clock(t)} INFO]: ${l}`
  }
  if (i.game === 'rust') return [`${who} has entered the game`, `[CHAT] ${who} : anyone selling sulfur?`, `${other} was killed by ${who}`, `[CHAT] ${other} : outpost trade?`, `${who} disconnecting: closing`, `Saving 41823 entities`, `[CHAT] ${who} : gg`][kind]!
  if (i.game === 'fivem') return [`[ qbx_core] ${who} (license:${(hashOf(who) % 1e8).toString(16)}) has connected`, `[ oxmysql] slow query 132ms`, `[  script:chat] ${who}: anyone near legion square?`, `[ qbx_core] ${other} has dropped (Exiting)`, `[ pma-voice] ${who} joined radio 1`, `[ txAdmin] Scheduled restart in 2 hours`, `[  script:chat] ${other}: on my way`][kind]!
  return [`Client "${who}" connected`, `${who}: anyone up for ttt?`, `${other} killed ${who} using weapon_crowbar`, `Dropped ${other} from server (Disconnect by user.)`, `${who} spawned model models/props_c17/oildrum001.mdl`, `${other}: lol`, `Map change in 15 minutes`][kind]!
}

function history(i: Info, now: number): string[] {
  const start = now - 40 * 60_000
  const out = bootLines(i, start)
  for (let k = 0; k < 26; k++) out.push(chatter(i, hashOf(i.id) + k, start + 60_000 + k * 90_000))
  return out
}

async function load(uuid: string): Promise<State> {
  const have = states.get(uuid)
  if (have) return have
  const [s] = await sql`select id::text, name, game, software, version, memory_mib, disk_mib, slots from servers where uuid::text = ${uuid}`
  if (!s) throw new ApiError(404, 'daemon_error', 'Server not found on the node.')
  const [o] = await sql`select value from panel_settings where key = 'demo.offline'`
  const offline = Array.isArray(o?.value) && o.value.includes(s.name)
  const info: Info = { id: s.id, name: s.name, game: s.game, software: s.software, version: s.version, memory: Number(s.memory_mib), disk: Number(s.disk_mib), slots: Number(s.slots) || 20 }
  const now = Date.now()
  const st: State = { uuid, info, power: offline ? 'offline' : 'running', since: now - (30 + (hashOf(uuid) % 600)) * 60_000, lines: offline ? [] : history(info, now), files: new Map(), listeners: new Set(), timers: [] }
  states.set(uuid, st)
  return st
}

export function stats(uuid: string, st: State, t = Date.now()) {
  const h = hashOf(uuid)
  const ph = (h % 628) / 100
  const running = st.power === 'running'
  if (!running) return { cpu_absolute: 0, memory_bytes: 0, memory_limit_bytes: st.info.memory * 1048576, disk_bytes: Math.round(st.info.disk * 0.18 * 1048576), uptime_ms: 0, network: { rx_bytes: 0, tx_bytes: 0 } }
  const base = 18 + (h % 30)
  const wobble = Math.sin(t / 47_000 + ph) * 14 + Math.sin(t / 9_000 + ph * 2) * 6 + ((hashOf(`${uuid}:${Math.floor(t / 2000)}`) % 100) / 100) * 5
  const cpu = Math.max(1, Math.min(390, base + wobble))
  const mem = st.info.memory * (0.52 + 0.12 * Math.sin(t / 300_000 + ph) + 0.03 * Math.sin(t / 20_000 + ph)) * 1048576
  const up = t - st.since
  const rate = 40_000 + (h % 60_000)
  return {
    cpu_absolute: Math.round(cpu * 10) / 10,
    memory_bytes: Math.round(mem),
    memory_limit_bytes: st.info.memory * 1048576,
    disk_bytes: Math.round(st.info.disk * (0.18 + (h % 20) / 100) * 1048576),
    uptime_ms: up,
    network: { rx_bytes: Math.round((up / 1000) * rate), tx_bytes: Math.round((up / 1000) * rate * 1.7) },
  }
}

export function online(uuid: string, st: State, t = Date.now()) {
  if (st.power !== 'running') return []
  const pool = playersPool(st.info.game)
  const h = hashOf(uuid)
  const share = 0.35 + 0.25 * Math.sin(t / 600_000 + (h % 628) / 100)
  const n = Math.max(1, Math.min(pool.length, Math.round(Math.min(st.info.slots, pool.length) * share)))
  const shift = Math.floor(t / 900_000) + h
  return Array.from({ length: n }, (_, k) => pool[(shift + k) % pool.length]!)
}

const emit = (st: State, e: Event) => {
  for (const fn of st.listeners) fn(e)
}

function push(st: State, line: string) {
  st.lines.push(line)
  if (st.lines.length > 300) st.lines.splice(0, st.lines.length - 300)
  emit(st, { event: 'console output', args: [line] })
}

function setPower(st: State, p: Power) {
  st.power = p
  if (p === 'running') st.since = Date.now()
  emit(st, { event: 'status', args: [p] })
}

function later(st: State, ms: number, fn: () => void) {
  st.timers.push(setTimeout(fn, ms))
}

function clear(st: State) {
  for (const t of st.timers) clearTimeout(t)
  st.timers = []
}

function start(st: State) {
  if (st.power === 'running' || st.power === 'starting') return
  clear(st)
  setPower(st, 'starting')
  push(st, '[Imperium] Starting the server. This is a simulated start in the demo.')
  const lines = bootLines(st.info, Date.now())
  lines.forEach((l, k) => later(st, 350 * (k + 1), () => push(st, l)))
  later(st, 350 * (lines.length + 1), () => setPower(st, 'running'))
}

function stop(st: State, then?: () => void) {
  if (st.power === 'offline') return then?.()
  clear(st)
  setPower(st, 'stopping')
  push(st, st.info.game === 'minecraft' ? `[${clock(Date.now())} INFO]: Stopping the server` : 'Shutting down...')
  later(st, 900, () => push(st, st.info.game === 'minecraft' ? `[${clock(Date.now())} INFO]: Saving worlds` : 'Saving world...'))
  later(st, 1800, () => {
    setPower(st, 'offline')
    then?.()
  })
}

function power(st: State, action: string) {
  if (action === 'start') start(st)
  else if (action === 'stop') stop(st)
  else if (action === 'restart') stop(st, () => start(st))
  else if (action === 'kill') {
    clear(st)
    setPower(st, 'offline')
  }
}

function reply(st: State, cmd: string): string[] {
  const [word = '', ...rest] = cmd.trim().split(/\s+/)
  const w = word.toLowerCase()
  const text = rest.join(' ')
  if (st.power !== 'running') return []
  if (st.info.game === 'minecraft') {
    const at = (l: string) => `[${clock(Date.now())} INFO]: ${l}`
    if (w === 'list') {
      const on = online(st.uuid, st)
      return [at(`There are ${on.length} of a max of ${st.info.slots} players online: ${on.join(', ')}`)]
    }
    if (w === 'say') return [at(`[Server] ${text}`)]
    if (w === 'help') return [at('/ban, /clear, /gamemode, /give, /kick, /list, /say, /time, /tp, /weather, /whitelist')]
    if (w === 'time') return [at(`Set the time to ${rest[1] ?? '1000'}`)]
    if (w === 'weather') return [at(`Set the weather to ${rest[0] ?? 'clear'}`)]
    if (['kick', 'ban', 'op', 'deop', 'whitelist', 'pardon', 'tell', 'msg', 'tp', 'gamemode', 'give', 'save-all'].includes(w)) return [at(`Ran ${word} (demo, nothing really changed)`)]
    return [at('Unknown or incomplete command, see below for error'), at(`${cmd}<--[HERE]`)]
  }
  if (w === 'status' || w === 'players') return [`players : ${online(st.uuid, st).length} (${st.info.slots} max)`]
  if (w === 'say') return [`[SERVER] ${text}`]
  return [`Ran "${cmd.slice(0, 200)}" (demo, nothing really changed)`]
}

function command(st: State, cmd: string) {
  push(st, `> ${cmd.slice(0, 500)}`)
  for (const l of reply(st, cmd)) push(st, l)
}

const tree: Record<string, Record<string, string[]>> = {
  minecraft: { '/': ['d:plugins', 'd:world', 'd:world_nether', 'd:logs', 'd:config', 'f:server.properties', 'f:eula.txt', 'f:bukkit.yml', 'f:spigot.yml', 'f:ops.json', 'f:whitelist.json', 'f:server.jar'], '/plugins': ['f:EssentialsX.jar', 'f:LuckPerms.jar', 'f:WorldEdit.jar', 'f:CoreProtect.jar', 'd:Essentials', 'd:LuckPerms'], '/logs': ['f:latest.log', 'f:2026-12-19-1.log.gz'], '/config': ['f:paper-global.yml', 'f:paper-world-defaults.yml'] },
  rust: { '/': ['d:server', 'd:oxide', 'd:RustDedicated_Data', 'f:RustDedicated', 'f:steam_appid.txt'], '/oxide': ['d:plugins', 'd:config', 'd:data'], '/oxide/plugins': ['f:Kits.cs', 'f:RemoverTool.cs', 'f:BetterChat.cs', 'f:NTeleportation.cs'], '/server': ['d:imperium'] },
  fivem: { '/': ['d:resources', 'd:cache', 'f:server.cfg', 'f:txAdmin.json'], '/resources': ['d:[qbx]', 'd:[ox]', 'd:[standalone]', 'd:[maps]'] },
  gmod: { '/': ['d:garrysmod', 'f:srcds_run', 'f:steam_appid.txt'], '/garrysmod': ['d:addons', 'd:cfg', 'd:data', 'd:maps', 'd:lua'], '/garrysmod/cfg': ['f:server.cfg', 'f:autoexec.cfg'], '/garrysmod/addons': ['d:wiremod', 'd:ulx', 'd:ulib'] },
}

const contents: Record<string, string> = {
  '/server.properties': 'motd=An Imperium demo server\nmax-players=40\ndifficulty=normal\ngamemode=survival\npvp=true\nview-distance=10\nsimulation-distance=8\nspawn-protection=16\nonline-mode=true\nwhite-list=false\n',
  '/eula.txt': 'eula=true\n',
  '/server.cfg': 'sv_hostname "Imperium demo"\nsv_maxclients 64\nset onesync on\nensure ox_lib\nensure qbx_core\n',
  '/garrysmod/cfg/server.cfg': 'hostname "Imperium demo sandbox"\nsv_lan 0\nsbox_maxprops 200\n',
}

function listDir(st: State, dir: string) {
  const g = tree[st.info.game] ?? tree.minecraft!
  const items = g[dir] ?? []
  const now = Math.floor(Date.now() / 1000)
  return items.map((e, k) => {
    const name = e.slice(2)
    const directory = e.startsWith('d:')
    const h = hashOf(`${st.info.id}${dir}${name}`)
    return { name, kind: directory ? 'directory' : 'file', size: directory ? 4096 : 200 + (h % 4_000_000), mode: directory ? 0o755 : 0o644, modified_ts: now - (h % 86_400) - k * 60 }
  })
}

const serverPath = /^\/api\/servers\/([0-9a-f-]{36})(\/.*)?$/

async function handle(method: Method, path: string, body: unknown, query: Record<string, string> = {}): Promise<unknown> {
  if (path === '/api/system') return { version: '1.0.0-demo', kernel_version: '6.8.0', architecture: 'amd64', os: 'linux', cpu_count: 16 }
  if (method === 'GET' && path === '/api/servers') {
    const rows = await sql`select uuid::text from servers`
    return Promise.all(rows.map(async (r: { uuid: string }) => {
      const st = await load(r.uuid)
      return { uuid: r.uuid, state: st.power, stats: stats(r.uuid, st) }
    }))
  }
  if (method === 'POST' && path === '/api/servers') {
    const spec = body as { uuid?: string }
    if (spec?.uuid) {
      const uuid = spec.uuid
      setTimeout(() => void sql`update servers set status = null, installed_at = now() where uuid::text = ${uuid} and status = 'installing'`.catch(() => {}), 6000)
    }
    return {}
  }
  if (method === 'POST' && path === '/api/eggs/parse') throw new ApiError(403, 'demo_read_only', 'This is a read-only demo.')
  const m = serverPath.exec(path)
  if (!m) return {}
  const uuid = m[1]!
  const rest = m[2] ?? ''
  const st = await load(uuid)
  if (rest === '' && method === 'GET') return { state: st.power, stats: stats(uuid, st) }
  if (rest === '' && method === 'DELETE') return {}
  if (rest === '/power') {
    power(st, String((body as { action?: string })?.action ?? ''))
    return { state: st.power }
  }
  if (rest === '/commands') {
    for (const c of ((body as { commands?: unknown[] })?.commands ?? []).slice(0, 5)) command(st, String(c))
    return {}
  }
  if (rest === '/logs') return { data: st.lines.slice(-Number(query.size ?? 100)) }
  if (rest === '/tokens') {
    const token = crypto.randomUUID().replace(/-/g, '')
    const perms = (body as { permissions?: string[] })?.permissions ?? []
    tokens.set(token, { uuid, expires: Date.now() + 15 * 60_000, control: perms.includes('control.console') })
    if (tokens.size > 5000) for (const [k, v] of tokens) if (v.expires < Date.now()) tokens.delete(k)
    return { token, path: '', expires_at: Math.floor((Date.now() + 15 * 60_000) / 1000) }
  }
  if (rest === '/query') {
    const list = online(uuid, st)
    if (st.power !== 'running') return { online: false, list: [], players: null }
    return { online: true, name: st.info.name, map: st.info.game === 'rust' ? 'Procedural Map' : st.info.game === 'gmod' ? 'gm_construct' : st.info.game === 'fivem' ? 'Los Santos' : 'world', version: st.info.version, players: list.length, max: st.info.slots, list: list.map((name, k) => ({ name, id: idFor(st.info.game, name, playersPool(st.info.game).indexOf(name)), time: 300 + ((hashOf(name) + k) % 7200), ping: 20 + (hashOf(name) % 80) })), ping: 12 }
  }
  if (rest === '/crashes') return []
  if (rest === '/files/list-directory') return listDir(st, query.directory ?? '/')
  if (rest === '/files/contents') return st.files.get(query.file ?? '') ?? contents[query.file ?? ''] ?? (query.file?.endsWith('.log') ? st.lines.join('\n') : '# This file is part of the Imperium demo.\n')
  if (rest === '/files/write') {
    st.files.set(query.file ?? '', String(body ?? '').slice(0, 4096))
    return {}
  }
  if (rest.startsWith('/files/')) return []
  if (rest.startsWith('/schedules') && (method === 'POST' || method === 'PUT')) return { id: crypto.randomUUID() }
  return {}
}

export const fakeDaemon = (): Daemon => ({
  call: async <T>(method: Method, path: string, body?: unknown, query?: Record<string, string>) => (await handle(method, path, body, query)) as T,
  raw: async (method: Method, path: string, body?: string, query?: Record<string, string>) => {
    const out = await handle(method, path, body, query)
    return typeof out === 'string' ? out : JSON.stringify(out ?? '')
  },
})

export async function attach(uuid: string, token: string, send: (e: Event) => void) {
  const t = tokens.get(token)
  if (!t || t.uuid !== uuid || t.expires < Date.now()) return null
  const st = await load(uuid)
  st.listeners.add(send)
  send({ event: 'status', args: [st.power] })
  return {
    logs: () => {
      for (const l of st.lines.slice(-150)) send({ event: 'console output', args: [l] })
    },
    stats: () => send({ event: 'stats', args: [JSON.stringify({ ...stats(uuid, st), state: st.power })] }),
    command: (c: string) => {
      if (t.control) command(st, c.slice(0, 500))
      else send({ event: 'daemon error', args: ['You cannot send commands to this server.'] })
    },
    power: (p: string) => (t.control ? power(st, p) : undefined),
    close: () => st.listeners.delete(send),
  }
}

export function tick(now = Date.now()) {
  for (const [uuid, st] of states) {
    if (!st.listeners.size) continue
    emit(st, { event: 'stats', args: [JSON.stringify({ ...stats(uuid, st, now), state: st.power })] })
    const n = hashOf(`${uuid}:${Math.floor(now / 2000)}`)
    if (st.power === 'running' && n % 5 === 0) push(st, chatter(st.info, n, now))
  }
}

export async function sampleUsage(now = Date.now()) {
  const rows = await sql`select id::text, uuid::text from servers where status is null`
  for (const r of rows) {
    const st = await load(r.uuid).catch(() => null)
    if (!st) continue
    const s = stats(r.uuid, st, now)
    const before = stats(r.uuid, st, now - 60_000)
    const at = new Date(Math.floor(now / 60_000) * 60_000)
    await sql`insert into usage_samples (server_id, at, cpu_pct, cpu_peak, mem_mib, disk_mib, rx_bytes, tx_bytes, players)
      values (${r.id}, ${at}, ${s.cpu_absolute}, ${s.cpu_absolute * 1.2}, ${Math.round(s.memory_bytes / 1048576)}, ${Math.round(s.disk_bytes / 1048576)}, ${Math.max(0, s.network.rx_bytes - before.network.rx_bytes)}, ${Math.max(0, s.network.tx_bytes - before.network.tx_bytes)}, ${online(r.uuid, st, now).length})
      on conflict (server_id, at) do nothing`
  }
  await sql`update nodes set last_seen_at = now() where not maintenance`
}

export function forget() {
  for (const st of states.values()) clear(st)
  states.clear()
  tokens.clear()
}
