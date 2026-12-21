import type { TemplateChange, TemplatePart } from '../../contract/types'
import { EGG_VERSIONS, fromEgg, GAME_ID, runAsOf, SOFTWARE_ID, startCommands, templateInput, type TemplateInput, type TemplateVariable } from './eggs'
import { gameFor } from './games'
import { bad } from './http'
import { check } from './rules'

export const MAX_EGG = 2 * 1024 * 1024
const MAX_VALUES = 40_000
const MAX_TEXT = 4 * 1024 * 1024
const MAX_DEPTH = 40

type Obj = Record<string, any>
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)

const picture = (k: string, v: unknown) => (k === 'icon' || k === 'image') && typeof v === 'string' && v.startsWith('data:')

export function plain(v: unknown): unknown {
  let values = 0
  let text = 0
  const tooBig = () => bad('That egg is too big or nested too deeply to read.', 'egg')
  const count = (s: string) => {
    if ((text += s.length) > MAX_TEXT) throw tooBig()
    return s
  }
  const walk = (x: unknown, depth: number): unknown => {
    if (++values > MAX_VALUES || depth > MAX_DEPTH) throw tooBig()
    if (typeof x === 'string') return count(x.replaceAll('\0', ''))
    if (typeof x === 'number') return Number.isFinite(x) ? x : null
    if (typeof x === 'boolean' || x === null || x === undefined) return x ?? null
    if (x instanceof Date) return Number.isNaN(x.getTime()) ? null : x.toISOString()
    if (Array.isArray(x)) return x.map((y) => walk(y, depth + 1))
    if (typeof x !== 'object') return null
    const out: Obj = {}
    for (const [k, y] of Object.entries(x)) if (k !== '__proto__' && !(depth === 0 && picture(k, y))) out[count(k.replaceAll('\0', ''))] = walk(y, depth + 1)
    return out
  }
  return walk(v, 0)
}

