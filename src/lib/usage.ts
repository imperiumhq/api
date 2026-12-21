import { sql, type Sql } from './db'

export type Sample = {
  server_id: string
  at: string
  cpu_pct: number | null
  cpu_peak: number | null
  mem_mib: number | null
  disk_mib: number | null
  rx_bytes: number | null
  tx_bytes: number | null
  players: number | null
}

export async function saveSamples(rows: Sample[], slots: Map<string, number> = new Map(), db: Sql = sql) {
  if (rows.length)
    await db`insert into usage_samples (server_id, at, cpu_pct, cpu_peak, mem_mib, disk_mib, rx_bytes, tx_bytes, players)
      select server_id, at, cpu_pct, cpu_peak, mem_mib, disk_mib, rx_bytes, tx_bytes, players
      from jsonb_to_recordset(${JSON.stringify(rows)}::text::jsonb) as x (server_id bigint, at timestamptz, cpu_pct real, cpu_peak real, mem_mib int, disk_mib int, rx_bytes bigint, tx_bytes bigint, players int)
      on conflict (server_id, at) do update set cpu_pct = excluded.cpu_pct, cpu_peak = greatest(usage_samples.cpu_peak, excluded.cpu_peak), mem_mib = excluded.mem_mib,
        disk_mib = excluded.disk_mib, rx_bytes = excluded.rx_bytes, tx_bytes = excluded.tx_bytes, players = excluded.players`
  if (slots.size)
    await db`update servers s set slots = x.slots from jsonb_to_recordset(${JSON.stringify([...slots].map(([id, n]) => ({ id, slots: n })))}::text::jsonb) as x (id bigint, slots int) where s.id = x.id and s.slots is distinct from x.slots`
}

export const KEEP_MINUTES_DAYS = 2

export async function compactUsage(db: Sql = sql, now = new Date()) {
  const until = new Date(Math.floor(now.getTime() / 3_600_000) * 3_600_000 - KEEP_MINUTES_DAYS * 86_400_000)
  return db.begin(async (tx) => {
    await tx`
      create temp table usage_hours on commit drop as
      select server_id, date_trunc('hour', at) as hour, avg(cpu_pct)::real as cpu_pct, max(coalesce(cpu_peak, cpu_pct))::real as cpu_peak, round(avg(mem_mib))::int as mem_mib,
        (array_agg(disk_mib order by at desc) filter (where disk_mib is not null))[1] as disk_mib, sum(rx_bytes)::bigint as rx_bytes, sum(tx_bytes)::bigint as tx_bytes, max(players) as players
      from usage_samples
      where at < ${until} and at >= ${until}::timestamptz - interval '3 days'
      group by server_id, date_trunc('hour', at)
      having count(*) > 1`
    await tx`delete from usage_samples u using usage_hours h where u.server_id = h.server_id and u.at >= h.hour and u.at < h.hour + interval '1 hour'`
    const rows = await tx`
      insert into usage_samples (server_id, at, cpu_pct, cpu_peak, mem_mib, disk_mib, rx_bytes, tx_bytes, players)
      select server_id, hour, cpu_pct, cpu_peak, mem_mib, disk_mib, rx_bytes, tx_bytes, players from usage_hours returning 1`
    return rows.length
  })
}

type Counters = { at: number; rx: number; tx: number; up: number }
const last = new Map<string, Counters>()
const GAP_MS = 10 * 60_000

export const forgetCounters = () => last.clear()

export function traffic(id: string, now: Counters): { rx: number | null; tx: number | null } {
  const was = last.get(id)
  last.set(id, now)
  if (!was || now.at - was.at > GAP_MS || now.at <= was.at) return { rx: null, tx: null }
  if (now.up < was.up || now.rx < was.rx || now.tx < was.tx) return { rx: now.rx, tx: now.tx }
  return { rx: now.rx - was.rx, tx: now.tx - was.tx }
}
