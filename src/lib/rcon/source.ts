import { connect } from 'node:net'
import { authError, deadline, Output, RCON_LIMITS, rconError, type Result, type Target } from './common'

const AUTH = 3
const EXEC = 2
const VALUE = 0
const AUTH_ID = 0x1d1
const EXEC_ID = 0x1d2
const END_ID = 0x1d3
const MAX_PACKET = 1024 * 1024

export function packet(id: number, type: number, body: string) {
  const b = Buffer.from(body, 'utf8')
  const out = Buffer.alloc(14 + b.length)
  out.writeInt32LE(10 + b.length, 0)
  out.writeInt32LE(id, 4)
  out.writeInt32LE(type, 8)
  b.copy(out, 12)
  return out
}

export function reader(onPacket: (p: { id: number; type: number; body: string }) => void, onBad: () => void) {
  let buf = Buffer.alloc(0)
  return (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk])
    while (buf.length >= 4) {
      const size = buf.readInt32LE(0)
      if (size < 10 || size > MAX_PACKET) return onBad()
      if (buf.length < 4 + size) return
      const id = buf.readInt32LE(4)
      const type = buf.readInt32LE(8)
      const body = buf.subarray(12, 4 + size - 2).toString('utf8')
      buf = buf.subarray(4 + size)
      onPacket({ id, type, body })
    }
  }
}

export function sourceRcon(t: Target, command: string): Promise<Result> {
  return deadline(RCON_LIMITS.total, (done, fail) => {
    const out = new Output()
    let authed = false
    let quiet: ReturnType<typeof setTimeout> | undefined
    const sock = connect({ host: t.host, port: t.port, timeout: RCON_LIMITS.connect })
    const settle = () => {
      clearTimeout(quiet)
      quiet = setTimeout(() => done(out.result()), RCON_LIMITS.quiet * 3)
    }
    sock.on('connect', () => sock.write(packet(AUTH_ID, AUTH, t.password)))
    sock.on('timeout', () => fail(rconError('Could not connect to the game over RCON.', 'rcon_unreachable')))
    sock.on('error', () => fail(rconError('Could not connect to the game over RCON.', 'rcon_unreachable')))
    sock.on('close', () => (authed ? done(out.result()) : fail(rconError('The game closed the RCON connection.', 'rcon_closed'))))
    sock.on(
      'data',
      reader(
        (p) => {
          if (!authed) {
            if (p.type !== 2) return
            if (p.id === -1) return fail(authError())
            if (p.id !== AUTH_ID) return
            authed = true
            sock.setTimeout(0)
            sock.write(Buffer.concat([packet(EXEC_ID, EXEC, command), packet(END_ID, VALUE, '')]))
            settle()
            return
          }
          if (p.id === END_ID) return done(out.result())
          if (p.id !== EXEC_ID) return
          out.add(p.body)
          if (out.full) return done(out.result())
          settle()
        },
        () => fail(rconError('The game sent an RCON packet that is not valid.', 'rcon_failed')),
      ),
    )
    return () => {
      clearTimeout(quiet)
      sock.destroy()
    }
  })
}
