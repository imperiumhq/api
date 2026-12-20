import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { token } from '../src/lib/crypto'
import { sql } from '../src/lib/db'
import { fromEgg, saveTemplate } from '../src/lib/eggs'
import { migrate } from '../src/lib/migrate'

const dir = join(import.meta.dir, '../db/seeds')

async function seedAdmin() {
  const username = process.env.ADMIN_USERNAME ?? 'admin'
  const email = (process.env.ADMIN_EMAIL ?? 'admin@example.com').toLowerCase()
  const [found] = await sql`select id from users where username = ${username} or email = ${email}`
  if (found) {
    console.log(`admin ${username} already exists`)
    return
  }
  const given = process.env.SEED_ADMIN_PASSWORD || process.env.ADMIN_PASSWORD
  const password = given || token(18)
  await sql`insert into users (username, email, name, password_hash, admin, email_verified_at) values (${username}, ${email}, ${username}, ${await Bun.password.hash(password)}, true, now())`
  if (given) console.log(`made admin ${username} with the password from SEED_ADMIN_PASSWORD`)
  else console.log(`made admin ${username} <${email}>, password: ${password}\nThis is the only time it is shown. Change it after you sign in.`)
}

async function seedLocation() {
  const short = process.env.SEED_LOCATION ?? 'local'
  const [found] = await sql`select id from locations where short = ${short}`
  if (found) return console.log(`location ${short} already exists`)
  await sql`insert into locations (short, name) values (${short}, ${process.env.SEED_LOCATION_NAME ?? 'Local'})`
  console.log(`made location ${short}`)
}

async function seedTemplates() {
  const files = (await readdir(dir)).filter((f) => f.endsWith('.json')).sort()
  for (const f of files) {
    const [game, software] = f.replace(/\.json$/, '').split('.')
    const t = fromEgg(JSON.parse(await Bun.file(join(dir, f)).text()), { game, software })
    const [found] = await sql`select id from templates where game = ${t.game} and software = ${t.software} and name = ${t.name}`
    if (found) {
      console.log(`template ${t.name} already exists`)
      continue
    }
    await sql.begin((tx) => saveTemplate(tx, t))
    console.log(`imported template ${t.name} (${t.game}/${t.software}, ${t.variables.length} variables)`)
  }
}

if (import.meta.main) {
  await migrate(sql)
  await seedAdmin()
  await seedLocation()
  await seedTemplates()
  await sql.close()
}

export { seedAdmin, seedLocation, seedTemplates }
