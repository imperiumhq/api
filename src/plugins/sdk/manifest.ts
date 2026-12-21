export const PERMISSIONS = [
  'ui.server',
  'ui.admin',
  'ui.account',
  'servers.read',
  'servers.power',
  'servers.startup',
  'servers.startup.admin',
  'servers.reinstall',
  'servers.backups',
  'servers.content',
  'console.read',
  'console.write',
  'game.rcon',
  'files.read',
  'files.write',
  'players.read',
  'players.manage',
  'databases.read',
  'databases.passwords',
  'users.read',
  'nodes.read',
  'storage',
  'routes',
  'jobs',
  'events',
  'network',
] as const

export type PluginPermission = (typeof PERMISSIONS)[number]

export const SETTING_TYPES = ['text', 'number', 'toggle', 'select', 'color', 'secret', 'host'] as const

export type SettingType = (typeof SETTING_TYPES)[number]

export const EVENTS = ['server.started', 'server.stopped', 'server.installed', 'server.crashed', 'backup.finished', 'user.created'] as const

export type PanelEvent = (typeof EVENTS)[number]

export const TWEAKS: Record<string, readonly string[]> = {
  icons: ['lucide', 'tabler', 'phosphor', 'phosphor-duotone', 'phosphor-fill', 'solar-linear', 'solar-duotone', 'heroicons', 'iconoir', 'mingcute', 'hugeicons', 'fontawesome', 'fontawesome-regular', 'reicon'],
  layout: ['side', 'top'],
  sidebar: ['classic', 'rail', 'floating', 'minimal', 'dual', 'glass', 'inset', 'dark'],
  sideWidth: ['narrow', 'normal', 'wide'],
  sidePos: ['left', 'right'],
  active: ['fill', 'bar', 'text', 'tint', 'solid'],
  transition: ['none', 'fade', 'slide', 'blur', 'scale'],
  speed: ['fast', 'normal', 'relaxed'],
  switcher: ['glide', 'slide', 'instant'],
  density: ['compact', 'cozy', 'roomy'],
  radius: ['sharp', 'subtle', 'default', 'round', 'soft'],
  border: ['hairline', 'none', 'strong', 'dashed'],
  shadow: ['flat', 'soft', 'lifted'],
  edges: ['on', 'off'],
  glass: ['off', 'frost', 'clear'],
  background: ['plain', 'dots', 'grid', 'mesh', 'aurora', 'grain'],
  accent: ['blue', 'cobalt', 'teal', 'emerald', 'orange', 'rose', 'graphite'],
  font: ['geist', 'inter', 'manrope', 'jakarta', 'dyslexic'],
  mono: ['geist', 'jetbrains', 'plex'],
  console: ['paper', 'white', 'dark', 'midnight'],
  timeline: ['dither', 'halftone', 'gradient', 'line', 'bars', 'stepped', 'heat', 'scatter'],
  cpu: ['matrix', 'spark', 'bars', 'ring', 'pulse'],
  memory: ['ticks', 'bar', 'blocks', 'ring'],
  network: ['mirror', 'lines', 'area'],
}

export const HOST_USES = ['network', 'images'] as const

export type HostUse = (typeof HOST_USES)[number]

export const SETTING_SCOPES = ['panel', 'server'] as const

export type SettingScope = (typeof SETTING_SCOPES)[number]

type SettingBase = { key: string; label: string; description?: string; scope?: SettingScope }

export type SettingDef =
  | (SettingBase & { type: 'text' | 'color'; default?: string })
  | (SettingBase & { type: 'number'; default?: number; min?: number; max?: number })
  | (SettingBase & { type: 'toggle'; default?: boolean })
  | (SettingBase & { type: 'select'; default?: string; options: { value: string; label: string }[] })
  | (SettingBase & { type: 'secret' })
  | (SettingBase & { type: 'host'; for: HostUse[] })

export const settingScope = (d: SettingDef): SettingScope => d.scope ?? 'panel'

export const GAMES = ['minecraft', 'bedrock', 'rust', 'fivem', 'gmod', 'cs2', 'source', 'valheim', 'terraria', 'palworld', 'ark', 'ark-sa', 'dayz', 'reforger', 'zomboid', 'unturned', '7dtd', 'hytale', 'factorio', 'satisfactory', 'discord', 'generic'] as const

export type Game = (typeof GAMES)[number]

export const RCON_PROTOCOLS = ['source', 'webrcon', 'telnet', 'battleye'] as const

export type RconProtocol = (typeof RCON_PROTOCOLS)[number]

export type RconProfile = { protocol: RconProtocol; portVar?: string[]; passwordVar: string[]; games?: Game[] }

export const VAR_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

export const MATCH_KEYS = ['egg', 'image', 'startup'] as const

export type ServerMatch = Partial<Record<(typeof MATCH_KEYS)[number], string>>

