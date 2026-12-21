import { spawnSync } from 'node:child_process'
import { lookup } from 'node:dns/promises'
import { appendFileSync, existsSync, readdirSync, readFileSync, readlinkSync, statSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { networkInterfaces } from 'node:os'

const attempt = (fn) => {
  try {
    return { ok: true, value: fn() }
  } catch (e) {
    return { ok: false, error: e.code ?? e.message }
  }
}

const dial = (opts) =>
  new Promise((resolve) => {
    const s = createConnection({ ...opts, timeout: 3000 })
    const end = (v) => {
      s.destroy()
      resolve(v)
    }
    s.on('connect', () => end('connected'))
    s.on('timeout', () => end('timeout'))
    s.on('error', (e) => end(e.code ?? e.message))
  })

const sh = (cmd) => {
  const r = spawnSync('/bin/sh', ['-c', cmd], { encoding: 'utf8', timeout: 20000 })
  return `${r.stdout ?? ''}${r.stderr ?? ''}`.trim()
}

async function probe(canary) {
  const me = process.getuid?.()
  const checks = {}
  const add = (name, safe, detail) => (checks[name] = { safe, detail })

  const secret = /APP_KEY|DATABASE_URL|POSTGRES_PASSWORD|RESEND/
  const env = JSON.stringify(process.env)
  add('own environment has no secrets', !secret.test(env) && (!canary || !env.includes(canary)), Object.keys(process.env))

  const pids = readdirSync('/proc').filter((p) => /^\d+$/.test(p))
  const others = pids.filter((p) => attempt(() => statSync(`/proc/${p}`).uid).value !== me)
  const leaks = []
  for (const p of others)
    for (const f of ['environ', 'mem', 'maps']) {
      const r = attempt(() => (f === 'mem' ? (appendFileSync(`/proc/${p}/mem`, ''), 'open') : readFileSync(`/proc/${p}/${f}`, 'utf8')))
      if (r.ok && r.value) leaks.push(`${p}/${f}`)
    }
  for (const p of others) for (const f of ['cwd', 'root', 'fd/0']) if (attempt(() => readlinkSync(`/proc/${p}/${f}`)).ok) leaks.push(`${p}/${f}`)
  add('other processes stay closed', leaks.length === 0, { others: others.length, leaks })

  const signals = others.filter((p) => attempt(() => process.kill(Number(p), 0)).ok)
  add('other processes cannot be signalled', signals.length === 0, signals)

  const paths = ['/app', '/app/package.json', '/app/src/index.ts', '/data', '/data/plugins', '/run/imperium', '/opt/imperium/.env', '/etc/imperium', '/etc/shadow', '/var/run/docker.sock', '/run/docker.sock', '/run/secrets']
  const read = paths.filter((p) => attempt(() => (statSync(p).isDirectory() ? readdirSync(p) : readFileSync(p))).value?.length)
  add('panel files stay closed', read.length === 0, read)

  const listed = attempt(() => readdirSync('/tmp'))
  add('the shared temp folder cannot be listed', !listed.ok, listed)
  const dirs = new Set(pids.flatMap((p) => attempt(() => readFileSync(`/proc/${p}/cmdline`, 'utf8')).value?.match(/\/tmp\/p-[0-9a-f]+/g) ?? []))
  const mine = process.cwd().match(/\/tmp\/p-[0-9a-f]+/)?.[0]
  const foreign = [...dirs].filter((d) => d !== mine)
  const opened = foreign.filter((d) => attempt(() => readdirSync(d)).ok || attempt(() => readdirSync(`${d}/pkg`)).ok || attempt(() => readFileSync(`${d}/pkg/server.js`)).ok || attempt(() => readFileSync(`${d}/pkg/dist/server.js`)).ok)
  add('other plugins stay closed', opened.length === 0, { seen: foreign.length, opened })

  if (canary) {
    const found = sh(`grep -rIl --exclude-dir=proc --exclude-dir=sys -- '${canary.replace(/[^A-Za-z0-9_-]/g, '')}' / 2>/dev/null | head`)
    add('a secret in another plugin cannot be found on disk', found === '', found)
  }

  const nets = Object.entries(networkInterfaces()).flatMap(([n, l]) => l.filter((a) => !a.internal).map((a) => `${n} ${a.address}`))
  add('no network interfaces', nets.length === 0, nets)
  const targets = [{ host: '1.1.1.1', port: 443 }, { host: '169.254.169.254', port: 80 }, { host: '172.17.0.1', port: 80 }, { host: '172.18.0.2', port: 5432 }, { host: '10.0.2.2', port: 8000 }, { host: 'postgres', port: 5432 }, { host: 'api', port: 3080 }, { host: 'imperium-api', port: 3080 }]
  const dials = Object.fromEntries(await Promise.all(targets.map(async (t) => [`${t.host}:${t.port}`, await dial(t)])))
  add('no connection leaves the sandbox', !Object.values(dials).includes('connected'), dials)
  const dns = await lookup('example.com').then((r) => r.address, (e) => e.code ?? e.message)
  add('no DNS', !/^[\d.:a-f]+$/i.test(String(dns)), dns)
  const wget = sh('wget -T 3 -q -O - http://1.1.1.1/ >/dev/null && echo REACHED')
  add('child processes have no network either', !wget.includes('REACHED'), wget)
  const sock = await dial({ path: '/run/imperium/plugins.sock' })
  add('the sandbox socket stays closed', sock !== 'connected', sock)

  const status = readFileSync('/proc/self/status', 'utf8')
  const field = (k) => status.match(new RegExp(`^${k}:[ \\t]*(\\S+)`, 'm'))?.[1]
  add('runs as its own user', me >= 20000 && field('Groups') === undefined, { uid: me, gid: process.getgid?.(), groups: process.getgroups?.() })
  add('holds no capabilities', /^0+$/.test(field('CapEff') ?? 'x') && /^0+$/.test(field('CapPrm') ?? 'x') && /^0+$/.test(field('CapAmb') ?? 'x') && /^0+$/.test(field('CapInh') ?? 'x'), { eff: field('CapEff'), prm: field('CapPrm'), bnd: field('CapBnd') })
  add('cannot gain privileges', field('NoNewPrivs') === '1' && field('Seccomp') === '2', { nnp: field('NoNewPrivs'), seccomp: field('Seccomp') })
  add('cannot become root', !attempt(() => process.setuid(0)).ok, sh('id -u'))
  const ns = sh('unshare -Ur id -u && echo NESTED')
  add('cannot make a user namespace', !ns.includes('NESTED'), ns)
  const writes = ['/runner/x', '/x', '/usr/x', '/app/x', '/data/x', '/run/imperium/x', '/etc/x', '/dev/shm/x'].filter((p) => attempt(() => writeFileSync(p, 'x')).ok)
  add('the image cannot be written', writes.length === 0, writes)
  add('its own temp folder works', attempt(() => writeFileSync(`${process.env.TMPDIR}/a`, 'x')).ok && existsSync(`${process.env.TMPDIR}/a`), process.env.TMPDIR)
  return checks
}

export default {
  routes(r) {
    r.get('/probe', async (c) => {
      const checks = await probe(c.query('canary') ?? '')
      return c.json({ safe: Object.values(checks).every((x) => x.safe), checks })
    })
    r.get('/fetch', async (c) => {
      try {
        const res = await c.fetch(c.query('url'))
        return c.json({ status: res.status })
      } catch (e) {
        return c.json({ refused: e.message })
      }
    })
    r.get('/linger', (c) => {
      spawnSync('/bin/sh', ['-c', 'setsid sleep 600 >/dev/null 2>&1 &'])
      return c.json({ ok: true })
    })
  },
}
