import { timingSafeEqual } from 'node:crypto'
import type { SetupChecks, SetupState, SetupStepId, SetupStepState } from '../../contract/types'
import { hash } from './crypto'
import { sql, type Sql } from './db'
import { ONLINE } from './nodes'
import { mailReady } from './settings'

export const setupSteps: readonly SetupStepId[] = ['panel', 'access', 'email', 'node', 'backups', 'games']
export const stepStates: readonly SetupStepState[] = ['todo', 'done', 'skipped']

export const CODE_MINUTES = 60
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

export type SetupRow = { state: SetupState['state']; steps: Partial<Record<SetupStepId, SetupStepState>>; finished_at: Date | null; claimed_at: Date | null; code_hash: string | null; code_live: boolean }

const blank: SetupRow = { state: 'open', steps: {}, finished_at: null, claimed_at: null, code_hash: null, code_live: false }

export async function setupRow(db: Sql = sql, lock = false): Promise<SetupRow> {
  if (lock) await db`insert into panel_setup (id) values (true) on conflict (id) do nothing`
  const [r] = await db`select state, steps, finished_at, claimed_at, code_hash, coalesce(code_expires_at > now(), false) as code_live from panel_setup where id ${lock ? db`for update` : db``}`
  return (r as SetupRow | undefined) ?? blank
}

export const claimLock = (tx: Sql) => tx`select pg_advisory_xact_lock(hashtext('imperium.register'))`

export async function unclaimed(db: Sql = sql) {
  const [r] = await db`select not exists (select 1 from users where admin) and not exists (select 1 from panel_setup where claimed_at is not null) as open`
  return !!r?.open
}

export function newCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  const chars = [...bytes].map((b) => ALPHABET[b & 31]).join('')
  return chars.match(/.{4}/g)!.join('-')
}

export const cleanCode = (given: string) => given.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1')

export function codeMatches(given: string, row: Pick<SetupRow, 'code_hash' | 'code_live'>) {
  const want = Buffer.from(row.code_hash ?? hash(''), 'hex')
  const same = timingSafeEqual(Buffer.from(hash(cleanCode(given)), 'hex'), want)
  return same && !!row.code_hash && row.code_live
}

export async function issueCode(db: Sql = sql): Promise<string | null> {
  return db.begin(async (tx) => {
    await claimLock(tx)
    if (!(await unclaimed(tx))) return null
    const code = newCode()
    await tx`insert into panel_setup (id, code_hash, code_expires_at) values (true, ${hash(cleanCode(code))}, now() + ${`${CODE_MINUTES} minutes`}::interval)
      on conflict (id) do update set code_hash = excluded.code_hash, code_expires_at = excluded.code_expires_at`
    return code
  })
}

export const codeNotice = (code: string) =>
  `This panel has no admin yet. Open it in a browser and enter this setup code:\n\n  ${code}\n\nIt works once, for ${CODE_MINUTES} minutes. For a new one run: bun scripts/imperium.ts setup-code`

async function checks(db: Sql): Promise<SetupChecks> {
  const [mail, [n]] = await Promise.all([
    mailReady(db),
    db`select (select count(*) from nodes where token_enc is not null)::int as nodes,
      (select count(*) from nodes where token_enc is not null and last_seen_at > now() - ${ONLINE}::interval)::int as online,
      (select count(*) from allocations a join nodes d on d.id = a.node_id where a.server_id is null and d.token_enc is not null)::int as ports,
      (select count(*) from templates)::int as templates,
      exists (select 1 from backup_destinations where is_default and kind <> 'local' and config_enc is not null) as storage,
      (select count(*) from servers)::int as servers`,
  ])
  return { mail, storage: n.storage, nodes: n.nodes, nodesOnline: n.online, freePorts: n.ports, templates: n.templates, servers: n.servers }
}

export async function setupView(db: Sql = sql): Promise<SetupState> {
  const [row, c] = await Promise.all([setupRow(db), checks(db)])
  return {
    state: row.state,
    start: row.state === 'open' && c.servers === 0,
    steps: setupSteps.map((id) => ({ id, state: row.steps[id] ?? 'todo' })),
    finishedAt: row.finished_at ? new Date(row.finished_at).toISOString() : null,
    checks: c,
  }
}
