import { hash, token } from '../src/lib/crypto'
import { sql } from '../src/lib/db'
import { ApiError } from '../src/lib/http'
import { migrate } from '../src/lib/migrate'
import { claimLock, codeNotice, issueCode } from '../src/lib/setup'
import { email, password, username } from '../src/routes/account'
import { seedLocation, seedTemplates } from './seed'

const usage = `usage: bun scripts/imperium.ts <command>

  migrate             apply database migrations
  setup               migrations, the default location and the bundled templates
  admin               make the first admin from JSON on stdin: {"email","username","password"}
  setup-code          print a one-time code for making the first admin in the browser
  enrol-token [name]  print a one-time node enrol token, valid for one hour
  status              print whether the panel has an admin yet`

async function stdinJson() {
  const text = await Bun.stdin.text()
  try {
    return JSON.parse(text) as Record<string, unknown>
  } catch {
    throw new Error('admin reads JSON on stdin, like {"email":"you@example.com","username":"admin","password":"..."}')
  }
}

async function admin() {
  const b = await stdinJson()
  const mail = email(b.email)
  const uname = username(b.username)
  const pw = password(b.password)
  const [existing] = await sql`select username, email from users where admin order by id limit 1`
  if (existing) {
    console.log(`an admin already exists: ${existing.username}`)
    return
  }
  const [taken] = await sql`select 1 from users where username = ${uname}::citext or email = ${mail}::citext`
  if (taken) throw new Error('a user with that username or email already exists; promote them in the panel instead')
  const pwHash = await Bun.password.hash(pw)
  await sql.begin(async (tx) => {
    await claimLock(tx)
    const [raced] = await tx`select 1 from users where admin limit 1`
    if (raced) throw new Error('someone else just made the first admin')
    const [u] = await tx`insert into users (username, email, name, password_hash, admin, email_verified_at)
      values (${uname}, ${mail}, ${uname}, ${pwHash}, true, now()) returning id::text`
    await tx`insert into audit_log (actor_id, action, target, before, after, ip) values (${u.id}, 'users.first_admin', ${uname}, null, ${{ username: uname, email: mail, via: 'installer' }}, null)`
  })
  console.log(`made admin ${uname}`)
}

async function setupCode() {
  await migrate(sql)
  const code = await issueCode()
  if (!code) throw new Error('this panel already has an admin, so a setup code would do nothing')
  console.log(codeNotice(code))
}

async function enrolToken(name?: string) {
  const [a] = await sql`select id::text from users where admin order by id limit 1`
  if (!a) throw new Error('make an admin first')
  const t = token()
  await sql`insert into node_enrol_tokens (token_hash, node_id, created_by, expires_at) values (${hash(t)}, null, ${a.id}, now() + interval '1 hour')`
  await sql`insert into audit_log (actor_id, action, target, before, after, ip) values (${a.id}, 'nodes.enrol_token', ${name || 'new node'}, null, ${{ via: 'installer' }}, null)`
  console.log(t)
}

async function status() {
  const [a] = await sql`select count(*)::int as n from users where admin`
  console.log(a.n > 0 ? 'admin: yes' : 'admin: no')
}

const [cmd, ...args] = process.argv.slice(2)
try {
  switch (cmd) {
    case 'migrate': {
      const applied = await migrate(sql)
      console.log(applied.length ? `applied ${applied.join(', ')}` : 'up to date')
      break
    }
    case 'setup':
      await migrate(sql)
      await seedLocation()
      await seedTemplates()
      break
    case 'admin':
      await admin()
      break
    case 'setup-code':
      await setupCode()
      break
    case 'enrol-token':
      await enrolToken(args[0])
      break
    case 'status':
      await status()
      break
    default:
      console.error(usage)
      process.exitCode = 2
  }
} catch (e) {
  console.error(`error: ${e instanceof ApiError || e instanceof Error ? e.message : String(e)}`)
  process.exitCode = 1
} finally {
  await sql.close()
}
