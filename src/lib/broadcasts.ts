import { daemonFor } from '../daemon/client'
import { sql, type Sql } from './db'
import { adminGame, sayCommand } from './gamecmd'
import { ApiError } from './http'
import { liveOf, snapshots } from './live'

type Due = { server_id: string; uuid: string; node_id: string; game: string; software: string; ids: string[]; messages: string[] }

export async function sendBroadcasts(db: Sql = sql) {
  await db`update broadcasts set last_sent_at = now() where enabled and last_sent_at is null`
  const due = (await db`
    select s.id::text as server_id, s.uuid::text, s.node_id::text, s.game, s.software, array_agg(b.id::text order by b.id) as ids, array_agg(b.message order by b.id) as messages
    from broadcasts b join servers s on s.id = b.server_id
    where b.enabled and s.status is null and b.last_sent_at + make_interval(mins => b.every_mins) <= now() + interval '20 seconds'
    group by s.id order by s.id limit 2000`) as Due[]
  if (!due.length) return { sent: 0, waiting: 0 }
  const snaps = await snapshots(due.map((d) => d.node_id), 5_000)
  let sent = 0
  let waiting = 0
  for (const d of due) {
    const { power } = liveOf(snaps, d.node_id, d.uuid)
    if (power === 'unknown') {
      waiting++
      continue
    }
    if (power === 'running') {
      try {
        const game = adminGame(d.game, d.software)
        await (await daemonFor(d.node_id)).call('POST', `/api/servers/${d.uuid}/commands`, { commands: d.messages.map((m) => sayCommand(game, m)) }, undefined, 10_000)
        sent += d.messages.length
      } catch (e) {
        if (!(e instanceof ApiError)) throw e
        waiting++
        continue
      }
    }
    await db`update broadcasts set last_sent_at = now() where id = any(${[...d.ids]}::bigint[])`
  }
  return { sent, waiting }
}
