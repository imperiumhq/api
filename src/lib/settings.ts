import { isIP } from 'node:net'
import { sql, type Sql } from './db'
import { open, seal } from './crypto'
import { ApiError, bad } from './http'
import { mailbox, sendSmtp, smtpHost, type SmtpConfig } from './smtp'
import { ID_RE } from '../plugins/sdk/manifest'

type Field =
  | { kind: 'text'; max: number; optional?: boolean }
  | { kind: 'url'; optional?: boolean }
  | { kind: 'enum'; values: readonly string[] }
  | { kind: 'bool' }
  | { kind: 'int'; min: number; max: number }
  | { kind: 'secret' }
  | { kind: 'domains'; max: number }
  | { kind: 'ids'; max: number }
type Spec = Field | { [k: string]: Spec }

const text = (max = 255, optional = true): Field => ({ kind: 'text', max, optional })
const url = (optional = true): Field => ({ kind: 'url', optional })
const oneOf = (...values: string[]): Field => ({ kind: 'enum', values })
const flag: Field = { kind: 'bool' }
const secret: Field = { kind: 'secret' }
const cap = (max: number): Field => ({ kind: 'int', min: -1, max })
const provider = { enabled: flag, clientId: text(255), secret }
const domains: Field = { kind: 'domains', max: 50 }
const ssoRules = { allowedDomains: domains, requireFor: domains, defaultRole: text(20) }

export const customizeGroups = ['mode', 'layout', 'accent', 'fonts', 'shape', 'consoleBar', 'themes', 'look'] as const
export const customizeOptions = {
  theme: ['light', 'dark', 'system'],
  layout: ['side', 'top'],
  accent: ['blue', 'cobalt', 'teal', 'emerald', 'orange', 'rose', 'graphite'],
  font: ['geist', 'inter', 'manrope', 'jakarta', 'dyslexic'],
  mono: ['geist', 'jetbrains', 'plex'],
  density: ['compact', 'cozy', 'roomy'],
  radius: ['sharp', 'subtle', 'default', 'round', 'soft'],
} as const
const customize = {
  enabled: flag,
  version: { kind: 'int', min: 0, max: 1_000_000_000 } as Field,
  groups: Object.fromEntries(customizeGroups.map((g) => [g, flag])) as Record<(typeof customizeGroups)[number], Field>,
  values: { ...(Object.fromEntries(Object.entries(customizeOptions).map(([k, v]) => [k, oneOf(...v)])) as Record<keyof typeof customizeOptions, Field>), consoleBar: flag },
  themes: { kind: 'ids', max: 100 } as Field,
}

export const schema = {
  general: { name: text(64, false), url: url() },
  branding: { logo: url(), favicon: url(), accent: text(16), theme: oneOf('light', 'dark', 'system'), hideAttribution: flag },
  mail: {
    provider: oneOf('resend', 'smtp'),
    from: text(255),
    replyTo: text(255),
    host: text(255),
    port: { kind: 'int', min: 1, max: 65535 } as Field,
    user: text(255),
    secure: oneOf('tls', 'starttls', 'none'),
    password: secret,
    key: secret,
    logDays: { kind: 'int', min: 0, max: 365 } as Field,
  },
  registration: oneOf('open', 'invite', 'off'),
  creation: oneOf('anyone', 'admins'),
  limits: { servers: cap(10_000), memoryMiB: cap(1_000_000_000), diskMiB: cap(2_000_000_000), cpuPct: cap(10_000_000), databases: cap(10_000), backups: cap(10_000), ports: cap(10_000) },
  security: { staffTwoFactor: flag },
  oauth: { discord: provider, github: provider, google: provider },
  captcha: { enabled: flag, siteKey: text(255), secret },
  domains: { zone: text(253), zones: { kind: 'domains', max: 20 } as Field, cloudflareToken: secret },
  integrations: { curseforgeKey: secret, steamWebKey: secret },
  sso: {
    oidc: { enabled: flag, name: text(64), issuer: url(), clientId: text(255), secret, scopes: text(255), ...ssoRules },
    saml: { enabled: flag, name: text(64), entryPoint: url(), idpIssuer: text(255), idpCert: text(16384), spEntityId: text(255), ...ssoRules },
  },
  audit: { retentionDays: { kind: 'int', min: 0, max: 36500 } as Field },
  plugins: { verifiedOnly: flag },
  login: { style: oneOf('centered', 'split', 'bleed', 'minimal', 'console', 'showcase'), tagline: text(140), showServers: flag },
  customize,
} satisfies Record<string, Spec>

