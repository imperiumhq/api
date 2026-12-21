import { readdir, readFile } from 'node:fs/promises'
import { createConnection, type Socket } from 'node:net'
import { join } from 'node:path'
import { ApiError } from '../../lib/http'
import { chunks, frame, frameReader } from './frames'

export type Child = {
  stdin: { write(data: string | Uint8Array): unknown; flush(): unknown }
  stdout: ReadableStream<Uint8Array>
  stderr: ReadableStream<Uint8Array>
  exited: Promise<number | null>
  kill(signal?: number): void
}

export const runnerSocket = () => process.env.PLUGIN_RUNNER_SOCKET || ''

export function connectRunner(path = runnerSocket()): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const sock = createConnection({ path })
    const fail = () => {
      clearTimeout(timer)
      sock.destroy()
      reject(new ApiError(503, 'sandbox_unavailable', 'The plugin sandbox is not running, so this plugin stays off until it is back. Check the imperium-plugins container.'))
    }
    const timer = setTimeout(fail, 5000)
    sock.once('error', fail)
    sock.once('connect', () => {
      clearTimeout(timer)
      sock.off('error', fail)
      sock.on('error', () => sock.destroy())
      resolve(sock)
    })
  })
}

function source(sock: Socket) {
  let ctl!: ReadableStreamDefaultController<Uint8Array>
  let done = false
  const stream = new ReadableStream<Uint8Array>(
    {
      start: (c) => void (ctl = c),
      pull: () => void sock.resume(),
    },
    { highWaterMark: 16 * 1024 * 1024, size: (c) => c?.byteLength ?? 0 },
  )
  return {
    stream,
    push(data: Uint8Array) {
      if (done) return
      ctl.enqueue(data)
      if ((ctl.desiredSize ?? 1) <= 0) sock.pause()
    },
    end() {
      if (done) return
      done = true
      ctl.close()
    },
  }
}

export function runInSandbox(sock: Socket, plugin: { id: string; version: string; entry: string; dir: string }): Child {
  const out = source(sock)
  const err = source(sock)
  let finish!: (code: number | null) => void
  const exited = new Promise<number | null>((r) => (finish = r))
  const read = frameReader((f) => {
    if (f.kind === 'O') out.push(f.data)
    else if (f.kind === 'E') err.push(f.data)
    else if (f.kind === 'R') err.push(Buffer.concat([f.data, Buffer.from('\n')]))
    else if (f.kind === 'X') finish(Number(new TextDecoder().decode(f.data)))
  })
  sock.on('data', (d: Uint8Array | string) => {
    try {
      read(d as Uint8Array)
    } catch {
      sock.destroy()
    }
  })
  sock.on('close', () => {
    out.end()
    err.end()
    finish(null)
  })
  const put = async (data: Uint8Array) => {
    if (sock.destroyed || sock.write(data)) return
    await new Promise<void>((resolve) => {
      const go = () => {
        sock.off('drain', go)
        sock.off('close', go)
        resolve()
      }
      sock.once('drain', go)
      sock.once('close', go)
    })
  }
  const sendPackage = async () => {
    await put(frame('S', JSON.stringify({ id: plugin.id, version: plugin.version, entry: plugin.entry })))
    for (const e of await readdir(plugin.dir, { recursive: true, withFileTypes: true })) {
      if (!e.isFile()) continue
      const full = join(e.parentPath, e.name)
      await put(frame('F', full.slice(plugin.dir.length + 1)))
      for (const f of chunks('D', await readFile(full))) await put(f)
    }
    await put(frame('G'))
  }
  let sent = false
  const waiting: Uint8Array[] = []
  sendPackage().then(
    () => {
      sent = true
      for (const w of waiting.splice(0)) for (const f of chunks('I', w)) sock.write(f)
    },
    () => sock.destroy(),
  )
  return {
    stdin: {
      write(data) {
        const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data
        if (!sent) waiting.push(bytes)
        else if (!sock.destroyed) for (const f of chunks('I', bytes)) sock.write(f)
      },
      flush() {},
    },
    stdout: out.stream,
    stderr: err.stream,
    exited,
    kill() {
      sock.destroy()
    },
  }
}
