import { sql, type Sql } from './db'
import { pruneMailLog } from './mail-log'

export async function accountJobs(db: Sql = sql) {
  const signups = await db`delete from signups where expires_at < now() returning 1`
  const devices = await db`delete from login_devices where seen_at < now() - interval '400 days' returning 1`
  return { signups: signups.length, devices: devices.length, mails: await pruneMailLog(db) }
}