export type SettingKey = keyof typeof schema

const off = { enabled: false, clientId: '' }

export const defaults: Record<SettingKey, unknown> = {
  general: { name: 'Imperium', url: '' },
  branding: { logo: '', favicon: '', accent: '', theme: 'system', hideAttribution: false },
  mail: { provider: 'resend', from: '', replyTo: '', host: '', port: 587, user: '', secure: 'starttls', logDays: 30 },
  registration: 'invite',
  creation: 'admins',
  limits: { servers: 2, memoryMiB: 8192, diskMiB: 51200, cpuPct: 400, databases: 2, backups: 4, ports: 2 },
  security: { staffTwoFactor: false },
  oauth: { discord: off, github: off, google: off },
  captcha: { enabled: false, siteKey: '' },
  domains: { zone: '', zones: [] },
  integrations: {},
  sso: {
    oidc: { enabled: false, name: '', issuer: '', clientId: '', scopes: 'openid email profile', allowedDomains: [], requireFor: [], defaultRole: '' },
    saml: { enabled: false, name: '', entryPoint: '', idpIssuer: '', idpCert: '', spEntityId: '', allowedDomains: [], requireFor: [], defaultRole: '' },
  },
  audit: { retentionDays: 0 },
  plugins: { verifiedOnly: false },
  login: { style: 'centered', tagline: '', showServers: false },
  customize: {
    enabled: true,
    version: 0,
    groups: Object.fromEntries(customizeGroups.map((g) => [g, true])),
    values: { theme: 'light', layout: 'side', accent: 'blue', font: 'geist', mono: 'geist', density: 'cozy', radius: 'default', consoleBar: true },
    themes: [],
  },
}

export const enterpriseKeys: readonly SettingKey[] = ['sso', 'audit']

export const ownRouteKeys: readonly SettingKey[] = ['plugins', 'login', 'customize']

export const settingKeys = Object.keys(schema) as SettingKey[]

const isField = (s: Spec): s is Field => typeof (s as Field).kind === 'string'
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const isSealed = (v: unknown): v is string => typeof v === 'string' && v !== ''
const at = (spec: { [k: string]: Spec }, k: string) => (isField(spec[k]) && (spec[k] as Field).kind === 'secret' ? `${k}_enc` : k)

function merge(spec: Spec, base: unknown, stored: unknown): unknown {
  if (isField(spec)) return stored === undefined ? base : stored
  const out: Record<string, unknown> = {}
  const b = isObj(base) ? base : {}
  const s = isObj(stored) ? stored : {}
  for (const k of Object.keys(spec)) out[at(spec, k)] = merge(spec[k], b[at(spec, k)], s[at(spec, k)]) ?? null
  return out
}

async function rows(keys: SettingKey[], db: Sql = sql) {
  const found = await db`select key, value from panel_settings where key = any(${keys})`
  return new Map<string, unknown>(found.map((r: { key: string; value: unknown }) => [r.key, r.value]))
}

async function stored(key: SettingKey, db: Sql = sql) {
  return merge(schema[key], defaults[key], (await rows([key], db)).get(key))
}

function view(spec: Spec, v: unknown): unknown {
  if (isField(spec)) return spec.kind === 'secret' ? { set: isSealed(v) } : v
  const out: Record<string, unknown> = {}
  const o = isObj(v) ? v : {}
  for (const k of Object.keys(spec)) out[k] = view(spec[k], o[at(spec, k)])
  return out
}

async function reveal(spec: Spec, v: unknown): Promise<unknown> {
  if (isField(spec)) return spec.kind === 'secret' ? (isSealed(v) ? await open(new Uint8Array(Buffer.from(v, 'base64'))) : null) : v
  const out: Record<string, unknown> = {}
  const o = isObj(v) ? v : {}
  for (const k of Object.keys(spec)) out[k] = await reveal(spec[k], o[at(spec, k)])
  return out
}

export async function publicSettings(db: Sql = sql) {
  const keys = settingKeys.filter((k) => !enterpriseKeys.includes(k) && !ownRouteKeys.includes(k))
  const found = await rows(keys, db)
  const out: Record<string, unknown> = {}
  for (const k of keys) out[k] = view(schema[k], merge(schema[k], defaults[k], found.get(k)))
  return out
}

export async function settingView<T = any>(key: SettingKey, db: Sql = sql): Promise<T> {
  return view(schema[key], await stored(key, db)) as T
}

