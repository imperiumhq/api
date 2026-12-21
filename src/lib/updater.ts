import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { validVersion } from './versions'

export const PROTOCOL = 1
const REQUEST = 'request.json'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const STATES = ['running', 'done', 'failed', 'rolled_back', 'stuck', 'restored'] as const
const STEPS = ['check', 'download', 'backup', 'install', 'health', 'rollback'] as const

export type HelperState = (typeof STATES)[number]
export type HelperStep = (typeof STEPS)[number]
export type Helper = { version: string; installed: string; services: string[]; layout: number }
export type HelperBackup = { id: string; at: string; bytes: number }
export type HelperStatus = {
  id: string
  from: string
  to: string
  state: HelperState
  step: HelperStep
  steps: { step: HelperStep; at: string }[]
  message: string | null
  migrations: string[]
  backup: HelperBackup | null
  startedAt: string
  finishedAt: string | null
}

const dir = () => process.env.UPDATER_DIR || ''
const text = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '')
const time = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v < 1e11 ? new Date(v * 1000).toISOString() : null)

async function json(path: string): Promise<Record<string, unknown> | null> {
  try {
    const v = JSON.parse(await readFile(path, 'utf8'))
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null
  } catch {
    return null
  }
}

export async function helper(): Promise<Helper | null> {
  if (!dir()) return null
  const h = await json(join(dir(), 'status', 'helper.json'))
  if (!h || h.protocol !== PROTOCOL || !Array.isArray(h.services) || !h.services.includes('api') || typeof h.layout !== 'number') return null
  return { version: text(h.version, 64), installed: text(h.installed, 64), services: h.services.filter((s): s is string => typeof s === 'string').slice(0, 20), layout: h.layout }
}

export async function helperStatus(): Promise<HelperStatus | null> {
  if (!dir()) return null
  const s = await json(join(dir(), 'status', 'status.json'))
  if (!s || typeof s.id !== 'string' || !UUID.test(s.id)) return null
  const state = STATES.find((x) => x === s.state)
  const step = STEPS.find((x) => x === s.step)
  const startedAt = time(s.startedAt)
  if (!state || !step || !startedAt) return null
  const b = s.backup && typeof s.backup === 'object' ? (s.backup as Record<string, unknown>) : null
  const at = b ? time(b.at) : null
  return {
    id: s.id.toLowerCase(),
    from: text(s.from, 64),
    to: text(s.to, 64),
    state,
    step,
    steps: (Array.isArray(s.steps) ? s.steps : []).slice(0, 20).flatMap((x: { step?: unknown; at?: unknown }) => {
      const known = STEPS.find((k) => k === x?.step)
      const when = time(x?.at)
      return known && when ? [{ step: known, at: when }] : []
    }),
    message: text(s.message, 1000) || null,
    migrations: (Array.isArray(s.migrations) ? s.migrations : []).filter((m): m is string => typeof m === 'string').map((m) => m.slice(0, 100)).slice(0, 200),
    backup: b && at && typeof b.id === 'string' && UUID.test(b.id) && typeof b.bytes === 'number' ? { id: b.id, at, bytes: b.bytes } : null,
    startedAt,
    finishedAt: time(s.finishedAt),
  }
}

export async function ask(id: string, version: string) {
  if (!UUID.test(id) || !validVersion(version)) throw new Error('not a valid update request')
  const inbox = join(dir(), 'inbox')
  await mkdir(inbox, { recursive: true })
  const staged = join(inbox, 'request.tmp')
  await writeFile(staged, JSON.stringify({ id, version }), { mode: 0o600 })
  await rename(staged, join(inbox, REQUEST))
}

export async function pending() {
  if (!dir()) return false
  return stat(join(dir(), 'inbox', REQUEST)).then(
    () => true,
    () => false,
  )
}

export async function withdraw() {
  if (dir()) await rm(join(dir(), 'inbox', REQUEST), { force: true }).catch(() => {})
}
