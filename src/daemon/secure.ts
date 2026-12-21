import { open, seal, token } from '../lib/crypto'
import { sql, type Sql } from '../lib/db'
import { ApiError } from '../lib/http'
import { identityFits, newNonce } from '../lib/node-sign'
import { HttpDaemon, strange, type Source, type Target } from './http'
import { connectionOf, fingerprintOf, nodeFetch, placeOf, plainOf, readCertificate } from './place'

type Row = { id: string; name: string; api_url: string | null; token_enc: Uint8Array | null; token_next_enc: Uint8Array | null; tls_cert: string | null; paired_at: Date | null; key_changed_at: Date | null }

export type Trouble = 'old_daemon' | 'no_answer' | 'changed_answer' | 'blocked' | 'certificate'

const started = Date.now()
export const secureTiming = { settleMs: 15 * 60_000, lookMs: 5 * 60_000, strangeMs: 60_000, keyMs: 10 * 60_000, answerMs: 5_000 }

const looked = new Map<string, number>()
const keyTried = new Map<string, number>()
const troubles = new Map<string, Trouble>()
const going = new Map<string, Promise<unknown>>()

export const troubleOf = (nodeId: string) => troubles.get(nodeId) ?? null

export function calm(nodeId: string) {
  if (troubles.get(nodeId) === 'certificate') troubles.delete(nodeId)
}

export function forgetSecure(nodeId?: string) {
  for (const m of [looked, keyTried, troubles]) nodeId === undefined ? m.clear() : m.delete(nodeId)
}

async function row(id: string): Promise<Row> {
  const [n] = (await sql`select id::text, name, api_url, token_enc, token_next_enc, tls_cert, paired_at, key_changed_at from nodes where id = ${id}`) as Row[]
  if (!n) throw new ApiError(404, 'not_found', 'Node was not found.')
  return n
}

async function targetOf(n: Row): Promise<Target> {
  if (!n.api_url || !n.token_enc) throw new ApiError(503, 'node_unlinked', 'This node has not finished connecting yet.')
  return {
    id: n.id,
    place: placeOf(n.api_url, n.tls_cert),
    key: await open(n.token_enc),
    next: n.token_next_enc ? { key: await open(n.token_next_enc), sealed: n.token_next_enc } : null,
  }
}

const once = <T>(what: string, work: () => Promise<T>): Promise<T> => {
  const now = going.get(what) as Promise<T> | undefined
  if (now) return now
  const p = work().finally(() => going.delete(what))
  going.set(what, p)
  return p
}

const wrote = (action: string, target: string, after: Record<string, unknown>, db: Sql = sql) => db`insert into audit_log (actor_id, action, target, before, after, ip) values (null, ${action}, ${target}, null, ${after}, null)`

type Proof = { cert: string } | Extract<Trouble, 'old_daemon' | 'no_answer' | 'changed_answer'>

export async function prove(url: string, key: string): Promise<Proof> {
  const nonce = newNonce()
  let said: { certificate?: unknown; proof?: unknown }
  try {
    const res = await fetch(`${plainOf(url)}/api/identity?nonce=${nonce}`, { redirect: 'error', signal: AbortSignal.timeout(secureTiming.answerMs), headers: { accept: 'application/json' } })
    const text = await res.text()
    if (!res.ok || text.length > 32_768) return 'old_daemon'
    said = JSON.parse(text) as typeof said
  } catch (e) {
    return e instanceof SyntaxError ? 'old_daemon' : 'no_answer'
  }
  if (!said || typeof said !== 'object' || said.proof === undefined) return 'old_daemon'
  const cert = readCertificate(said.certificate)
  return cert && identityFits(key, nonce, fingerprintOf(cert), said.proof) ? { cert } : 'changed_answer'
}

async function works(url: string, cert: string, key: string) {
  const place = placeOf(url, cert)
  try {
    const res = await nodeFetch(place, `${place.url}/api/system`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10_000) })
    await res.body?.cancel()
    return res.ok
  } catch {
    return false
  }
}

const settled = (n: Row, now: number) => (n.paired_at !== null && n.paired_at.getTime() >= started) || now - started >= secureTiming.settleMs

async function encrypt(n: Row): Promise<void> {
  const { key } = await targetOf(n)
  const proof = await prove(n.api_url!, key)
  if (typeof proof === 'string') return void troubles.set(n.id, proof)
  if (!(await works(n.api_url!, proof.cert, key))) return void troubles.set(n.id, 'blocked')
  const done = await sql`update nodes set tls_cert = ${proof.cert}, api_url = ${placeOf(n.api_url!, proof.cert).url}, encrypted_at = now()
    where id = ${n.id} and tls_cert is null and token_enc = ${n.token_enc} and api_url = ${n.api_url} returning id`
  if (!done.length) return
  troubles.delete(n.id)
  await wrote('nodes.encrypted', n.name, { fingerprint: fingerprintOf(proof.cert) })
}