export async function setting<T = any>(key: SettingKey, db: Sql = sql): Promise<T> {
  return (await reveal(schema[key], await stored(key, db))) as T
}

const label = (path: string[]) => path.join('.')

async function apply(spec: Spec, current: unknown, input: unknown, path: string[]): Promise<unknown> {
  const name = label(path)
  if (!isField(spec)) {
    if (input === undefined) return current
    if (!isObj(input)) throw bad(`${name} must be an object.`, name)
    for (const k of Object.keys(input)) if (!(k in spec)) throw bad(`${label([...path, k])} is not a setting.`, label([...path, k]))
    const cur = isObj(current) ? current : {}
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(spec)) out[at(spec, k)] = await apply(spec[k], cur[at(spec, k)], input[k], [...path, k])
    return out
  }
  if (input === undefined) return current
  switch (spec.kind) {
    case 'secret':
      if (input === null || input === '') return null
      if (isObj(input) && input.set === true) return current
      if (typeof input !== 'string') throw bad(`${name} must be text.`, name)
      if (input.length > 4096) throw bad(`${name} is too long.`, name)
      return Buffer.from(await seal(input)).toString('base64')
    case 'domains': {
      if (input === null || input === '') return []
      if (!Array.isArray(input)) throw bad(`${name} must be a list of domains.`, name)
      if (input.length > spec.max) throw bad(`${name} can hold at most ${spec.max} domains.`, name)
      const out: string[] = []
      for (const d of input) {
        const v = typeof d === 'string' ? d.trim().toLowerCase().replace(/^@/, '') : ''
        if (!/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(v)) throw bad(`${name} has ${typeof d === 'string' && d.trim() ? `"${d.trim()}"` : 'an entry'}, which is not a domain like example.com.`, name)
        if (!out.includes(v)) out.push(v)
      }
      return out
    }
    case 'ids': {
      if (input === null) return []
      if (!Array.isArray(input)) throw bad(`${name} must be a list of ids.`, name)
      if (input.length > spec.max) throw bad(`${name} can hold at most ${spec.max} ids.`, name)
      const out: string[] = []
      for (const d of input) {
        if (typeof d !== 'string' || d.length > 128 || !ID_RE.test(d)) throw bad(`${name} has ${typeof d === 'string' && d ? `"${d.slice(0, 64)}"` : 'an entry'}, which is not an id like acme.dusk.`, name)
        if (!out.includes(d)) out.push(d)
      }
      return out
    }
    case 'bool':
      if (typeof input !== 'boolean') throw bad(`${name} must be true or false.`, name)
      return input
    case 'int': {
      const n = typeof input === 'string' && input.trim() !== '' ? Number(input) : input
      if (typeof n !== 'number' || !Number.isInteger(n) || n < spec.min || n > spec.max) throw bad(`${name} must be a whole number from ${spec.min} to ${spec.max}.`, name)
      return n
    }
    case 'enum':
      if (typeof input !== 'string' || !spec.values.includes(input)) throw bad(`${name} must be one of ${spec.values.join(', ')}.`, name)
      return input
    case 'url': {
      if (input === null || input === '') {
        if (spec.optional) return ''
        throw bad(`${name} is required.`, name)
      }
      if (typeof input !== 'string' || !httpUrl(input.trim())) throw bad(`${name} must be a full http or https address.`, name)
      return input.trim().replace(/\/+$/, '')
    }
    case 'text': {
      if (input === null || input === '') {
        if (spec.optional) return ''
        throw bad(`${name} is required.`, name)
      }
      if (typeof input !== 'string') throw bad(`${name} must be text.`, name)
      const s = input.trim()
      if (!s && !spec.optional) throw bad(`${name} is required.`, name)
      if (s.length > spec.max) throw bad(`${name} must be at most ${spec.max} characters.`, name)
      return s
    }
  }
}

export function httpUrl(s: string) {
  try {
    const u = new URL(s)
    return (u.protocol === 'http:' || u.protocol === 'https:') && !!u.hostname
  } catch {
    return false
  }
}