export const RESERVED_PREFIX = 'imperium.'

export const FIRST_PARTY_SOURCE = 'https://github.com/imperiumhq/'

export const isReservedId = (id: string) => id === 'imperium' || id.startsWith(RESERVED_PREFIX)

export const reservedMessage = (id: string) => `${id} uses the imperium. namespace, which only packages signed by the Imperium registry from a repo under github.com/imperiumhq may use.`

export function firstPartyAllowed(id: string, sig: { verified: boolean; source?: string | null }) {
  return !isReservedId(id) || (sig.verified && firstPartySource(sig.source))
}

export function firstPartySource(source: unknown) {
  if (typeof source !== 'string' || source.length > 300) return false
  try {
    const u = new URL(source)
    return u.protocol === 'https:' && u.hostname === 'github.com' && !u.username && !u.password && !u.port && /^\/imperiumhq\/[A-Za-z0-9._-]+\/?$/.test(u.pathname) && !u.search && !u.hash
  } catch {
    return false
  }
}

export type Author = { name: string; url?: string; email?: string }

type Base = { id: string; name: string; version: string; engine: string; author?: Author; description?: string; icon?: string; homepage?: string; license?: string }

export type PluginManifest = Base & {
  kind: 'plugin'
  permissions: PluginPermission[]
  network: string[]
  client?: string
  server?: string
  settings: SettingDef[]
  games?: Game[]
  match?: ServerMatch
  images?: string[]
  rcon?: RconProfile[]
}

export type ThemeTokens = Record<string, string>

export type ThemeManifest = Base & {
  kind: 'theme'
  tweaks: Record<string, string>
  tokens: { light?: ThemeTokens; dark?: ThemeTokens }
  fonts: { family: string; file: string; weight?: string; style?: 'normal' | 'italic' }[]
  css?: string
  logo?: string
}

export type Manifest = PluginManifest | ThemeManifest

export type ManifestProblem = { path: string; message: string }

export type ManifestResult = { ok: true; manifest: Manifest } | { ok: false; problems: ManifestProblem[] }

export const ID_RE = /^[a-z0-9]+(-[a-z0-9]+)*(\.[a-z0-9]+(-[a-z0-9]+)*)+$/
export const ID_MAX = 48
export const SETTING_KEY_RE = /^[a-z][a-zA-Z0-9_]{0,39}$/
export const TOKEN_RE = /^[a-z][a-z0-9-]{0,39}$/
export const TOKEN_VALUE_RE = /^[#a-zA-Z0-9 .,%()+\-/]{1,200}$/
export const DOMAIN_RE = /^(\*\.)?(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/
const VERSION_RE = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

export const MANIFEST_FILE = 'imperium.json'

const KNOWN = {
  common: ['id', 'name', 'version', 'kind', 'engine', 'author', 'description', 'icon', 'homepage', 'license'],
  plugin: ['permissions', 'network', 'client', 'server', 'settings', 'games', 'match', 'images', 'rcon'],
  theme: ['tweaks', 'tokens', 'fonts', 'css', 'logo'],
}

export function schemaName(id: string) {
  return `plugin_${id.replace(/-/g, '__').replace(/\./g, '_')}`
}

export function safePath(p: unknown): p is string {
  if (typeof p !== 'string' || !p || p.length > 255) return false
  if (/[\u0000-\u001f\u007f\\:]/.test(p)) return false
  if (p.startsWith('/') || p.endsWith('/')) return false
  const parts = p.split('/')
  if (parts.length > 16) return false
  return parts.every((s) => s !== '' && s !== '.' && s !== '..' && s.trim() === s)
}

type Version = { major: number; minor: number; patch: number; pre: string[] }

export function parseVersion(v: string): Version | null {
  const m = VERSION_RE.exec(v.trim())
  if (!m) return null
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ? m[4].split('.') : [] }
}

export function compareVersions(a: Version, b: Version): number {
  for (const k of ['major', 'minor', 'patch'] as const) if (a[k] !== b[k]) return a[k] < b[k] ? -1 : 1
  if (!a.pre.length || !b.pre.length) return a.pre.length === b.pre.length ? 0 : a.pre.length ? -1 : 1
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i]
    const y = b.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    const nx = /^\d+$/.test(x)
    const ny = /^\d+$/.test(y)
    if (nx && ny) return Number(x) < Number(y) ? -1 : 1
    if (nx) return -1
    if (ny) return 1
    return x < y ? -1 : 1
  }
  return 0
}

type Op = '>=' | '<=' | '>' | '<' | '='
type Comparator = { op: Op; v: Version }

const PARTIAL = /^v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/

