import { sql } from '../db'
import { conflict } from '../http'
import { Beat, type ImportRow } from './store'

export async function undoBlocker(importId: string): Promise<string | null> {
  const [r] = await sql`
    select count(*)::int as n, min(s.name) as name from ptero_links l join servers s on s.id = l.target join nodes n on n.id = s.node_id
    where l.kind = 'server' and l.created and l.import_id = ${importId}::uuid and n.token_enc is not null`
  if (!r?.n) return null
  const [m] = await sql`select n.name from ptero_takeovers t join nodes n on n.id = t.node_id where t.import_id = ${importId}::uuid and n.token_enc is not null and not exists (select 1 from jsonb_each(t.servers) where value ->> 'state' = 'imperium') limit 1`
  if (m) return `${m.name} is connected to Imperium. Run 'sudo imperiumd wings rollback' on it first.`
  return `${r.n === 1 ? `${r.name} already runs` : `${r.n} servers already run`} on Imperium. Send ${r.n === 1 ? 'it' : 'them'} back to Wings first, so no files are lost.`
}

const ORDER = ['schedule', 'database', 'backup', 'server', 'mount', 'database_host', 'template', 'ssh_key', 'allocation', 'node', 'location', 'user'] as const

export async function undoImport(r: ImportRow): Promise<{ removed: number; kept: string[] }> {
  const why = await undoBlocker(r.id)
  if (why) throw conflict(why)
  const beat = new Beat(r.id, 'undoing')
  const kept: string[] = []
  let removed = 0
  for (const [part, kind] of ORDER.entries()) {
    const links = (await sql`select ref, target::text from ptero_links where import_id = ${r.id}::uuid and kind = ${kind} and created order by target desc`) as { ref: string; target: string }[]
    for (const [i, l] of links.entries()) {
      await beat.at({ step: 'undo', detail: '', done: i, total: links.length, part, parts: ORDER.length })
      const left = await sql.begin(async (tx) => {
        let gone: unknown[] = []
        let keep: string | null = null
        if (kind === 'schedule') gone = await tx`delete from schedules where id = ${l.target} returning 1`
        else if (kind === 'database') gone = await tx`delete from server_databases where id = ${l.target} returning 1`
        else if (kind === 'backup') {
          await tx`update backups set object = null where id = ${l.target}`
          gone = await tx`delete from backups where id = ${l.target} returning 1`
        } else if (kind === 'server') {
          const [s] = await tx`select s.name, n.token_enc is not null as live from servers s join nodes n on n.id = s.node_id where s.id = ${l.target} for update of s`
          if (s?.live) throw conflict(`${s.name} started to run on Imperium meanwhile. Send it back to Wings first.`)
          await tx`update backups set object = null where server_id = ${l.target}`
          gone = await tx`delete from servers where id = ${l.target} returning 1`
        } else if (kind === 'mount') gone = await tx`delete from mounts where id = ${l.target} returning 1`
        else if (kind === 'database_host') {
          const [h] = await tx`select name, exists (select 1 from server_databases where host_id = h.id) as used from database_hosts h where id = ${l.target}`
          if (h?.used) keep = `Database host ${h.name}, other servers use it`
          else gone = await tx`delete from database_hosts where id = ${l.target} returning 1`
        } else if (kind === 'template') {
          const [t] = await tx`select name, exists (select 1 from servers where template_id = t.id) as used from templates t where id = ${l.target}`
          if (t?.used) keep = `Template ${t.name}, other servers use it`
          else gone = await tx`delete from templates where id = ${l.target} returning 1`
        } else if (kind === 'ssh_key') gone = await tx`delete from ssh_keys where id = ${l.target} returning 1`
        else if (kind === 'allocation') gone = await tx`delete from allocations where id = ${l.target} and server_id is null returning 1`
        else if (kind === 'node') {
          const [n] = await tx`select name, token_enc is not null as live, exists (select 1 from servers where node_id = n.id) as used, exists (select 1 from database_hosts where node_id = n.id) as hosts from nodes n where id = ${l.target}`
          if (n?.used || n?.live) keep = `Node ${n.name}, ${n.live ? 'it is connected' : 'other servers are on it'}`
          else if (n?.hosts) keep = `Node ${n.name}, a database host belongs to it`
          else gone = await tx`delete from nodes where id = ${l.target} returning 1`
        } else if (kind === 'location') {
          const [x] = await tx`select name, exists (select 1 from nodes where location_id = l.id) as used, exists (select 1 from database_hosts where location_id = l.id) as hosts from locations l where id = ${l.target}`
          if (x?.used) keep = `Location ${x.name}, a node uses it`
          else if (x?.hosts) keep = `Location ${x.name}, a database host belongs to it`
          else gone = await tx`delete from locations where id = ${l.target} returning 1`
        } else {
          const [u] = await tx`select username::text, admin, exists (select 1 from servers where owner_id = u.id) as owns, exists (select 1 from server_members where user_id = u.id) as member from users u where id = ${l.target}`
          if (u?.owns) keep = `${u.username}, they own other servers`
          else if (u?.member) keep = `${u.username}, they have access to other servers`
          else if (u && l.target === r.actor_id) keep = `${u.username}, that is you`
          else gone = await tx`delete from users where id = ${l.target} returning 1`
        }
        if (keep) return keep
        await tx`delete from ptero_links where kind = ${kind} and ref = ${l.ref}`
        removed += gone.length
        return null
      })
      if (left && kept.length < 200) kept.push(left)
    }
  }
  await sql`delete from ptero_links where import_id = ${r.id}::uuid and not created`
  return { removed, kept }
}
