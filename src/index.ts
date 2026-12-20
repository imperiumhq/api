import { createApp } from './app'
import { startJobs } from './jobs'
import { sql } from './lib/db'
import { migrate } from './lib/migrate'

const applied = await migrate(sql)
if (applied.length) console.log(`applied ${applied.join(', ')}`)

const port = Number(process.env.PORT ?? 3080)
Bun.serve({ port, fetch: createApp().fetch })
if (process.env.NODE_ENV !== 'test') startJobs(Number(process.env.JOB_INTERVAL_MS ?? 60_000))
console.log(`Imperium API on http://localhost:${port}/api`)