async function accept(n: Row): Promise<void> {
  const { key, next } = await targetOf(n)
  let proof = await prove(n.api_url!, key)
  let mine = key
  if (proof === 'changed_answer' && next) {
    proof = await prove(n.api_url!, next.key)
    mine = next.key
  }
  if (typeof proof === 'string' || proof.cert === n.tls_cert || !(await works(n.api_url!, proof.cert, mine))) return void troubles.set(n.id, 'certificate')
  const { cert } = proof
  await sql.begin(async (tx) => {
    const done = await tx`update nodes set tls_cert = ${cert} where id = ${n.id} and tls_cert = ${n.tls_cert} returning id`
    if (!done.length) return
    await wrote('nodes.certificate_changed', n.name, { fingerprint: fingerprintOf(cert), was: fingerprintOf(n.tls_cert!) }, tx as unknown as Sql)
    await tx`insert into notifications (user_id, kind, title, body) select id, 'node', ${`${n.name} has a new certificate`}, ${'It proved with its key that it is still the same node, so nothing stops. If nobody touched that machine, look at it.'} from users where admin and suspended_at is null`
  })
  troubles.delete(n.id)
}

const due = (when: Map<string, number>, id: string, every: number) => {
  const now = Date.now()
  if (now - (when.get(id) ?? -Infinity) < every) return false
  when.set(id, now)
  return true
}

const source = (id: string): Source => ({
  load: async () => targetOf(await row(id)),
  async promoted(t) {
    if (t.next) await promote(id, t.next.sealed)
  },
  async strange() {
    if (due(looked, id, secureTiming.strangeMs)) await once(`accept ${id}`, async () => accept(await row(id)))
  },
})

export async function promote(id: string, sealed: Uint8Array) {
  await sql`update nodes set token_enc = token_next_enc, token_next_enc = null, key_changed_at = now() where id = ${id} and token_next_enc = ${sealed}`
}

export async function connect(id: string): Promise<HttpDaemon> {
  let n = await row(id)
  if (n.api_url && n.token_enc && connectionOf(n.api_url, n.tls_cert) === 'open' && settled(n, Date.now())) {
    if (due(looked, id, secureTiming.lookMs)) {
      const old = n
      await once(`encrypt ${id}`, () => encrypt(old))
      n = await row(id)
    } else await going.get(`encrypt ${id}`)
    if (!n.tls_cert && troubles.get(id) === 'changed_answer') throw strange()
  }
  return new HttpDaemon(await targetOf(n), source(id))
}

async function busy(id: string) {
  const [r] = await sql`select
    exists (select 1 from server_transfers where finished_at is null and (from_node = ${id} or to_node = ${id})) or
    exists (select 1 from ptero_moves where state = 'sending' and to_node = ${id}) or
    exists (select 1 from ptero_takeovers where node_id = ${id} and state not in ('done', 'failed', 'rolled_back') and changed_at > now() - interval '1 day') as busy`
  return !!r?.busy
}

export async function changeKey(id: string, asked = false): Promise<boolean> {
  return once(`key ${id}`, async () => {
    let n = await row(id)
    const kind = connectionOf(n.api_url, n.tls_cert)
    if (!n.token_enc || (kind !== 'encrypted' && kind !== 'certificate')) {
      if (asked) throw new ApiError(409, 'not_encrypted', 'The connection to this node is not encrypted, so a new key can not be sent safely.')
      return false
    }
    if (!asked && (n.key_changed_at || !settled(n, Date.now()) || !due(keyTried, id, secureTiming.keyMs))) return false
    if (await busy(id)) {
      if (asked) throw new ApiError(409, 'conflict', 'A server is moving to or from this node. Change the key when it is done.')
      return false
    }
    if (!n.token_next_enc) {
      await sql`update nodes set token_next_enc = ${await seal(token())} where id = ${id} and token_next_enc is null and token_enc = ${n.token_enc}`
      n = await row(id)
      if (!n.token_next_enc) return false
    }
    const sealed = n.token_next_enc!
    const target = await targetOf(n)
    const said = await new HttpDaemon(target, source(id)).call<{ rotated?: unknown }>('POST', '/api/system/secure', { key: target.next!.key }, undefined, 15_000)
    if (said?.rotated === true) await promote(id, sealed)
    else {
      await sql`update nodes set token_next_enc = null, key_changed_at = now() where id = ${id} and token_next_enc = ${sealed}`
      if (asked) throw new ApiError(409, 'conflict', 'This node gets its key from its environment, so it can only be changed on the machine.')
    }
    return said?.rotated === true
  })
}
