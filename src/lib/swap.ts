import { daemonFor, type Daemon } from '../daemon/client'
import { confirmBackup, createBackup } from './backups'
import { sql } from './db'
import { ApiError, conflict } from './http'
import type { Access } from './servers'
import type { Work } from './work'

const HOUR = 3_600_000
const SPARE_MIB = 20 * 1024
const UP = ['running', 'starting', 'stopping', 'installing']

const at = (a: Access, p: string) => `/api/servers/${a.server.uuid}/${p}`

export async function mustBeOff(a: Access, message: string) {
  const d = await daemonFor(a.server.node_id)
  const r = await d.call<{ state?: string } | null>('GET', `/api/servers/${a.server.uuid}`)
  if (UP.includes(typeof r?.state === 'string' ? r.state : 'offline')) throw conflict(message)
}

const STARTED = 'The server was started in the meantime, so this was stopped. Stop it and try again.'

export const stillOff = (a: Access) => mustBeOff(a, STARTED)

export async function backupFor(a: Access, w: Work, name: string): Promise<string> {
  await w.step('backup')
  let id: string
  try {
    id = (await createBackup(a, { name, locked: true, wait: true, anyLimit: true, work: w.id })).id
  } catch (e) {
    throw new ApiError(502, 'backup_failed', `The backup did not finish, so nothing was changed.${e instanceof ApiError ? ` ${e.message}` : ''}`)
  }
  await confirmBackup(id)
  return id
}

async function spare(a: Access) {
  const [s] = await sql`select disk_mib from servers where id = ${a.server.id}`
  const disk = Number(s?.disk_mib ?? 0)
  return (disk > 0 ? Math.min(disk, SPARE_MIB) : SPARE_MIB) * 1024 * 1024
}

export async function namesIn(d: Daemon, a: Access, directory: string): Promise<string[]> {
  const listed = await d.call<{ name?: string }[] | { data?: { name?: string }[] } | null>('GET', at(a, 'files/list-directory'), undefined, { directory })
  const items = Array.isArray(listed) ? listed : (listed?.data ?? [])
  return items.map((e) => e?.name).filter((n): n is string => typeof n === 'string' && n !== '')
}

export async function putAway(d: Daemon, a: Access, root: string, files: string[]) {
  if (!files.length) return true
  await stillOff(a)
  const r = await d.call<{ trashed?: unknown } | null>('POST', at(a, 'files/delete'), { root, files, trash: true, offline: true, spare: await spare(a) }, undefined, HOUR)
  return r?.trashed !== false
}

export const stopping = { every: 2000, most: 180_000 }

export async function stopFirst(a: Access) {
  const d = await daemonFor(a.server.node_id)
  const up = async () => {
    const r = await d.call<{ state?: string } | null>('GET', `/api/servers/${a.server.uuid}`)
    return UP.includes(typeof r?.state === 'string' ? r.state : 'offline')
  }
  if (!(await up())) return
  await d.call('POST', at(a, 'power'), { action: 'stop' })
  const until = Date.now() + stopping.most
  while (await up()) {
    if (Date.now() > until) throw conflict('The server did not stop in time, so nothing else was done. Stop it and try again.')
    await Bun.sleep(stopping.every)
  }
}

export async function startInstall(a: Access) {
  await (await daemonFor(a.server.node_id)).call('POST', at(a, 'reinstall'))
}