export function parseEgg(text: string): unknown {
  if (new TextEncoder().encode(text).length > MAX_EGG) throw bad(`That file is over the ${MAX_EGG / 1024 / 1024} MB limit for eggs.`, 'egg')
  const s = text.replace(/^\uFEFF/, '')
  if (!s.trim()) throw bad('That file is empty.', 'egg')
  if (/^\s*</.test(s)) throw bad('That is a web page, not an egg. Use the link to the raw file.', 'egg')
  const json = /^\s*[[{]/.test(s)
  try {
    return json ? JSON.parse(s) : Bun.YAML.parse(s)
  } catch {
    throw bad(json ? 'That file is not complete JSON.' : 'That file is not JSON or YAML that can be read.', 'egg')
  }
}

const unreadable = (v: unknown) => {
  if (typeof v !== 'string' || !v.trim()) return false
  try {
    const x = JSON.parse(v)
    return !isObj(x) && !(Array.isArray(x) && !x.length)
  } catch {
    return true
  }
}

const parsers = ['properties', 'yaml', 'yml', 'json', 'ini', 'toml', 'xml', 'file']
const some = (list: string[], n = 6) => (list.length > n ? `${list.slice(0, n).join(', ')} and ${list.length - n} more` : list.join(', '))

export function emptyDefaults(vars: TemplateVariable[]) {
  return vars.filter((v) => check(v.defaultValue, v.rules, v.name) !== null).map((v) => v.name)
}

export function notesOn(egg: Obj, t: TemplateInput): string[] {
  const out: string[] = []
  const starts = startCommands(egg)
  if (!(typeof egg.startup === 'string' && egg.startup.trim()) && starts.length > 1) out.push(`It has ${starts.length} start commands: ${some(starts.map(([k]) => k))}. ${starts[0]![0]} is used.`)
  const config = isObj(egg.config) ? egg.config : {}
  const lost = [['files', 'config file rules'], ['startup', 'text that says a server is ready'], ['logs', 'log settings']].filter(([k]) => unreadable(config[k!])).map(([, n]) => n!)
  if (lost.length) out.push(`A part of it could not be read and is left out: ${lost.join(', ')}.`)
  const odd = [...new Set(Object.values(t.configFiles).map((f) => (isObj(f) ? String(f.parser) : 'nothing')).filter((p) => !parsers.includes(p)))]
  if (odd.length) out.push(`It uses config formats the node does not know: ${some(odd)}.`)
  const need = emptyDefaults(t.variables)
  if (need.length) out.push(`Needs a value before a server can start with it: ${some(need)}.`)
  if (!t.installScript) out.push('It has no install script, so new servers start with an empty folder.')
  return out
}

function dropRepeats(egg: Obj): string[] {
  if (!Array.isArray(egg.variables)) return []
  const names = egg.variables.map((v) => (isObj(v) && typeof v.env_variable === 'string' ? v.env_variable.trim() : ''))
  const twice = [...new Set(names.filter((n, i) => n && names.indexOf(n) !== i))]
  if (twice.length) egg.variables = egg.variables.filter((_, i) => !names[i] || names.lastIndexOf(names[i]!) === i)
  return twice
}

export type ReadEgg = { egg: Obj; template: TemplateInput; notes: string[] }

export function readEgg(raw: unknown, hint: { game?: string; software?: string } = {}): ReadEgg {
  const egg = plain(typeof raw === 'string' ? parseEgg(raw) : raw)
  if (!isObj(egg)) throw bad('That is not an egg. Use the file that Pterodactyl or Pelican exports.', 'egg')
  const own = isObj(egg.imperium) ? egg.imperium : {}
  const game = hint.game || (typeof own.game === 'string' && GAME_ID.test(own.game) ? own.game : undefined)
  const software = hint.software || (typeof own.software === 'string' && SOFTWARE_ID.test(own.software) ? own.software : undefined)
  const twice = dropRepeats(egg)
  const t = fromEgg(egg, { game, software })
  if (!game) t.game = gameFor(t.name, t.features)
  if (typeof own.author === 'string') t.author = own.author
  const template: TemplateInput = { ...templateInput(t as unknown as Obj), source: egg }
  if (own.container_user !== undefined) template.runAs = runAsOf(own.container_user)
  return { egg, template, notes: [...(twice.length ? [`Listed twice, so the last one is used: ${some(twice)}.`] : []), ...notesOn(egg, template)] }
}

const EMAIL = /^[^\s@<>()]+@[^\s@<>()]+\.[^\s@<>()]+$/
const RESERVED = ['SERVER_MEMORY', 'SERVER_IP', 'SERVER_PORT', 'ENV', 'HOME', 'USER', 'STARTUP', 'SERVER_UUID', 'UUID']
const embed = (v: unknown) => JSON.stringify(v ?? {}, null, 4)

export function toEgg(t: TemplateInput, at = new Date()) {
  const link = isObj(t.source) && isObj(t.source.meta) && typeof t.source.meta.update_url === 'string' ? t.source.meta.update_url : null
  const author = t.author.trim()
  return {
    _comment: 'Exported from Imperium. Works in Pterodactyl and Pelican too.',
    meta: { version: 'PTDL_v2', update_url: link },
    exported_at: at.toISOString(),
    name: t.name,
    author: EMAIL.test(author) ? author : 'templates@imperiumpanel.com',
    description: t.description,
    features: t.features,
    docker_images: Object.fromEntries(t.images.map((i) => [i.label, i.image])),
    file_denylist: t.fileDenylist,
    startup: t.startup,
    config: { files: embed(t.configFiles), startup: embed(t.configStartup), logs: embed(t.configLogs), stop: t.stop },
    scripts: { installation: { script: t.installScript ?? '', container: t.installImage ?? 'ghcr.io/pterodactyl/installers:alpine', entrypoint: t.installEntrypoint ?? 'ash' } },
    variables: t.variables
      .filter((v) => !RESERVED.includes(v.env))
      .map((v) => ({ name: v.name, description: v.description, env_variable: v.env, default_value: v.defaultValue, user_viewable: v.userViewable, user_editable: v.userEditable, rules: v.rules || 'nullable|string', field_type: 'text' })),
    imperium: { game: t.game, software: t.software, ...(EMAIL.test(author) ? {} : { author: t.author }), ...(t.runAs ? { container_user: t.runAs } : {}) },
  }
}

const ordered = (v: unknown): unknown => (Array.isArray(v) ? v.map(ordered) : isObj(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, ordered(v[k])])) : v)
const json = (v: unknown) => (isObj(v) && !Object.keys(v).length ? '' : JSON.stringify(ordered(v), null, 2))
const quote = (s: string) => (/[\r\n]/.test(s) || s !== s.trim() ? JSON.stringify(s) : s)

