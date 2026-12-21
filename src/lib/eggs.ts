import { sql, type Sql } from './db'
import { bad, conflict } from './http'

export type TemplateVariable = {
  env: string
  name: string
  description: string
  defaultValue: string
  rules: string
  userViewable: boolean
  userEditable: boolean
}

export type TemplateImage = { label: string; image: string }

export type TemplateInput = {
  game: string
  software: string
  name: string
  description: string
  author: string
  images: TemplateImage[]
  startup: string
  stop: string
  configFiles: Record<string, unknown>
  configStartup: Record<string, unknown>
  configLogs: Record<string, unknown>
  installImage: string | null
  installEntrypoint: string | null
  installScript: string | null
  features: string[]
  fileDenylist: string[]
  variables: TemplateVariable[]
  source: unknown
  runAs?: string | null
  defaults?: TemplateDefaults
}

export type TemplateDefaults = { memoryMiB?: number; cpuPct?: number; diskMiB?: number }

export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
export const GAME_ID = /^[a-z0-9][a-z0-9_-]{0,39}$/
export const SOFTWARE_ID = /^[a-z0-9][a-z0-9_.-]{0,39}$/
export const EGG_VERSIONS = ['PTDL_v1', 'PTDL_v2', 'PLCN_v1', 'PLCN_v2', 'PLCN_v3']
const LONG = 65_535

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)

function addImage(out: TemplateImage[], label: unknown, image: unknown) {
  if (typeof image !== 'string' || !image.trim()) return
  const i = image.trim()
  const l = typeof label === 'string' && label.trim() ? label.trim() : i
  if (out.some((x) => x.image === i || x.label === l)) return
  out.push({ label: l, image: i })
}

export function imageList(v: unknown): TemplateImage[] {
  const out: TemplateImage[] = []
  if (Array.isArray(v)) {
    for (const x of v) {
      if (typeof x === 'string') addImage(out, x, x)
      else if (isObj(x)) addImage(out, x.label, x.image)
    }
  } else if (isObj(v)) for (const [label, image] of Object.entries(v)) addImage(out, label, image)
  return out
}

function eggImages(raw: Record<string, any>) {
  const out: TemplateImage[] = []
  if (isObj(raw.docker_images)) for (const [k, v] of Object.entries(raw.docker_images)) addImage(out, k, v)
  for (const v of strings(raw.images)) addImage(out, v, v)
  if (typeof raw.image === 'string') addImage(out, raw.image, raw.image)
  return out
}

function embedded(v: unknown): Record<string, unknown> {
  if (typeof v === 'string') {
    if (!v.trim()) return {}
    try {
      const parsed = JSON.parse(v)
      return isObj(parsed) ? parsed : {}
    } catch {
      return {}
    }
  }
  return isObj(v) ? v : {}
}

const stringish = (v: unknown) => (v === null || v === undefined ? '' : typeof v === 'string' ? v : typeof v === 'object' ? JSON.stringify(v) : String(v))
const boolish = (v: unknown, fallback = true) => (v === undefined ? fallback : typeof v === 'boolean' ? v : typeof v === 'number' ? v !== 0 : v === '1' || v === 'true')
const valueish = (v: unknown) => (typeof v === 'boolean' ? (v ? '1' : '0') : stringish(v))
const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
const rules = (v: unknown) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string').join('|') : stringish(v))

export const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'custom'

