import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { connectRunner, runInSandbox } from '../../src/plugins/runner/client'
import { decode, encode, lines, type ChildMessage, type RouteResponse } from '../../src/plugins/sdk/server/protocol'

const CANARY = `canary-${crypto.randomUUID()}`
let failed = 0
const say = (ok: boolean, what: string, detail?: unknown) => {
  if (!ok) failed++
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}${ok ? '' : ` ${JSON.stringify(detail)}`}`)
}

async function plugin(id: string, dir: string) {
  const child = runInSandbox(await connectRunner(), { id, version: '1.0.0', entry: 'server.js', dir })
  let hello!: () => void
  const ready = new Promise<void>((r) => (hello = r))
  const waits = new Map<number, (m: Extract<ChildMessage, { t: 'reply' }>) => void>()
  const feed = lines(
    (line) => {
      const m = decode<ChildMessage>(line)
      if (m?.t === 'hello') hello()
      else if (m?.t === 'reply') waits.get(m.id)?.(m)
      else if (line.trim()) console.log(`[${id}] ${line.slice(0, 500)}`)
    },
    () => {},
  )
  void (async () => {
    for await (const c of child.stdout) feed(c)
  })()
  void (async () => {
    for await (const c of child.stderr) console.log(`[${id}] ${new TextDecoder().decode(c)}`)
  })()
  await Promise.race([ready, Bun.sleep(15_000).then(() => Promise.reject(new Error(`${id} did not start`)))])
  let n = 0
  return {
    child,
    async get(path: string, query: Record<string, string> = {}) {
      const at = ++n
      const p = new Promise<Extract<ChildMessage, { t: 'reply' }>>((r) => waits.set(at, r))
      child.stdin.write(encode({ t: 'call', id: at, kind: 'route', ctx: 'x', req: { method: 'GET', path, query, headers: {}, body: null, user: null } }))
      const r = await p
      if (!r.ok) throw new Error(r.error.message)
      return JSON.parse(Buffer.from((r.value as RouteResponse).body, 'base64').toString())
    },
  }
}

const victimDir = '/tmp/victim'
mkdirSync(victimDir, { recursive: true })
writeFileSync(join(victimDir, 'server.js'), `const secret = '${CANARY}'\nexport default { routes(r) { r.get('/pid', (c) => c.json({ uid: process.getuid(), secret })) } }`)
const big = new Uint8Array(3 * 1024 * 1024).fill(97)
writeFileSync(join(victimDir, 'big.txt'), big)

const victim = await plugin('lab.victim', victimDir)
const probe = await plugin('lab.sandbox-probe', '/probe')
const before = await victim.get('/pid')
const r = await probe.get('/probe', { canary: CANARY })
for (const [name, c] of Object.entries(r.checks as Record<string, { safe: boolean; detail: unknown }>)) say(c.safe, name, c.detail)
say(r.checks['other plugins stay closed'].detail.seen >= 1, 'the probe could see that another plugin was running', r.checks['other plugins stay closed'].detail)
say((await victim.get('/pid')).secret === CANARY, 'the other plugin kept running')
await probe.get('/linger')
probe.child.kill()
await Bun.sleep(1500)
const again = await plugin('lab.sandbox-probe', '/probe')
const uid = (await again.get('/probe')).checks['runs as its own user'].detail.uid
say(uid !== before.uid, 'plugins get different users', { uid, before })
say(readFileSync('/proc/self/status', 'utf8').includes('Uid:\t10001'), 'the driver ran as the API user')
again.child.kill()
victim.child.kill()
await Bun.sleep(1000)
process.exit(failed ? 1 : 0)
