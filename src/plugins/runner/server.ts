import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import { chunks, frame, frameReader, type Frame } from './frames'
import { relative } from './paths'

export type As = (uid: number, cmd: string[]) => string[]

export type RunnerOptions = {
  socket: string
  root: string
  runtime: string
  as: As
  sweep: (uid: number, dir: string) => Promise<void>
  firstUid?: number
  uids?: number
  max?: number
  processes?: number
}

const MAX_QUEUE = 96 * 1024 * 1024

type Start = { id: string; version: string; entry: string }

const limits = (processes: number) => `echo 500 > /proc/self/oom_score_adj 2>/dev/null; ulimit -c 0; ulimit -n 1024; ${processes ? `ulimit -u ${processes}; ` : ''}cd "$1" && shift && exec "$@"`

function parseStart(f: Frame): Start {
  const v = JSON.parse(new TextDecoder().decode(f.data)) as Partial<Start>
  if (typeof v.id !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,127}$/.test(v.id)) throw new Error('The plugin id is not valid.')
  if (typeof v.version !== 'string' || !/^[0-9A-Za-z.+-]{1,64}$/.test(v.version)) throw new Error('The plugin version is not valid.')
  if (!relative(v.entry)) throw new Error('The plugin entry is not valid.')
  return { id: v.id, version: v.version, entry: v.entry }
}

const exit = (c: ChildProcess) =>
  new Promise<number>((resolve) => {
    c.once('error', () => resolve(127))
    c.once('close', (code, signal) => resolve(code ?? (signal ? 137 : 1)))
  })

export function serveRunner(o: RunnerOptions) {
  const first = o.firstUid ?? 51_000
  const count = o.uids ?? 10_000
  const max = o.max ?? 64
  const used = new Set<number>()
  let next = 0

  const claim = () => {
    if (used.size >= max) return null
    for (;;) {
      const uid = first + (next++ % count)
      if (!used.has(uid)) {
        used.add(uid)
        return uid
      }
    }
  }

  async function handle(sock: Socket) {
    const uid = claim()
    const closed = new Promise<void>((r) => sock.once('close', () => r()))
    let gone = false
    void closed.then(() => (gone = true))
    sock.on('error', () => sock.destroy())
    if (uid === null) {
      sock.end(frame('R', `The sandbox already runs ${max} plugins.`))
      return
    }
    const dir = join(o.root, `p-${randomBytes(16).toString('hex')}`)
    const env = { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', HOME: join(dir, 'tmp'), TMPDIR: join(dir, 'tmp'), TZ: 'UTC', NO_COLOR: '1', NODE_ENV: 'production', BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' }
    let start: Start | null = null
    let target: ChildProcess | null = null
    let settled!: () => void
    const go = new Promise<void>((r) => (settled = r))
    let failed = ''
    let ready = false

    const put = async (data: Uint8Array) => {
      if (gone || sock.write(data)) return
      await Promise.race([new Promise<void>((r) => sock.once('drain', () => r())), closed])
    }
    const pass = async (kind: 'O' | 'E', from: Readable) => {
      try {
        for await (const c of from) for (const f of chunks(kind, c as Uint8Array)) await put(f)
      } catch {}
    }
    const early: Uint8Array[] = []
    const give = (data: Uint8Array) => {
      const stdin = target?.stdin
      if (!stdin || stdin.destroyed) return
      stdin.write(data)
      if (stdin.writableLength > MAX_QUEUE) throw new Error('The plugin stopped reading its messages.')
    }
    const launch = (cmd: string[], cwd: string, extra: Record<string, string> = {}) => {
      const [bin, ...args] = o.as(uid, ['/bin/sh', '-c', limits(o.processes ?? 0), 'sh', cwd, ...cmd])
      const c = spawn(bin!, args, { cwd: '/', env: { ...env, ...extra }, stdio: ['pipe', 'pipe', 'pipe'] })
      c.stdin.on('error', () => {})
      return c
    }

    const read = frameReader((f) => {
      if (f.kind === 'K') sock.destroy()
      else if (f.kind === 'S' && !start) {
        start = parseStart(f)
        target = launch(['/bin/sh', '-c', 'umask 077 && mkdir "$1" "$1/pkg" "$1/tmp" && exec "$2" "$3" "$1/pkg"', 'sh', dir, process.execPath, join(import.meta.dir, 'unpack.ts')], '/')
        const unpack = target
        let problem = ''
        unpack.stdout!.resume()
        unpack.stderr!.on('data', (d) => (problem = (problem + d).slice(-2000)))
        void exit(unpack).then((code) => {
          if (code !== 0) failed = `The sandbox could not unpack the plugin. ${problem.trim()}`
          settled()
        })
      } else if ((f.kind === 'F' || f.kind === 'D') && start && !ready) give(frame(f.kind, f.data))
      else if (f.kind === 'G' && start && !ready) {
        ready = true
        target?.stdin?.end()
        target = null
      } else if (f.kind === 'I' && ready) target ? give(f.data) : early.push(f.data)
      else throw new Error('That message was not expected.')
    })
    sock.on('data', (d) => {
      try {
        read(d as Uint8Array)
      } catch (e) {
        failed ||= e instanceof Error ? e.message : 'The sandbox could not read that message.'
        sock.end(frame('R', failed))
        sock.destroySoon()
        settled()
      }
    })

    await Promise.race([go, closed])
    if (!gone && !failed && start) {
      const s: Start = start
      const pkg = join(dir, 'pkg')
      const child = launch([process.execPath, o.runtime, join(pkg, s.entry)], pkg, { IMPERIUM_PLUGIN_ID: s.id, IMPERIUM_PLUGIN_VERSION: s.version, IMPERIUM_PLUGIN_TRUSTED: '0' })
      target = child
      for (const d of early.splice(0)) give(d)
      const done = exit(child)
      const out = Promise.all([pass('O', child.stdout!), pass('E', child.stderr!)])
      const quit = new Promise<number>((r) => child.once('exit', (code) => r(code ?? 137)))
      const code = await Promise.race([quit, done, closed.then(() => null)])
      await o.sweep(uid, dir)
      if (code !== null) {
        await Promise.race([out, closed])
        if (!gone) sock.end(frame('X', String(code)))
      }
    } else {
      if (failed && !gone && !sock.writableEnded) sock.end(frame('R', failed.slice(0, 2000)))
      await o.sweep(uid, dir)
    }
    used.delete(uid)
  }

  if (existsSync(o.socket)) unlinkSync(o.socket)
  const server = createServer((s) => {
    handle(s).catch((e) => {
      console.error(`plugin sandbox: ${e instanceof Error ? e.message : e}`)
      s.destroy()
    })
  })
  const mask = process.umask(0o007)
  server.listen(o.socket, () => process.umask(mask))
  return server
}

export const processesOf = (uid: number) =>
  readdirSync('/proc').filter((p) => {
    if (!/^\d+$/.test(p)) return false
    try {
      return statSync(`/proc/${p}`).uid === uid
    } catch {
      return false
    }
  })