const games: [RegExp, string][] = [
  [/\b(paper|purpur|spigot|bukkit|forge|neoforge|fabric|quilt|vanilla minecraft|minecraft|velocity|bungee|waterfall|sponge|folia|bedrock|nukkit|pocketmine)\b/i, 'minecraft'],
  [/\brust\b/i, 'rust'],
  [/\b(fivem|redm|cfx)\b/i, 'fivem'],
  [/\b(garry'?s mod|gmod)\b/i, 'gmod'],
  [/\bvalheim\b/i, 'valheim'],
  [/\b(terraria|tshock)\b/i, 'terraria'],
  [/\bpalworld\b/i, 'palworld'],
  [/\b(ark)\b/i, 'ark'],
  [/\b(counter-strike|cs2|csgo)\b/i, 'cs2'],
  [/\b(discord|node\.?js|python|bun)\b/i, 'discord'],
]

export function guessGame(name: string, features: string[]) {
  if (features.some((f) => ['eula', 'java_version'].includes(f))) return 'minecraft'
  for (const [re, game] of games) if (re.test(name)) return game
  return 'generic'
}

const pelicanPaths: [RegExp, string][] = [
  [/(\{\{\s*server\.)allocations\.default\./g, '$1build.default.'],
  [/(\{\{\s*server\.)environment\./g, '$1build.env.'],
]

function oldPaths<T>(v: T): T {
  if (typeof v === 'string') return pelicanPaths.reduce((s, [re, to]) => s.replace(re, to), v as string) as T
  if (Array.isArray(v)) return v.map(oldPaths) as T
  if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, oldPaths(x)])) as T
  return v
}

export function startCommands(raw: Record<string, any>): [string, string][] {
  const given = raw.startup_commands
  const list: [string, unknown][] = Array.isArray(given) ? given.map((x, i) => [String(i + 1), x]) : isObj(given) ? Object.entries(given) : []
  const out = list.filter((x): x is [string, string] => typeof x[1] === 'string' && !!x[1].trim())
  const first = out.findIndex(([k]) => k === 'Default')
  return first > 0 ? [out[first]!, ...out.filter((_, i) => i !== first)] : out
}

const sorted = (vars: unknown[]) => (vars.length && vars.every((v) => isObj(v) && typeof v.sort === 'number') ? [...(vars as { sort: number }[])].sort((a, b) => a.sort - b.sort) : vars)

export function fromEgg(raw: unknown, hint: { game?: string; software?: string } = {}): TemplateInput {
  if (!isObj(raw)) throw bad('That is not an egg. Use the file that Pterodactyl or Pelican exports.', 'egg')
  const version = raw.meta?.version
  if (typeof version !== 'string' || !EGG_VERSIONS.includes(version)) throw bad(`That is not an egg this panel can read. It says ${typeof version === 'string' && version ? `its format is ${version.slice(0, 40)}` : 'nothing about its format'}, and the panel reads ${EGG_VERSIONS.join(', ')}.`, 'egg')
  const pelican = version.startsWith('PLCN_')
  const paths = <T>(v: T): T => (pelican ? oldPaths(v) : v)
  const images = eggImages(pelican ? { ...raw, image: undefined } : raw)
  if (!images.length) throw bad('The egg has no Docker images.', 'egg')
  const name = stringish(raw.name).trim()
  if (!name) throw bad('The egg has no name.', 'egg')
  const startup = paths(stringish(raw.startup).trim() || startCommands(raw)[0]?.[1].trim() || '')
  if (!startup) throw bad('The egg has no startup command.', 'egg')
  const config = isObj(raw.config) ? raw.config : {}
  const startupCfg = embedded(config.startup)
  const install = isObj(raw.scripts?.installation) ? raw.scripts.installation : {}
  const script = stringish(install.script)
  const features = strings(raw.features)
  const vars = sorted(Array.isArray(raw.variables) ? raw.variables : [])
  const seen = new Set<string>()
  const variables: TemplateVariable[] = vars.map((v: unknown, i: number) => {
    if (!isObj(v)) throw bad(`Variable ${i + 1} in the egg is not an object.`, 'egg')
    const env = stringish(v.env_variable).trim()
    if (!ENV_NAME.test(env)) throw bad(`The egg variable ${stringish(v.name) || i + 1} has a name (${env || 'empty'}) that can not be used. Names have letters, numbers and _, and do not start with a number.`, 'egg')
    if (seen.has(env)) throw bad(`The egg lists ${env} twice.`, 'egg')
    seen.add(env)
    return {
      env,
      name: stringish(v.name).trim().slice(0, 191) || env,
      description: stringish(v.description),
      defaultValue: valueish(v.default_value),
      rules: rules(isObj(v.rules) && !Object.keys(v.rules).length ? '' : v.rules),
      userViewable: boolish(v.user_viewable),
      userEditable: boolish(v.user_editable),
    }
  })
  return {
    game: hint.game || guessGame(name, features),
    software: hint.software || slug(name),
    name: name.slice(0, 191),
    description: stringish(raw.description),
    author: stringish(raw.author),
    images,
    startup,
    stop: stringish(config.stop) || '^C',
    configFiles: paths(embedded(config.files)),
    configStartup: startupCfg,
    configLogs: embedded(config.logs),
    installImage: script.trim() ? stringish(install.container) || 'ghcr.io/pterodactyl/installers:alpine' : null,
    installEntrypoint: script.trim() ? stringish(install.entrypoint) || 'ash' : null,
    installScript: script.trim() ? script.replace(/\r\n/g, '\n') : null,
    features,
    fileDenylist: strings(raw.file_denylist),
    variables,
    source: raw,
  }
}

const signals: Record<string, string> = { SIGINT: '^C', SIGKILL: '^^C', SIGTERM: '^X' }

function orderedLike(images: TemplateImage[], order: TemplateImage[]) {
  const at = (x: TemplateImage) => {
    const i = order.findIndex((o) => o.label === x.label && o.image === x.image)
    return i === -1 ? order.length : i
  }
  return images.map((x, i) => ({ x, i })).sort((a, b) => at(a.x) - at(b.x) || a.i - b.i).map(({ x }) => x)
}

export function fromParsed(parsed: unknown, egg: unknown, hint: { game?: string; software?: string } = {}): TemplateInput {
  if (!isObj(parsed)) throw bad('The node could not read that egg.', 'egg')
  const stop = isObj(parsed.stop) ? (parsed.stop.type === 'command' ? stringish(parsed.stop.value) : (signals[stringish(parsed.stop.value)] ?? '^C')) : '^C'
  const install = isObj(parsed.install) ? parsed.install : null
  const features = strings(parsed.features)
  const name = stringish(parsed.name).trim()
  if (!name) throw bad('The egg has no name.', 'egg')
  return {
    game: hint.game || guessGame(name, features),
    software: hint.software || slug(name),
    name,
    description: stringish(parsed.description),
    author: stringish(parsed.author),
    images: orderedLike(imageList(parsed.images), isObj(egg) ? eggImages(egg) : []),
    startup: stringish(parsed.startup),
    stop,
    configFiles: isObj(parsed.config_files) ? parsed.config_files : {},
    configStartup: { done: strings(parsed.done) },
    configLogs: isObj(parsed.logs) ? parsed.logs : {},
    installImage: install ? stringish(install.image) : null,
    installEntrypoint: install ? stringish(install.entrypoint) : null,
    installScript: install ? stringish(install.script) : null,
    features,
    fileDenylist: strings(parsed.file_denylist),
    variables: (Array.isArray(parsed.variables) ? parsed.variables : []).filter(isObj).map((v: Record<string, any>) => ({
      env: stringish(v.env_variable),
      name: stringish(v.name) || stringish(v.env_variable),
      description: stringish(v.description),
      defaultValue: stringish(v.default_value),
      rules: stringish(v.rules),
      userViewable: boolish(v.user_viewable),
      userEditable: boolish(v.user_editable),
    })),
    source: egg,
  }
}

function textField(v: unknown, field: string, max: number, optional = false) {
  if (v === undefined || v === null || v === '') {
    if (optional) return ''
    throw bad(`${field} is required.`, field)
  }
  if (typeof v !== 'string') throw bad(`${field} must be text.`, field)
  if (v.length > max) throw bad(`${field} must be at most ${max} characters.`, field)
  return v
}

const listOf = (v: unknown, field: string) => {
  if (v === undefined || v === null) return []
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw bad(`${field} must be a list of text.`, field)
  if (v.length > 1000 || v.some((x) => x.length > 1000)) throw bad(`${field} is too long.`, field)
  return v as string[]
}

const caps = { memoryMiB: 2_000_000_000, cpuPct: 100_000, diskMiB: 2_000_000_000 } as const

export function defaultsOf(v: unknown): TemplateDefaults {
  if (v === undefined || v === null) return {}
  if (!isObj(v)) throw bad('defaults must be an object.', 'defaults')
  const out: TemplateDefaults = {}
  for (const k of Object.keys(caps) as (keyof typeof caps)[]) {
    const n = v[k]
    if (n === undefined || n === null || n === '') continue
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > caps[k]) throw bad(`defaults.${k} must be a whole number from 1 to ${caps[k]}.`, `defaults.${k}`)
    out[k] = n
  }
  return out
}

export function runAsOf(v: unknown) {
  if (v === undefined || v === null || v === '') return null
  if (typeof v !== 'string' || !/^[0-9]{1,10}(:[0-9]{1,10})?$/.test(v.trim())) throw bad('The container user must be a number, or two with a colon, like 988 or 988:988.', 'runAs')
  return v.trim()
}

const objOf = (v: unknown, field: string) => {
  if (v === undefined || v === null) return {}
  if (!isObj(v)) throw bad(`${field} must be an object.`, field)
  return v
}

export function templateInput(b: Record<string, unknown>): TemplateInput {
  const imagesRaw = b.images
  const images: TemplateImage[] = []
  const entries: [unknown, unknown][] = Array.isArray(imagesRaw) ? imagesRaw.map((i) => (isObj(i) ? [i.label, i.image] : [undefined, undefined])) : isObj(imagesRaw) ? Object.entries(imagesRaw) : []
  for (const [i, [label, image]] of entries.entries()) {
    if (typeof image !== 'string' || !image.trim()) throw bad('Each image needs an image name.', `images.${i}`)
    if (image.length > 255 || (typeof label === 'string' && label.length > 255)) throw bad('Image names and labels must be at most 255 characters.', `images.${i}`)
    const before = images.length
    addImage(images, label, image)
    if (images.length === before) throw bad(`${typeof label === 'string' && label.trim() ? label.trim() : image.trim()} is listed twice.`, `images.${i}`)
  }
  if (!images.length) throw bad('Add at least one Docker image.', 'images')
  const vars = b.variables === undefined ? [] : b.variables
  if (!Array.isArray(vars)) throw bad('variables must be a list.', 'variables')
  if (vars.length > 1000) throw bad('A template can have at most 1000 variables.', 'variables')
  const seen = new Set<string>()
  const variables = vars.map((v, i): TemplateVariable => {
    if (!isObj(v)) throw bad(`Variable ${i + 1} must be an object.`, 'variables')
    const env = textField(v.env, `variables.${i}.env`, 191).trim()
    if (!ENV_NAME.test(env)) throw bad(`${env} can not be used as a name. Use letters, numbers and _, like SERVER_JARFILE, and do not start with a number.`, `variables.${i}.env`)
    if (seen.has(env)) throw bad(`${env} is listed twice.`, `variables.${i}.env`)
    seen.add(env)
    return {
      env,
      name: textField(v.name, `variables.${i}.name`, 191).trim(),
      description: textField(v.description, `variables.${i}.description`, LONG, true),
      defaultValue: textField(v.defaultValue, `variables.${i}.defaultValue`, LONG, true),
      rules: textField(v.rules, `variables.${i}.rules`, LONG, true),
      userViewable: v.userViewable === undefined ? true : !!v.userViewable,
      userEditable: v.userEditable === undefined ? true : !!v.userEditable,
    }
  })
  const script = textField(b.installScript, 'installScript', 1_000_000, true)
  const game = textField(b.game, 'game', 40).trim()
  const software = textField(b.software, 'software', 40).trim()
  if (!GAME_ID.test(game)) throw bad('game must be lowercase letters, numbers and dashes.', 'game')
  if (!SOFTWARE_ID.test(software)) throw bad('software must be lowercase letters, numbers and dashes.', 'software')
  return {
    game,
    software,
    name: textField(b.name, 'name', 191).trim(),
    description: textField(b.description, 'description', LONG, true),
    author: textField(b.author, 'author', 191, true),
    images,
    startup: textField(b.startup, 'startup', LONG).trim(),
    stop: textField(b.stop, 'stop', 255, true) || '^C',
    configFiles: objOf(b.configFiles, 'configFiles'),
    configStartup: objOf(b.configStartup, 'configStartup'),
    configLogs: objOf(b.configLogs, 'configLogs'),
    installImage: script ? textField(b.installImage, 'installImage', 255, true) || 'ghcr.io/pterodactyl/installers:alpine' : null,
    installEntrypoint: script ? textField(b.installEntrypoint, 'installEntrypoint', 191, true) || 'ash' : null,
    installScript: script || null,
    features: listOf(b.features, 'features'),
    fileDenylist: listOf(b.fileDenylist, 'fileDenylist'),
    variables,
    source: null,
    ...('runAs' in b ? { runAs: runAsOf(b.runAs) } : {}),
    ...('defaults' in b ? { defaults: defaultsOf(b.defaults) } : {}),
  }
}

export function renamesIn(raw: unknown, variables: TemplateVariable[]): [from: string, to: string][] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap((v, i): [string, string][] => {
    const was = isObj(v) && typeof v.was === 'string' ? v.was : ''
    const now = variables[i]?.env
    return was && now && was !== now && ENV_NAME.test(was) ? [[was, now]] : []
  })
}

async function renameVariables(db: Sql, id: string, renames: [string, string][]) {
  const from = renames.map(([a]) => a)
  if (new Set(from).size !== from.length) throw bad('Two variables say they had the same name before.', 'variables')
  if (!renames.length) return
  await db`delete from template_variables where template_id = ${id} and env = any(${sql.array(renames.map(([, b]) => b), 'TEXT')}) and not (env = any(${sql.array(from, 'TEXT')}))`
  for (const [i, [a]] of renames.entries()) await db`update template_variables set env = ${`_renaming_${i}_`} where template_id = ${id} and env = ${a}`
  for (const [i, [, b]] of renames.entries()) await db`update template_variables set env = ${b} where template_id = ${id} and env = ${`_renaming_${i}_`}`
}

export async function saveTemplate(db: Sql, t: TemplateInput, id?: string, renames: [string, string][] = []): Promise<string> {
  const clash = await db`select id::text from templates where game = ${t.game} and software = ${t.software} and name = ${t.name} and (${id ?? null}::bigint is null or id <> ${id ?? null}::bigint)`
  if (clash.length) throw conflict(`There is already a ${t.game} template called ${t.name} for ${t.software}.`)
  let tid = id
  if (tid) {
    await db`update templates set game = ${t.game}, software = ${t.software}, name = ${t.name}, description = ${t.description}, author = ${t.author}, images = ${t.images},
      startup = ${t.startup}, stop = ${t.stop}, config_files = ${t.configFiles}, config_startup = ${t.configStartup}, config_logs = ${t.configLogs},
      install_image = ${t.installImage}, install_entry = ${t.installEntrypoint}, install_script = ${t.installScript}, features = ${t.features}, file_denylist = ${t.fileDenylist},
      source = coalesce(${t.source ?? null}, source), updated_at = now() where id = ${tid}`
    await renameVariables(db, tid, renames)
  } else {
    const [row] = await db`insert into templates (game, software, name, description, author, images, startup, stop, config_files, config_startup, config_logs, install_image, install_entry, install_script, features, file_denylist, source)
      values (${t.game}, ${t.software}, ${t.name}, ${t.description}, ${t.author}, ${t.images}, ${t.startup}, ${t.stop}, ${t.configFiles}, ${t.configStartup}, ${t.configLogs}, ${t.installImage}, ${t.installEntrypoint}, ${t.installScript}, ${t.features}, ${t.fileDenylist}, ${t.source ?? null})
      returning id::text`
    tid = row.id as string
  }
  if (t.runAs !== undefined) await db`update templates set run_as = ${t.runAs} where id = ${tid}`
  if (t.defaults !== undefined) await db`update templates set defaults = ${t.defaults} where id = ${tid}`
  const keep = t.variables.map((v) => v.env)
  await db`delete from template_variables where template_id = ${tid} and not (env = any(${keep}))`
  for (const [i, v] of t.variables.entries()) {
    await db`insert into template_variables (template_id, env, name, description, default_value, rules, user_viewable, user_editable, sort)
      values (${tid}, ${v.env}, ${v.name}, ${v.description}, ${v.defaultValue}, ${v.rules}, ${v.userViewable}, ${v.userEditable}, ${i})
      on conflict (template_id, env) do update set name = excluded.name, description = excluded.description, default_value = excluded.default_value,
        rules = excluded.rules, user_viewable = excluded.user_viewable, user_editable = excluded.user_editable, sort = excluded.sort`
  }
  return tid!
}

export async function importEgg(raw: unknown, hint: { game?: string; software?: string } = {}, db: Sql = sql) {
  const t = fromEgg(raw, hint)
  return { id: await db.begin((tx) => saveTemplate(tx, t)), template: t }
}