const variableText = (v: TemplateVariable) =>
  [
    v.env,
    `  Name: ${quote(v.name)}`,
    `  Default: ${quote(v.defaultValue)}`,
    `  Rules: ${quote(v.rules)}`,
    `  People can: ${v.userViewable ? (v.userEditable ? 'see and change it' : 'see it') : v.userEditable ? 'change it, but it is hidden' : 'not see it'}`,
    ...(v.description ? [`  Description: ${quote(v.description)}`] : []),
  ].join('\n')

const read: Record<TemplatePart, (t: TemplateInput) => string> = {
  description: (t) => t.description,
  author: (t) => t.author,
  images: (t) => t.images.map((i) => (i.label === i.image ? i.image : `${i.label}: ${i.image}`)).join('\n'),
  startup: (t) => t.startup,
  stop: (t) => t.stop,
  ready: (t) => json(t.configStartup),
  files: (t) => json(t.configFiles),
  logs: (t) => json(t.configLogs),
  install: (t) => (t.installScript ? `Container: ${t.installImage}\nRuns with: ${t.installEntrypoint}\n\n${t.installScript}` : ''),
  features: (t) => [...t.features].sort().join('\n'),
  denylist: (t) => t.fileDenylist.join('\n'),
  variables: (t) => t.variables.map(variableText).join('\n\n'),
}

const fields: Record<TemplatePart, (keyof TemplateInput)[]> = {
  description: ['description'],
  author: ['author'],
  images: ['images'],
  startup: ['startup'],
  stop: ['stop'],
  ready: ['configStartup'],
  files: ['configFiles'],
  logs: ['configLogs'],
  install: ['installImage', 'installEntrypoint', 'installScript'],
  features: ['features'],
  denylist: ['fileDenylist'],
  variables: ['variables'],
}

export const parts = Object.keys(read) as TemplatePart[]

export function changes(from: TemplateInput, to: TemplateInput): TemplateChange[] {
  return parts.flatMap((part) => {
    const before = read[part](from)
    const after = read[part](to)
    return before === after ? [] : [{ part, before, after }]
  })
}

export const changedParts = (from: TemplateInput, to: TemplateInput) => changes(from, to).map((c) => c.part)

function mergeVariables(base: TemplateVariable[], mine: TemplateVariable[], next: TemplateVariable[]) {
  const text = (v?: TemplateVariable) => (v ? variableText(v) : '')
  const at = (list: TemplateVariable[], env: string) => list.find((v) => v.env === env)
  const kept = next.flatMap((n) => {
    const m = at(mine, n.env)
    const b = at(base, n.env)
    if (!b) return [m ?? n]
    if (!m) return []
    return [text(m) === text(b) ? n : m]
  })
  const own = mine.filter((m) => !at(next, m.env) && text(m) !== text(at(base, m.env)))
  return [...kept, ...own]
}

export function merge(current: TemplateInput, next: TemplateInput, keep: readonly TemplatePart[], base: TemplateInput | null): TemplateInput {
  const out = { ...current, source: next.source } as TemplateInput
  for (const part of parts) {
    if (part === 'variables' && keep.includes(part) && base) out.variables = mergeVariables(base.variables, current.variables, next.variables)
    else if (!keep.includes(part)) for (const f of fields[part]) (out as Obj)[f] = next[f]
  }
  return out
}

export function baseOf(source: unknown, t: { game: string; software: string }): TemplateInput | null {
  if (!isObj(source) || !EGG_VERSIONS.includes(source.meta?.version)) return null
  try {
    return readEgg(source, t).template
  } catch {
    return null
  }
}

export const fileName = (t: { name: string }) => `egg-${t.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'template'}.json`
