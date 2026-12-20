import { sql } from '../src/lib/db'
import { migrate } from '../src/lib/migrate'
import { resetDemo } from '../src/demo/seed'

await migrate(sql)
const out = await resetDemo()
console.log(`demo data reset: ${out.servers} servers`)
await sql.close()
