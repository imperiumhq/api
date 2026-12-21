import { sql } from '../db'
import { ApiError, bad, conflict } from '../http'
import { addressesOf, PrivateAddress, privateAllowed } from '../net'
import { privateIp } from '../remote'
import { DumpError, readDump, type Tables } from './dump'
import { mysqlError, readMysql, type MysqlSource } from './mysql'
import { readApi, type ApiSource } from './panel-api'
import { planFor, runImport } from './run'
import { Beat, importById, j, LEASE, needOpen, saveTables, sourceOf, type ImportRow } from './store'
import { needed, slim, wanted } from './tables'
import type { ImportState, Report } from './types'
import { undoImport } from './undo'

export const DUMP_MAX = 4 * 1024 ** 3
const UNPACKED_MAX = 20 * 1024 ** 3

const running = new Map<string, Promise<void>>()

export async function settledImports() {
  while (running.size) await Promise.allSettled([...running.values()])
}

const linkLocal = (ip: string) => /^169\.254\.|^fe[89ab]/i.test(ip)

export async function reach(host: string, accept: string[], field: string): Promise<string[]> {
  const allow = accept.includes('private')
  let ips: string[]
  try {
    ips = await addressesOf(host, true)
  } catch {
    throw bad(`${host} was not found. Check the spelling.`, field)
  }
  if (ips.some(linkLocal)) throw bad('That address can not be used.', field)
  if (!ips.some(privateIp)) return ips
  if (!privateAllowed()) throw bad('That address is on a private network, which can not be reached from here. Upload a dump instead.', field)
  if (!allow) throw new ApiError(409, 'private_address', new PrivateAddress(host).message + '. Only go on if that is your own network.', field)
  return ips
}

const keepAlive = (id: string) => setInterval(() => void sql`update ptero_imports set lease_until = now() + make_interval(secs => ${LEASE}) where id = ${id}::uuid and state = 'reading'`.catch(() => {}), 20_000)

async function readSource(r: ImportRow): Promise<Tables> {
  const beat = new Beat(r.id, 'reading')
  const onTable = (name: string, done: number, total: number) => beat.at({ step: 'reading', detail: name, done, total, part: 0, parts: 1 }, true)
  const beating = keepAlive(r.id)
  try {
    if (r.kind === 'mysql') {
      const s = await sourceOf<MysqlSource & { accept: string[] }>(r)
      if (!s) throw new DumpError('The details of the database are gone. Enter them again.')
      return await readMysql(s, await reach(s.host, s.accept, 'host'), onTable)
    }
    if (r.kind === 'api') {
      const s = await sourceOf<ApiSource & { accept: string[] }>(r)
      if (!s) throw new DumpError('The details of the old panel are gone. Enter them again.')
      return await readApi(s, await reach(new URL(s.url).hostname, s.accept, 'url'), onTable)
    }
    throw new DumpError('The upload stopped when the panel restarted. Upload the dump again.')
  } finally {
    clearInterval(beating)
  }
}

const said = (e: unknown, step: string) => {
  if (e instanceof ApiError || e instanceof DumpError) return e.message
  console.error(`pterodactyl import: ${step} failed: ${e instanceof Error ? e.constructor.name : 'error'}`)
  return step === 'reading' ? mysqlError(e).message : 'The panel could not finish this step. Nothing was lost, so try again.'
}

async function fail(id: string, step: 'reading' | 'importing' | 'undoing', e: unknown) {
  await sql`update ptero_imports set state = 'failed', failed_at = ${step}, error = ${said(e, step).slice(0, 1000)}, progress = null, changed_at = now() where id = ${id}::uuid and state = ${step}`
}

export async function finishReading(id: string, tables: Tables) {
  await saveTables(id, slim(tables))
  const r = await importById(id)
  if (!r || r.state !== 'reading') throw conflict('This import was stopped.')
  const { plan } = await planFor(r, tables)
  await sql`update ptero_imports set state = 'ready', failed_at = null, error = null, progress = null, preview = ${j(plan.preview)}::text::jsonb, read_at = now(), changed_at = now() where id = ${id}::uuid and state = 'reading'`
}