function partial(s: string) {
  const m = PARTIAL.exec(s)
  if (!m) return null
  const num = (x: string | undefined) => (x === undefined || /^[xX*]$/.test(x) ? null : Number(x))
  const major = num(m[1])
  const minor = major === null ? null : num(m[2])
  const patch = minor === null ? null : num(m[3])
  if ([major, minor, patch].some((n) => n !== null && n > 999_999_999)) return null
  return { major, minor, patch, pre: m[4] ? m[4].split('.') : [] }
}

const ver = (major: number, minor = 0, patch = 0, pre: string[] = []): Version => ({ major, minor, patch, pre })

function comparators(token: string): Comparator[] | null {
  const m = /^(>=|<=|>|<|=|\^|~)?(.+)$/.exec(token)
  if (!m) return null
  const op = m[1] ?? ''
  const p = partial(m[2]!)
  if (!p) return null
  const { major, minor, patch, pre } = p
  if (major === null) return op === '<' || op === '>' ? [{ op: '<', v: ver(0) }] : []
  const lo = ver(major, minor ?? 0, patch ?? 0, pre)
  const bump = minor === null ? ver(major + 1) : patch === null ? ver(major, minor + 1) : null
  switch (op) {
    case '':
    case '=':
      return bump ? [{ op: '>=', v: lo }, { op: '<', v: bump }] : [{ op: '=', v: lo }]
    case '>=':
      return [{ op: '>=', v: lo }]
    case '>':
      return bump ? [{ op: '>=', v: bump }] : [{ op: '>', v: lo }]
    case '<':
      return [{ op: '<', v: lo }]
    case '<=':
      return bump ? [{ op: '<', v: bump }] : [{ op: '<=', v: lo }]
    case '~':
      return [{ op: '>=', v: lo }, { op: '<', v: minor === null ? ver(major + 1) : ver(major, minor + 1) }]
    case '^': {
      const top = major > 0 || minor === null ? ver(major + 1) : minor > 0 || patch === null ? ver(0, minor + 1) : ver(0, 0, (patch ?? 0) + 1)
      return [{ op: '>=', v: lo }, { op: '<', v: top }]
    }
  }
  return null
}

function parseRange(range: string): Comparator[][] | null {
  if (typeof range !== 'string' || range.length > 256) return null
  const sets = range.split('||').map((s) => s.trim())
  const out: Comparator[][] = []
  for (const set of sets) {
    if (!set) {
      if (sets.length === 1) return null
      out.push([])
      continue
    }
    const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(set)
    if (hyphen) {
      const a = comparators(`>=${hyphen[1]}`)
      const b = comparators(`<=${hyphen[2]}`)
      if (!a || !b) return null
      out.push([...a, ...b])
      continue
    }
    const tokens = set.replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1').split(/\s+/)
    const all: Comparator[] = []
    for (const t of tokens) {
      const c = comparators(t)
      if (!c) return null
      all.push(...c)
    }
    out.push(all)
  }
  return out
}

export function validRange(range: string) {
  return parseRange(range) !== null
}