export async function updateSettings(input: Record<string, unknown>, userId: string, db: Sql = sql, internal = false) {
  for (const k of Object.keys(input)) if (!(k in schema) || (!internal && (enterpriseKeys.includes(k as SettingKey) || ownRouteKeys.includes(k as SettingKey)))) throw bad(`${k} is not a setting.`, k)
  const keys = Object.keys(input) as SettingKey[]
  const found = await rows(keys, db)
  const before: Record<string, unknown> = {}
  const after: Record<string, unknown> = {}
  for (const k of keys) {
    const current = merge(schema[k], defaults[k], found.get(k))
    const next = await apply(schema[k], current, input[k], [k])
    if (k === 'mail') checkMail(next as Record<string, unknown>)
    before[k] = view(schema[k], current)
    after[k] = view(schema[k], next)
    await db`insert into panel_settings (key, value, updated_at, updated_by) values (${k}, ${next}, now(), ${userId})
      on conflict (key) do update set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`
  }
  return { before, after }
}

function checkMail(m: Record<string, unknown>) {
  if (m.from && (!mailbox(String(m.from)) || !/\.[^\s@<>.]+>?$/.test(String(m.from).trim()))) throw bad('mail.from must be an email address, like Panel <panel@example.com>.', 'mail.from')
  if (m.replyTo && !mailbox(String(m.replyTo))) throw bad('mail.replyTo must be an email address.', 'mail.replyTo')
  if (m.host && !smtpHost(String(m.host))) throw bad('mail.host must be a host name like smtp.example.com.', 'mail.host')
  if (m.provider === 'smtp' && m.user && m.secure === 'none') throw bad('Signing in needs TLS or STARTTLS, or the password would travel unprotected.', 'mail.secure')
}

export const mailer = { fetch: (input: string | URL | Request, init?: RequestInit) => fetch(input, init) }

export type Mail = { to: string; subject: string; text: string; html?: string }

export type MailConfig = { provider: string; from: string; replyTo: string; key: string | null; smtp: Omit<SmtpConfig, 'from' | 'replyTo'> }

export async function mailConfig(db: Sql = sql): Promise<MailConfig> {
  const cfg = await setting<{ provider: string; from: string; replyTo: string; key: string | null; host: string; port: number; secure: string; user: string; password: string | null }>('mail', db)
  const env = !cfg.key && !!process.env.RESEND_API_KEY && !(cfg.provider === 'smtp' && cfg.host)
  return {
    provider: env ? 'resend' : cfg.provider,
    from: cfg.from || process.env.MAIL_FROM || '',
    replyTo: cfg.replyTo || '',
    key: cfg.key || process.env.RESEND_API_KEY || null,
    smtp: { host: cfg.host || '', port: cfg.port, secure: cfg.secure, user: cfg.user || '', password: cfg.password },
  }
}

export async function sendMail(m: Mail, db: Sql = sql): Promise<{ id: string | null }> {
  const cfg = await mailConfig(db)
  if (!cfg.from) throw new ApiError(422, 'mail_unconfigured', 'Set a from address for mail first.', 'mail.from')
  if (cfg.provider === 'smtp') {
    if (!cfg.smtp.host) throw new ApiError(422, 'mail_unconfigured', 'Add the address of your mail server first.', 'mail.host')
    return sendSmtp({ ...cfg.smtp, from: cfg.from, replyTo: cfg.replyTo }, m)
  }
  if (!cfg.key) throw new ApiError(422, 'mail_unconfigured', 'Add a Resend API key first.', 'mail.key')
  let res: Response
  try {
    res = await mailer.fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${cfg.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from: cfg.from, to: [m.to], subject: m.subject, text: m.text, ...(m.html ? { html: m.html } : {}), ...(cfg.replyTo ? { reply_to: cfg.replyTo } : {}) }),
      signal: AbortSignal.timeout(15_000),
    })
  } catch {
    throw new ApiError(502, 'mail_failed', 'Could not reach Resend. Try again in a moment.')
  }
  const data = (await res.json().catch(() => null)) as { id?: string; message?: string } | null
  if (!res.ok) throw new ApiError(502, 'mail_failed', `Resend refused the mail: ${data?.message ?? `it answered ${res.status}`}.`)
  return { id: data?.id ?? null }
}

export async function mailReady(db: Sql = sql) {
  const cfg = await mailConfig(db)
  return !!cfg.from && (cfg.provider === 'smtp' ? !!cfg.smtp.host : !!cfg.key)
}

export async function panelUrl(fallback?: string, db: Sql = sql) {
  if (process.env.PANEL_URL) return process.env.PANEL_URL.replace(/\/+$/, '')
  const g = await setting<{ url: string }>('general', db)
  return g.url || (fallback ?? '').replace(/\/+$/, '')
}

export function clientIp(header: string | undefined) {
  const first = header?.split(',')[0]?.trim()
  return first && isIP(first) ? first : null
}
