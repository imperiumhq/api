import { open } from './crypto'
import { sql, type Sql } from './db'
import { bad } from './http'
import { privateAllowed } from './net'
import type { Bucket } from './s3'

export type Config = Record<string, unknown>
export type Destination = { id: string; name: string; kind: string; bucket: Bucket | null; keep: Keep }
export type Keep = { daily: number; weekly: number; monthly: number; most: number }

export const secretFields = ['secretKey', 'secretAccessKey', 'applicationKey', 'key'] as const
const idFields = ['keyId', 'accessKeyId', 'accessKey'] as const

export const isSecret = (k: string) => /(secret|password|token|applicationkey|privatekey)/i.test(k) || k === 'key'

const text = (c: Config, ...names: readonly string[]) => {
  for (const n of names) if (typeof c[n] === 'string' && (c[n] as string).trim()) return (c[n] as string).trim()
  return ''
}

const count = (v: unknown) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : 0)

export function regionOf(host: string) {
  if (/\.r2\.cloudflarestorage\.com$/i.test(host)) return 'auto'
  return /^s3[.-]([a-z0-9-]+)\.(?:backblazeb2|amazonaws|wasabisys)\.com$/i.exec(host)?.[1]?.toLowerCase() ?? ''
}

export function endpointOf(kind: string, given: string, region: string) {
  const raw = given.trim()
  if (!raw) return kind === 'b2' ? (region ? `https://s3.${region}.backblazeb2.com` : '') : `https://s3.${region || 'us-east-1'}.amazonaws.com`
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`)
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password || !u.hostname) return null
    return u.origin
  } catch {
    return null
  }
}

export function bucketOf(kind: string, c: Config): Bucket | null {
  if (kind === 'local') return null
  const given = text(c, 'region')
  const endpoint = endpointOf(kind, text(c, 'endpoint'), given)
  const bucket = text(c, 'bucket')
  const keyId = text(c, ...idFields)
  const secret = text(c, ...secretFields)
  if (!endpoint || !bucket || !keyId || !secret) return null
  const host = new URL(endpoint).hostname
  const aws = /\.amazonaws\.com$/i.test(host)
  return {
    endpoint,
    region: regionOf(host) || given || 'us-east-1',
    bucket,
    prefix: text(c, 'prefix').split('/').filter(Boolean).join('/'),
    pathStyle: typeof c.pathStyle === 'boolean' ? c.pathStyle : !aws || bucket.includes('.'),
    keyId,
    secret,
    allowPrivate: c.privateNetwork === true && privateAllowed(),
  }
}

export function checkConfig(kind: string, c: Config, field: string) {
  if (kind === 'local') return
  const endpoint = text(c, 'endpoint')
  if (endpointOf(kind, endpoint, text(c, 'region')) === null) throw bad('The endpoint must be an address like s3.example.com or https://s3.example.com:9000.', `${field}.endpoint`)
  if (kind === 'b2' && !endpoint && !text(c, 'region')) return
  const bucket = text(c, 'bucket')
  if (bucket && !/^[a-z0-9][a-z0-9._-]{1,62}$/i.test(bucket)) throw bad('That is not a bucket name. Use only the name, without an address.', `${field}.bucket`)
  if (text(c, 'prefix').length > 200 || /[\0-\x1f\\]|(^|\/)\.\.?(\/|$)/.test(text(c, 'prefix'))) throw bad('The folder can only be a path like panel/backups.', `${field}.prefix`)
}

export async function unseal(blob: Uint8Array | null): Promise<Config> {
  if (!blob) return {}
  try {
    const c = JSON.parse(await open(new Uint8Array(blob)))
    return c && typeof c === 'object' && !Array.isArray(c) ? c : {}
  } catch {
    return {}
  }
}

async function toDestination(d: { id: string; name: string; kind: string; config_enc: Uint8Array | null }): Promise<Destination> {
  const c = await unseal(d.config_enc)
  return { id: d.id, name: d.name, kind: d.kind, bucket: bucketOf(d.kind, c), keep: { daily: count(c.keepDaily), weekly: count(c.keepWeekly), monthly: count(c.keepMonthly), most: count(c.maxPerServer) } }
}

export async function destination(id: string | null, db: Sql = sql): Promise<Destination | null> {
  if (!id) return null
  const [d] = await db`select id::text, name, kind, config_enc from backup_destinations where id = ${id}`
  return d ? toDestination(d) : null
}

export async function destinationFor(nodeId: string, db: Sql = sql): Promise<Destination | null> {
  const [d] = await db`
    select id::text, name, kind, config_enc from backup_destinations
    where id = coalesce((select backup_destination_id from nodes where id = ${nodeId}), (select id from backup_destinations where is_default))`
  return d ? toDestination(d) : null
}