export function satisfies(version: string, range: string) {
  const v = parseVersion(version)
  const sets = parseRange(range)
  if (!v || !sets) return false
  return sets.some((set) =>
    set.every((c) => {
      const d = compareVersions(v, c.v)
      return c.op === '=' ? d === 0 : c.op === '>' ? d > 0 : c.op === '>=' ? d >= 0 : c.op === '<' ? d < 0 : d <= 0
    }),
  )
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

const text = (v: unknown, max: number) => typeof v === 'string' && v.trim() !== '' && v.length <= max && !/[\u0000-\u0008\u000b-\u001f\u007f]/.test(v)

function httpUrl(v: unknown) {
  if (typeof v !== 'string' || v.length > 500) return false
  try {
    const u = new URL(v)
    return (u.protocol === 'https:' || u.protocol === 'http:') && !!u.hostname && !u.username && !u.password
  } catch {
    return false
  }
}

const ext = (p: string) => p.slice(p.lastIndexOf('.') + 1).toLowerCase()

export const FONT_EXT = ['woff2', 'woff', 'ttf', 'otf']
export const IMAGE_EXT = ['svg', 'png', 'webp', 'jpg', 'jpeg', 'gif', 'avif']
export const SCRIPT_EXT = ['js', 'mjs']

export function validateManifest(input: unknown, opts: { files?: Iterable<string>; reserved?: boolean } = {}): ManifestResult {
  const problems: ManifestProblem[] = []
  const fail = (path: string, message: string) => problems.push({ path, message })
  const files = opts.files ? new Set(opts.files) : null
  if (!isObj(input)) return { ok: false, problems: [{ path: '', message: 'The manifest must be a JSON object.' }] }
  const m = input

  const file = (path: string, v: unknown, exts: string[], what: string) => {
    if (v === undefined) return undefined
    if (!safePath(v)) {
      fail(path, `${path} must be a relative path inside the package, without .. or a leading slash.`)
      return undefined
    }
    if (!exts.includes(ext(v))) fail(path, `${path} must be ${what} (${exts.map((e) => `.${e}`).join(', ')}).`)
    else if (files && !files.has(v)) fail(path, `${path} points at ${v}, which is not in the package.`)
    return v
  }

  if (typeof m.id !== 'string' || !ID_RE.test(m.id)) fail('id', 'id must be reverse-domain style, lowercase letters, digits, dots and hyphens, like acme.player-notes.')
  else if (m.id.length > ID_MAX) fail('id', `id must be at most ${ID_MAX} characters.`)
  else if (isReservedId(m.id) && !opts.reserved) fail('id', 'ids starting with imperium. are kept for official packages signed by the Imperium registry.')
  if (!text(m.name, 64)) fail('name', 'name is required and must be at most 64 characters.')
  if (typeof m.version !== 'string' || !parseVersion(m.version)) fail('version', 'version must be a semver version like 1.2.0.')
  if (typeof m.engine !== 'string' || !validRange(m.engine)) fail('engine', 'engine must be a semver range like >=1.0.0.')
  if (m.kind !== 'plugin' && m.kind !== 'theme') fail('kind', 'kind must be plugin or theme.')
  if (m.description !== undefined && !text(m.description, 500)) fail('description', 'description must be at most 500 characters.')
  if (m.homepage !== undefined && !httpUrl(m.homepage)) fail('homepage', 'homepage must be an http or https address.')
  if (m.license !== undefined && !text(m.license, 64)) fail('license', 'license must be a short licence name like MIT.')
  let author: Author | undefined
  if (m.author !== undefined) {
    if (!isObj(m.author) || !text(m.author.name, 64)) fail('author', 'author must be an object with a name.')
    else {
      for (const k of Object.keys(m.author)) if (!['name', 'url', 'email'].includes(k)) fail(`author.${k}`, `author.${k} is not a known field.`)
      if (m.author.url !== undefined && !httpUrl(m.author.url)) fail('author.url', 'author.url must be an http or https address.')
      if (m.author.email !== undefined && !(typeof m.author.email === 'string' && /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/.test(m.author.email))) fail('author.email', 'author.email must be an email address.')
      author = { name: String(m.author.name), ...(m.author.url ? { url: String(m.author.url) } : {}), ...(m.author.email ? { email: String(m.author.email) } : {}) }
    }
  }
  const icon = file('icon', m.icon, IMAGE_EXT, 'an image')
  const kind = m.kind === 'theme' ? 'theme' : 'plugin'
  const allowed = new Set([...KNOWN.common, ...KNOWN[kind]])
  for (const k of Object.keys(m)) if (!allowed.has(k)) fail(k, m.kind === 'theme' && KNOWN.plugin.includes(k) ? `Themes may not have ${k}. A theme never runs code.` : `${k} is not a manifest field.`)

  const base = {
    id: String(m.id),
    name: String(m.name ?? '').trim(),
    version: String(m.version),
    engine: String(m.engine),
    ...(author ? { author } : {}),
    ...(typeof m.description === 'string' ? { description: m.description.trim() } : {}),
    ...(icon ? { icon } : {}),
    ...(typeof m.homepage === 'string' ? { homepage: m.homepage } : {}),
    ...(typeof m.license === 'string' ? { license: m.license } : {}),
  }

  if (kind === 'plugin') {
    const permissions: PluginPermission[] = []
    if (m.permissions !== undefined && !Array.isArray(m.permissions)) fail('permissions', 'permissions must be a list.')
    for (const [i, p] of (Array.isArray(m.permissions) ? m.permissions : []).entries()) {
      if (!PERMISSIONS.includes(p as PluginPermission)) fail(`permissions.${i}`, `${String(p)} is not a permission. Use one of ${PERMISSIONS.join(', ')}.`)
      else if (permissions.includes(p as PluginPermission)) fail(`permissions.${i}`, `${p} is listed twice.`)
      else permissions.push(p as PluginPermission)
    }
    const network: string[] = []
    if (m.network !== undefined && !Array.isArray(m.network)) fail('network', 'network must be a list of domains.')
    const domains = Array.isArray(m.network) ? m.network : []
    if (domains.length > 32) fail('network', 'network can list at most 32 domains.')
    for (const [i, d] of domains.entries()) {
      const v = typeof d === 'string' ? d.trim().toLowerCase() : ''
      if (!DOMAIN_RE.test(v)) fail(`network.${i}`, `${String(d)} is not a domain like api.example.net or *.example.net.`)
      else if (!network.includes(v)) network.push(v)
    }
    if (network.length && !permissions.includes('network')) fail('network', 'Listing domains in network needs the network permission.')
    const client = file('client', m.client, SCRIPT_EXT, 'a JavaScript module')
    const server = file('server', m.server, SCRIPT_EXT, 'a JavaScript module')
    const serverOnly: PluginPermission[] = ['jobs', 'routes']
    if (!server) for (const p of serverOnly) if (permissions.includes(p)) fail('permissions', `${p} needs a server module.`)
    const settings = validateSettings(m.settings, fail)
    const hostFor = (use: HostUse) => settings.some((s) => s.type === 'host' && s.for.includes(use))
    if (permissions.includes('network') && !network.length && !hostFor('network')) fail('network', 'The network permission needs at least one domain in network, or a host setting an admin can fill in.')
    if (hostFor('network') && !permissions.includes('network')) fail('settings', 'A host setting for the network needs the network permission.')
    if (permissions.includes('databases.passwords') && !permissions.includes('databases.read')) fail('permissions', 'databases.passwords needs databases.read too.')
    if (permissions.includes('servers.startup.admin') && !permissions.includes('servers.startup')) fail('permissions', 'servers.startup.admin needs servers.startup too.')
    const games = validateGames(m.games, fail)
    const match = validateMatch(m.match, fail)
    const images = validateDomains(m.images, 'images', 16, fail)
    const rcon = validateRcon(m.rcon, fail)
    if (rcon && !permissions.includes('game.rcon')) fail('rcon', 'rcon profiles need the game.rcon permission.')
    if (permissions.includes('game.rcon') && !rcon) fail('permissions', 'game.rcon needs at least one profile in rcon, so the panel knows how to reach the game.')
    if (problems.length) return { ok: false, problems }
    return { ok: true, manifest: { ...base, kind: 'plugin', permissions, network, ...(client ? { client } : {}), ...(server ? { server } : {}), settings, ...(games ? { games } : {}), ...(match ? { match } : {}), ...(images ? { images } : {}), ...(rcon ? { rcon } : {}) } }
  }

  const tweaks: Record<string, string> = {}
  if (m.tweaks !== undefined) {
    if (!isObj(m.tweaks)) fail('tweaks', 'tweaks must be an object.')
    else
      for (const [k, v] of Object.entries(m.tweaks)) {
        const options = TWEAKS[k]
        if (!options) fail(`tweaks.${k}`, `${k} is not a Customize option. Use one of ${Object.keys(TWEAKS).join(', ')}.`)
        else if (typeof v !== 'string' || !options.includes(v)) fail(`tweaks.${k}`, `tweaks.${k} must be one of ${options.join(', ')}.`)
        else tweaks[k] = v
      }
  }
  const tokens: ThemeManifest['tokens'] = {}
  if (m.tokens !== undefined) {
    if (!isObj(m.tokens)) fail('tokens', 'tokens must be an object with light and dark.')
    else
      for (const [mode, set] of Object.entries(m.tokens)) {
        if (mode !== 'light' && mode !== 'dark') {
          fail(`tokens.${mode}`, 'tokens can only have light and dark.')
          continue
        }
        if (!isObj(set)) {
          fail(`tokens.${mode}`, `tokens.${mode} must be an object.`)
          continue
        }
        const out: ThemeTokens = {}
        const entries = Object.entries(set)
        if (entries.length > 100) fail(`tokens.${mode}`, `tokens.${mode} can have at most 100 tokens.`)
        for (const [k, v] of entries) {
          if (!TOKEN_RE.test(k)) fail(`tokens.${mode}.${k}`, `${k} is not a token name. Use lowercase letters, digits and hyphens.`)
          else if (typeof v !== 'string' || !TOKEN_VALUE_RE.test(v) || /url\s*\(|expression|javascript:|image-set|@/i.test(v)) fail(`tokens.${mode}.${k}`, `tokens.${mode}.${k} must be a plain CSS value like #2563ff.`)
          else out[k] = v.trim()
        }
        tokens[mode] = out
      }
  }
  const fonts: ThemeManifest['fonts'] = []
  if (m.fonts !== undefined) {
    if (!Array.isArray(m.fonts)) fail('fonts', 'fonts must be a list.')
    else {
      if (m.fonts.length > 16) fail('fonts', 'A theme can ship at most 16 font files.')
      for (const [i, f] of m.fonts.entries()) {
        if (!isObj(f) || typeof f.family !== 'string' || !/^[A-Za-z0-9 _-]{1,64}$/.test(f.family)) {
          fail(`fonts.${i}.family`, 'Each font needs a family name of letters, digits, spaces, hyphens or underscores.')
          continue
        }
        for (const k of Object.keys(f)) if (!['family', 'file', 'weight', 'style'].includes(k)) fail(`fonts.${i}.${k}`, `fonts.${i}.${k} is not a known field.`)
        const ff = file(`fonts.${i}.file`, f.file, FONT_EXT, 'a font file')
        if (f.file === undefined) fail(`fonts.${i}.file`, `fonts.${i}.file is required.`)
        if (f.weight !== undefined && !(typeof f.weight === 'string' && /^(normal|bold|[1-9]00)( [1-9]00)?$/.test(f.weight))) fail(`fonts.${i}.weight`, 'weight must be like 400, bold or 100 900.')
        if (f.style !== undefined && f.style !== 'normal' && f.style !== 'italic') fail(`fonts.${i}.style`, 'style must be normal or italic.')
        if (ff) fonts.push({ family: f.family, file: ff, ...(typeof f.weight === 'string' ? { weight: f.weight } : {}), ...(f.style === 'italic' || f.style === 'normal' ? { style: f.style } : {}) })
      }
    }
  }
  const css = file('css', m.css, ['css'], 'a stylesheet')
  const logo = file('logo', m.logo, IMAGE_EXT, 'an image')
  if (problems.length) return { ok: false, problems }
  return { ok: true, manifest: { ...base, kind: 'theme', tweaks, tokens, fonts, ...(css ? { css } : {}), ...(logo ? { logo } : {}) } }
}

function validateGames(input: unknown, fail: (path: string, message: string) => void): Game[] | undefined {
  if (input === undefined) return undefined
  if (!Array.isArray(input) || !input.length || input.length > GAMES.length) {
    fail('games', `games must be a list of 1 to ${GAMES.length} game keys.`)
    return undefined
  }
  const out: Game[] = []
  for (const [i, g] of input.entries()) {
    if (!GAMES.includes(g as Game)) fail(`games.${i}`, `${String(g)} is not a game. Use one of ${GAMES.join(', ')}.`)
    else if (out.includes(g as Game)) fail(`games.${i}`, `${g} is listed twice.`)
    else out.push(g as Game)
  }
  return out
}

function validateDomains(input: unknown, field: string, max: number, fail: (path: string, message: string) => void): string[] | undefined {
  if (input === undefined) return undefined
  if (!Array.isArray(input) || !input.length || input.length > max) {
    fail(field, `${field} must be a list of 1 to ${max} domains.`)
    return undefined
  }
  const out: string[] = []
  for (const [i, d] of input.entries()) {
    const v = typeof d === 'string' ? d.trim().toLowerCase() : ''
    if (!DOMAIN_RE.test(v)) fail(`${field}.${i}`, `${String(d)} is not a domain like images.example.net or *.example.net.`)
    else if (!out.includes(v)) out.push(v)
  }
  return out
}

function validateRcon(input: unknown, fail: (path: string, message: string) => void): RconProfile[] | undefined {
  if (input === undefined) return undefined
  const list = isObj(input) ? [input] : input
  if (!Array.isArray(list) || !list.length || list.length > 16) {
    fail('rcon', 'rcon must be a profile or a list of 1 to 16 profiles.')
    return undefined
  }
  const out: RconProfile[] = []
  const vars = (v: unknown, at: string, required: boolean) => {
    if (v === undefined && !required) return undefined
    if (!Array.isArray(v) || (required && !v.length) || v.length > 8 || !v.every((x) => typeof x === 'string' && VAR_RE.test(x))) {
      fail(at, `${at} must list ${required ? '1' : '0'} to 8 startup variable names like RCON_PASSWORD.`)
      return undefined
    }
    return [...new Set(v as string[])]
  }
  for (const [i, p] of list.entries()) {
    const at = Array.isArray(input) ? `rcon.${i}` : 'rcon'
    if (!isObj(p)) {
      fail(at, `${at} must be an object with protocol and passwordVar.`)
      continue
    }
    for (const k of Object.keys(p)) if (!['protocol', 'portVar', 'passwordVar', 'games'].includes(k)) fail(`${at}.${k}`, `${at}.${k} is not a field. Use protocol, portVar, passwordVar or games.`)
    if (!RCON_PROTOCOLS.includes(p.protocol as RconProtocol)) fail(`${at}.protocol`, `${at}.protocol must be one of ${RCON_PROTOCOLS.join(', ')}.`)
    const portVar = vars(p.portVar, `${at}.portVar`, false)
    const passwordVar = vars(p.passwordVar, `${at}.passwordVar`, true)
    let games: Game[] | undefined
    if (p.games !== undefined) {
      if (!Array.isArray(p.games) || !p.games.length || !p.games.every((g) => GAMES.includes(g as Game))) fail(`${at}.games`, `${at}.games must list game keys like rust or gmod.`)
      else games = [...new Set(p.games as Game[])]
    }
    if (passwordVar && RCON_PROTOCOLS.includes(p.protocol as RconProtocol)) out.push({ protocol: p.protocol as RconProtocol, ...(portVar ? { portVar } : {}), passwordVar, ...(games ? { games } : {}) })
  }
  return out.length ? out : undefined
}

export function rconProfile(m: Pick<PluginManifest, 'rcon'>, game: string): RconProfile | null {
  const list = m.rcon ?? []
  return list.find((p) => p.games?.includes(game as Game)) ?? list.find((p) => !p.games) ?? null
}

export function safePattern(v: unknown): RegExp | null {
  if (typeof v !== 'string' || !v || v.length > 200) return null
  if (/\\[1-9k]|\(\?<?[=!]|\(\?<[A-Za-z]/.test(v)) return null
  if (/\([^)]*[+*][^)]*\)[+*{]/.test(v)) return null
  try {
    return new RegExp(v, 'i')
  } catch {
    return null
  }
}

function validateMatch(input: unknown, fail: (path: string, message: string) => void): ServerMatch | undefined {
  if (input === undefined) return undefined
  if (!isObj(input) || !Object.keys(input).length) {
    fail('match', 'match must be an object with egg, image or startup.')
    return undefined
  }
  const out: ServerMatch = {}
  for (const [k, v] of Object.entries(input)) {
    if (!MATCH_KEYS.includes(k as never)) fail(`match.${k}`, `match.${k} is not a field. Use egg, image or startup.`)
    else if (!safePattern(v)) fail(`match.${k}`, `match.${k} must be a regular expression up to 200 characters, without backreferences, lookarounds or nested repeats.`)
    else out[k as keyof ServerMatch] = v as string
  }
  return out
}

function validateSettings(input: unknown, fail: (path: string, message: string) => void): SettingDef[] {
  if (input === undefined) return []
  if (!Array.isArray(input)) {
    fail('settings', 'settings must be a list.')
    return []
  }
  if (input.length > 50) fail('settings', 'A plugin can have at most 50 settings.')
  const out: SettingDef[] = []
  const keys = new Set<string>()
  for (const [i, s] of input.entries()) {
    const at = `settings.${i}`
    if (!isObj(s)) {
      fail(at, `${at} must be an object.`)
      continue
    }
    const key = s.key
    if (typeof key !== 'string' || !SETTING_KEY_RE.test(key)) {
      fail(`${at}.key`, 'Each setting needs a key of letters, digits and underscores, starting with a lowercase letter.')
      continue
    }
    if (keys.has(key)) fail(`${at}.key`, `The setting ${key} is listed twice.`)
    keys.add(key)
    const type = s.type as SettingType
    if (!SETTING_TYPES.includes(type)) {
      fail(`${at}.type`, `${at}.type must be one of ${SETTING_TYPES.join(', ')}.`)
      continue
    }
    if (!text(s.label, 64)) fail(`${at}.label`, `${at}.label is required and must be at most 64 characters.`)
    if (s.description !== undefined && !text(s.description, 300)) fail(`${at}.description`, `${at}.description must be at most 300 characters.`)
    const allowedKeys = ['key', 'type', 'label', 'description', 'scope', ...(type === 'secret' || type === 'host' ? [] : ['default']), ...(type === 'host' ? ['for'] : []), ...(type === 'number' ? ['min', 'max'] : []), ...(type === 'select' ? ['options'] : [])]
    for (const k of Object.keys(s)) if (!allowedKeys.includes(k)) fail(`${at}.${k}`, type === 'secret' && k === 'default' ? 'Secret settings cannot have a default.' : type === 'host' && k === 'default' ? 'Host settings cannot have a default. List hosts you always need in network or images.' : `${at}.${k} is not a field for a ${type} setting.`)
    if (s.scope !== undefined && !SETTING_SCOPES.includes(s.scope as SettingScope)) fail(`${at}.scope`, `${at}.scope must be panel or server.`)
    const common = { key, label: String(s.label ?? '').trim(), ...(typeof s.description === 'string' ? { description: s.description.trim() } : {}), ...(s.scope === 'server' ? { scope: 'server' as const } : {}) }
    const d = s.default
    switch (type) {
      case 'text':
      case 'color':
        if (d !== undefined && (typeof d !== 'string' || d.length > 1000)) fail(`${at}.default`, `${at}.default must be text.`)
        if (type === 'color' && typeof d === 'string' && !/^#[0-9a-fA-F]{6}$/.test(d)) fail(`${at}.default`, `${at}.default must be a colour like #2563ff.`)
        out.push({ ...common, type, ...(typeof d === 'string' ? { default: d } : {}) })
        break
      case 'number': {
        const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v)
        if (s.min !== undefined && !num(s.min)) fail(`${at}.min`, `${at}.min must be a number.`)
        if (s.max !== undefined && !num(s.max)) fail(`${at}.max`, `${at}.max must be a number.`)
        if (num(s.min) && num(s.max) && (s.min as number) > (s.max as number)) fail(`${at}.min`, `${at}.min must not be above max.`)
        if (d !== undefined && !num(d)) fail(`${at}.default`, `${at}.default must be a number.`)
        else if (num(d) && ((num(s.min) && (d as number) < (s.min as number)) || (num(s.max) && (d as number) > (s.max as number)))) fail(`${at}.default`, `${at}.default must be between min and max.`)
        out.push({ ...common, type, ...(num(d) ? { default: d as number } : {}), ...(num(s.min) ? { min: s.min as number } : {}), ...(num(s.max) ? { max: s.max as number } : {}) })
        break
      }
      case 'toggle':
        if (d !== undefined && typeof d !== 'boolean') fail(`${at}.default`, `${at}.default must be true or false.`)
        out.push({ ...common, type, ...(typeof d === 'boolean' ? { default: d } : {}) })
        break
      case 'select': {
        const options: { value: string; label: string }[] = []
        if (!Array.isArray(s.options) || !s.options.length || s.options.length > 100) fail(`${at}.options`, `${at}.options must list 1 to 100 choices.`)
        else
          for (const [j, o] of s.options.entries()) {
            if (!isObj(o) || !text(o.value, 100) || !text(o.label, 64)) fail(`${at}.options.${j}`, 'Each option needs a value and a label.')
            else if (options.some((x) => x.value === o.value)) fail(`${at}.options.${j}`, `The option ${o.value} is listed twice.`)
            else options.push({ value: String(o.value), label: String(o.label) })
          }
        if (d !== undefined && !options.some((o) => o.value === d)) fail(`${at}.default`, `${at}.default must be one of the options.`)
        out.push({ ...common, type, options, ...(typeof d === 'string' ? { default: d } : {}) })
        break
      }
      case 'secret':
        out.push({ ...common, type })
        break
      case 'host': {
        if (s.scope === 'server') fail(`${at}.scope`, 'Host settings are for the whole panel, because only an admin may let a plugin reach another host.')
        const uses = s.for === undefined ? ['network'] : s.for
        if (!Array.isArray(uses) || !uses.length || !uses.every((u) => HOST_USES.includes(u as HostUse))) fail(`${at}.for`, `${at}.for must list ${HOST_USES.join(' or ')}.`)
        else out.push({ ...common, type, for: [...new Set(uses as HostUse[])] })
        break
      }
    }
  }
  return out
}

export function settingHost(v: unknown): string | null {
  if (typeof v !== 'string' || !v.trim() || v.length > 1000) return null
  const raw = v.trim()
  if (/[\s\\*]/.test(raw)) return null
  try {
    const u = new URL(raw.includes('://') ? raw : `https://${raw}`)
    const host = u.hostname.toLowerCase().replace(/\.$/, '')
    return u.protocol === 'https:' && !u.username && !u.password && !u.port && !host.includes('*') && DOMAIN_RE.test(host) ? host : null
  } catch {
    return null
  }
}

export function checkSetting(def: SettingDef, v: unknown): { ok: true; value: unknown } | { ok: false; message: string } {
  if (v === null) return { ok: true, value: null }
  switch (def.type) {
    case 'text':
    case 'secret':
      if (typeof v !== 'string' || v.length > (def.type === 'secret' ? 4096 : 1000)) return { ok: false, message: `${def.key} must be text up to ${def.type === 'secret' ? 4096 : 1000} characters.` }
      return { ok: true, value: def.type === 'text' ? v.trim() : v }
    case 'host':
      if (typeof v === 'string' && !v.trim()) return { ok: true, value: null }
      if (!settingHost(v)) return { ok: false, message: `${def.key} must be a host like maps.example.com or an https address on it, without a port, user name or password.` }
      return { ok: true, value: (v as string).trim() }
    case 'color':
      if (typeof v !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(v.trim())) return { ok: false, message: `${def.key} must be a colour like #2563ff.` }
      return { ok: true, value: v.trim().toLowerCase() }
    case 'number':
      if (typeof v !== 'number' || !Number.isFinite(v)) return { ok: false, message: `${def.key} must be a number.` }
      if ((def.min !== undefined && v < def.min) || (def.max !== undefined && v > def.max)) return { ok: false, message: `${def.key} must be between ${def.min ?? 'any'} and ${def.max ?? 'any'}.` }
      return { ok: true, value: v }
    case 'toggle':
      if (typeof v !== 'boolean') return { ok: false, message: `${def.key} must be true or false.` }
      return { ok: true, value: v }
    case 'select':
      if (typeof v !== 'string' || !def.options.some((o) => o.value === v)) return { ok: false, message: `${def.key} must be one of ${def.options.map((o) => o.value).join(', ')}.` }
      return { ok: true, value: v }
  }
}

export function domainAllowed(host: string, allow: readonly string[]) {
  const h = host.toLowerCase().replace(/\.$/, '')
  return allow.some((d) => (d.startsWith('*.') ? h.endsWith(d.slice(1)) && h.length > d.length - 1 : h === d))
}
