import { createApp } from './app'
import { isDemo, startDemo } from './demo'
import { startJobs } from './jobs'
import { sql } from './lib/db'
import { migrate } from './lib/migrate'
import { codeNotice, issueCode } from './lib/setup'
import { startAll, stopAll } from './plugins/supervisor'
import { serving } from './serve'

const applied = await migrate(sql)
if (applied.length) console.log(`applied ${applied.join(', ')}`)

const port = Number(process.env.PORT ?? 3080)
Bun.serve({ port, ...serving(createApp()), idleTimeout: 45 })
if (isDemo()) await startDemo()
else if (process.env.NODE_ENV !== 'test') {
  startJobs(Number(process.env.JOB_INTERVAL_MS ?? 60_000))
  void startAll()
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => void stopAll().finally(() => process.exit(0)))
}
console.log(`Imperium API on http://localhost:${port}/api`)
if (!isDemo()) {
  const code = await issueCode()
  if (code) console.log(codeNotice(code))
}
