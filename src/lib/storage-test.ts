import type { StorageTest } from '../../contract/types'
import { daemonFor } from '../daemon/client'
import { sql } from './db'
import { ApiError, bad } from './http'
import { ONLINE } from './nodes'
import { abandon, begin, complete, explain, look, presign, putPart, read, remove, sentParts, StorageError, whole, type Bucket, type Fault } from './s3'
import type { Destination } from './storage'

type Probe = { now?: number; steps?: { step?: string; ok?: boolean; fault?: Fault | null; date?: string | null }[] }

const MINUTE = 60_000
const names = ['write', 'read', 'delete'] as const

async function fromPanel(b: Bucket, key: string): Promise<string | null> {
  const note = 'imperium storage test'
  let id = ''
  let made = false
  try {
    id = await begin(b, key)
    await putPart(b, key, id, 1, new TextEncoder().encode(note))
    await complete(b, key, id, await sentParts(b, key, id))
    made = true
    id = ''
    const there = await look(b, key)
    const again = there && (await look(b, key, there.version))
    if (!there || !again || !whole(there, note.length, 1) || (await read(b, key, again.version && there.version)) !== note) throw new StorageError({ kind: 'http', status: 502, code: 'WrongContent' })
    await remove(b, key, there.version)
    return null
  } catch (e) {
    if (id) await abandon(b, key, id).catch(() => {})
    if (made) await remove(b, key).catch(() => {})
    if (e instanceof StorageError) return explain(e.fault, b)
    throw e
  }
}

export async function testStorage(d: Destination, wanted: string | null): Promise<StorageTest> {
  const b = d.bucket!
  const key = [b.prefix, `imperium-test-${crypto.randomUUID()}`].filter(Boolean).join('/')
  const checks: StorageTest['checks'] = []
  const first = await fromPanel(b, key)
  checks.push({ name: 'multipart', ok: !first, error: first })
  if (first) return { ok: false, node: null, checks, message: first }

  const [node] = wanted
    ? await sql`select id::text, name from nodes where id = ${wanted}`
    : await sql`select id::text, name from nodes where token_enc is not null and not maintenance order by (backup_destination_id is not distinct from ${d.id}::bigint) desc, (last_seen_at > now() - ${ONLINE}::interval) desc nulls last, id limit 1`
  if (wanted && !node) throw bad('That node was not found.', 'node')
  if (!node) return { ok: true, node: null, checks, message: 'The panel can use this storage. Nodes send the backups, so test it again once a node is connected.' }

  const name = node.name as string
  let probe: Probe
  try {
    probe = await (await daemonFor(node.id)).call<Probe>('POST', '/api/backups/test', { put: presign(b, 'PUT', key), get: presign(b, 'GET', key), delete: presign(b, 'DELETE', key), private: b.allowPrivate === true }, undefined, 90_000)
  } catch (e) {
    if (!(e instanceof ApiError)) throw e
    const message = e.status === 404 ? `The panel can use this storage, but ${name} runs an older Imperium that can't. Update the node.` : `The panel can use this storage, but ${name} could not be asked: ${e.message}`
    return { ok: false, node: name, checks, message }
  }
  const steps = Array.isArray(probe?.steps) ? probe.steps : []
  for (const step of names) {
    const s = steps.find((x) => x?.step === step)
    if (!s) continue
    checks.push({ name: step, ok: s.ok === true, error: s.ok === true ? null : explain(s.fault ?? { kind: 'network' }, b, name) })
  }
  const failed = checks.find((x) => !x.ok)
  if (failed) return { ok: false, node: name, checks, message: failed.error! }
  if (checks.length < 4) return { ok: false, node: name, checks, message: `${name} did not finish the test. Try again.` }
  const real = Date.parse(steps.find((s) => s.date)?.date ?? '')
  const off = (t: number) => Number.isFinite(real) && Math.abs(t - real) > 5 * MINUTE
  const late = off(Date.now()) ? "the panel's machine" : probe.now && off(probe.now * 1000) ? name : null
  return { ok: true, node: name, checks, message: late ? `It works, but the clock on ${late} is wrong. Turn on time sync there before it stops working.` : `${name} wrote a small file, read it back and deleted it.` }
}