async function work(r: ImportRow) {
  if (r.state === 'reading') await finishReading(r.id, await readSource(r))
  else if (r.state === 'importing') {
    const report = await runImport(r)
    const [done] = await sql`update ptero_imports set state = 'imported', failed_at = null, error = null, progress = null, report = ${j(report)}::text::jsonb, runs = runs + 1, imported_at = now(), changed_at = now() where id = ${r.id}::uuid and state = 'importing' returning actor_id::text`
    if (done) {
      const made = report.groups.servers?.created ?? 0
      await sql`insert into audit_log (actor_id, action, target, before, after) values (${done.actor_id}, 'import.done', ${r.label}, null, ${j(report.groups)}::text::jsonb)`
      if (done.actor_id) await sql`insert into notifications (user_id, kind, title, body) values (${done.actor_id}, 'update', 'The import has finished', ${`${made} server${made === 1 ? ' is' : 's are'} new in Imperium. They keep running on the old machines until you move those.`})`
    }
  } else if (r.state === 'undoing') {
    const undone = await undoImport(r)
    const report: Report = { groups: r.report?.groups ?? {}, problems: [], gone: [], undone }
    await sql.begin(async (tx) => {
      await tx`update ptero_imports set state = 'undone', source_enc = null, key_enc = null, progress = null, error = null, report = ${j(report)}::text::jsonb, finished_at = now(), changed_at = now() where id = ${r.id}::uuid and state = 'undoing'`
      await tx`delete from ptero_snapshots where import_id = ${r.id}::uuid`
      await tx`insert into audit_log (actor_id, action, target, before, after) values (${r.actor_id}, 'import.undone', ${r.label}, null, ${j(undone)}::text::jsonb)`
    })
  }
}

export function start(id: string) {
  if (running.has(id)) return
  const p = (async () => {
    const [claimed] = await sql`update ptero_imports set lease_until = now() + make_interval(secs => ${LEASE}) where id = ${id}::uuid and state in ('reading', 'importing', 'undoing') returning state`
    if (!claimed) return
    const step = claimed.state as 'reading' | 'importing' | 'undoing'
    try {
      const r = await importById(id)
      if (r) await work(r)
    } catch (e) {
      await fail(id, step, e)
    }
  })()
    .catch((e) => console.error(`pterodactyl import could not be closed: ${e instanceof Error ? e.message : e}`))
    .finally(() => running.delete(id))
  running.set(id, p)
}

export async function move(from: ImportState[], to: 'reading' | 'importing' | 'undoing', actor: string) {
  const r = await needOpen(from)
  const [ok] = await sql`update ptero_imports set state = ${to}, failed_at = null, error = null, progress = null, actor_id = ${actor}, lease_until = now() + make_interval(secs => ${LEASE}), changed_at = now() where id = ${r.id}::uuid and state = ${r.state} returning id`
  if (!ok) throw conflict('Something else started on this import. Look at the page again.')
  start(r.id)
}

export async function takeDump(id: string, body: ReadableStream<Uint8Array>) {
  const beat = new Beat(id, 'reading')
  const beating = keepAlive(id)
  let last = 0
  try {
    const tables = await readDump(body, wanted, needed, {
      maxBytes: UNPACKED_MAX,
      onBytes: (n) => {
        if (n - last < 8 * 1024 * 1024) return
        last = n
        void beat.at({ step: 'reading', detail: `${Math.round(n / 1024 / 1024)} MB`, done: 0, total: 0, part: 0, parts: 1 }).catch(() => {})
      },
    })
    await finishReading(id, tables)
  } catch (e) {
    await fail(id, 'reading', e)
  } finally {
    clearInterval(beating)
  }
}

export async function resumeImports() {
  const rows = (await sql`update ptero_imports set lease_until = now() + make_interval(secs => ${LEASE}) where state in ('reading', 'importing', 'undoing') and lease_until < now() returning id::text`) as { id: string }[]
  for (const r of rows) start(r.id)
  return rows.length
}
