import { spawnSync } from 'node:child_process'
import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { processesOf, serveRunner, type As } from './server'

const socket = process.env.PLUGIN_RUNNER_SOCKET || '/run/imperium/plugins.sock'
const root = '/tmp'
const setpriv = Bun.which('setpriv') ?? '/bin/setpriv'

const as: As = (uid, cmd) => [setpriv, '--reuid', String(uid), '--regid', String(uid), '--clear-groups', '--no-new-privs', '--inh-caps=-all', '--ambient-caps=-all', '--', ...cmd]

const owned = (uid: number) =>
  readdirSync(root).filter((e) => {
    try {
      return statSync(join(root, e)).uid === uid
    } catch {
      return false
    }
  })

async function sweep(uid: number) {
  for (let i = 0; i < 40; i++) {
    const left = owned(uid)
    if (!processesOf(uid).length && !left.length) return
    const [bin, ...args] = as(uid, ['/bin/sh', '-c', 'kill -9 -1 2>/dev/null; cd "$1" && shift && chmod -R u+rwX -- "$@" 2>/dev/null; rm -rf -- "$@"', 'sh', root, ...left])
    spawnSync(bin!, args, { stdio: 'ignore', timeout: 10_000 })
    await Bun.sleep(25)
  }
  console.error('plugin sandbox: a plugin would not stop, so the whole sandbox restarts')
  process.exit(1)
}

const [bin, ...args] = as(65_000, ['/bin/true'])
const check = spawnSync(bin!, args, { encoding: 'utf8' })
if (check.status !== 0) {
  console.error(`plugin sandbox: cannot switch users, so no plugin will run here. ${check.stderr || check.error?.message || ''}`)
  process.exit(1)
}

serveRunner({ socket, root, runtime: join(import.meta.dir, '..', 'sdk', 'server', 'runtime.ts'), as, sweep, processes: 128 })
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => process.exit(0))
console.log(`plugin sandbox listening on ${socket}`)
