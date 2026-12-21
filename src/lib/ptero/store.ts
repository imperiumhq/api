import { gunzipSync, gzipSync } from 'node:zlib'
import { open, seal } from '../crypto'
import { sql, type Sql } from '../db'
import { conflict, notFound } from '../http'
import { validTimezone } from '../cron'
import { oldKeys, type OldKeys } from './crypt'
import type { Tables } from './dump'
import type { Choice, ImportState, Preview, Progress, Report, SourceKind } from './types'

const PART = 2000
export const LEASE = 90

export type ImportRow = {
  id: string
  state: ImportState
  failed_at: 'reading' | 'importing' | 'undoing' | null
  kind: SourceKind
  label: string
  source_enc: Uint8Array | null
  key_enc: Uint8Array | null
  choice: Partial<Choice>
  preview: Preview | null
  progress: Progress | null
  report: Report | null
  error: string | null
  runs: number
  activity_at: string
  actor_id: string | null
  read_at: Date | null
  imported_at: Date | null
  finished_at: Date | null
}

const columns = sql`id::text, state, failed_at, kind, label, source_enc, key_enc, choice, preview, progress, report, error, runs, activity_at::text, actor_id::text, read_at, imported_at, finished_at`

export const defaults: Choice = { nodes: null, servers: true, users: 'all', admins: true, templates: 'used', schedules: true, databases: true, mounts: true, backups: true, backupStorage: null, activity: false, timezone: 'UTC' }

export function choiceOf(v: Partial<Choice> | null | undefined): Choice {
  const c = { ...defaults, ...(v ?? {}) }
  return { ...c, timezone: validTimezone(c.timezone) ? c.timezone : 'UTC' }
}

export const j = (v: unknown) => JSON.stringify(v ?? null)

export async function openImport(db: Sql = sql): Promise<ImportRow | null> {
  const [r] = await db`select ${columns} from ptero_imports where finished_at is null`
  return (r as ImportRow | undefined) ?? null
}

export async function importById(id: string, db: Sql = sql): Promise<ImportRow | null> {
  const [r] = await db`select ${columns} from ptero_imports where id = ${id}::uuid`
  return (r as ImportRow | undefined) ?? null
}

export async function pastImports(): Promise<ImportRow[]> {
  return (await sql`select ${columns} from ptero_imports where finished_at is not null order by finished_at desc limit 10`) as ImportRow[]
}

export async function needOpen(states?: ImportState[]) {
  const r = await openImport()
  if (!r) throw notFound('An open import')
  if (states && !states.includes(r.state)) throw conflict(r.state === 'reading' ? 'The old panel is still being read.' : r.state === 'importing' ? 'The import is still running.' : r.state === 'undoing' ? 'The import is being undone.' : 'That is not possible at this step of the import.')
  return r
}

export async function saveTables(importId: string, tables: Tables) {
  await sql.begin(async (tx) => {
    await tx`delete from ptero_snapshots where import_id = ${importId}::uuid`
    for (const [name, rows] of Object.entries(tables)) {
      for (let part = 0; part === 0 || part * PART < rows.length; part++) {
        const text = JSON.stringify(rows.slice(part * PART, (part + 1) * PART))
        const data = await seal(gzipSync(text).toString('base64'))
        await tx`insert into ptero_snapshots (import_id, name, part, data) values (${importId}::uuid, ${name}, ${part}, ${data})`
      }
    }
  })
}

export async function loadTables(importId: string): Promise<Tables> {
  const parts = (await sql`select name, part from ptero_snapshots where import_id = ${importId}::uuid order by name, part`) as { name: string; part: number }[]
  const out: Tables = {}
  for (const p of parts) {
    const [r] = await sql`select data from ptero_snapshots where import_id = ${importId}::uuid and name = ${p.name} and part = ${p.part}`
    if (!r) throw conflict('The old panel was read again meanwhile. Try once more.')
    const rows = JSON.parse(gunzipSync(Buffer.from(await open(new Uint8Array(r.data)), 'base64')).toString('utf8'))
    const list = (out[p.name] ??= [])
    for (const row of rows) list.push(row)
  }
  return out
}

export async function keysOf(r: ImportRow): Promise<OldKeys | null> {
  return r.key_enc ? oldKeys(await open(new Uint8Array(r.key_enc))) : null
}

export async function sourceOf<T>(r: ImportRow): Promise<T | null> {
  return r.source_enc ? (JSON.parse(await open(new Uint8Array(r.source_enc))) as T) : null
}

export async function forget(id: string, db: Sql = sql) {
  await db`update ptero_imports set source_enc = null, key_enc = null, progress = null where id = ${id}::uuid`
  await db`delete from ptero_snapshots where import_id = ${id}::uuid`
}

export class Beat {
  private last = 0

  constructor(
    private id: string,
    private state: ImportState,
  ) {}

  async at(p: Progress, now = false) {
    if (!now && Date.now() - this.last < 700) return
    this.last = Date.now()
    const [mine] = await sql`update ptero_imports set progress = ${j(p)}::text::jsonb, lease_until = now() + make_interval(secs => ${LEASE}), changed_at = now() where id = ${this.id}::uuid and state = ${this.state} returning 1 as ok`
    if (!mine) throw conflict('This import was stopped.')
  }
}
