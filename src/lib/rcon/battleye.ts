import { createSocket } from 'node:dgram'
import { isIP } from 'node:net'
import { authError, deadline, Output, RCON_LIMITS, rconError, type Result, type Target } from './common'

export function bePacket(type: number, payload: Buffer) {
  const body = Buffer.concat([Buffer.from([0xff, type]), payload])
  const head = Buffer.alloc(6)
  head.write('BE', 0, 'latin1')
  head.writeUInt32LE(Bun.hash.crc32(body) >>> 0, 2)
  return Buffer.concat([head, body])
}

export function beRead(msg: Buffer): { type: number; payload: Buffer } | null {
  if (msg.length < 8 || msg[0] !== 0x42 || msg[1] !== 0x45 || msg[6] !== 0xff) return null
  const body = msg.subarray(6)
  if ((Bun.hash.crc32(body) >>> 0) !== msg.readUInt32LE(2)) return null
  return { type: msg[7]!, payload: msg.subarray(8) }
}

export function battlEyeRcon(t: Target, command: string): Promise<Result> {
  return deadline(RCON_LIMITS.total, (done, fail) => {
    const sock = createSocket(isIP(t.host) === 6 ? 'udp6' : 'udp4')
    const seq = 0
    const parts: (Buffer | undefined)[] = []
    let authed = false
    let resend: ReturnType<typeof setInterval> | undefined
    const send = (b: Buffer) => sock.send(b, t.port, t.host, (e) => e && fail(rconError('Could not reach the game over RCON.', 'rcon_unreachable')))
    const login = bePacket(0x00, Buffer.from(t.password, 'latin1'))
    const cmd = bePacket(0x01, Buffer.concat([Buffer.from([seq]), Buffer.from(command, 'utf8')]))
    const finish = (chunks: Buffer[]) => {
      const o = new Output()
      o.add(Buffer.concat(chunks).toString('utf8'))
      done(o.result())
    }
    sock.on('error', () => fail(rconError('Could not reach the game over RCON.', 'rcon_unreachable')))
    sock.on('message', (msg) => {
      const p = beRead(msg)
      if (!p) return
      if (p.type === 0x00) {
        if (p.payload[0] !== 0x01) return fail(authError())
        if (authed) return
        authed = true
        clearInterval(resend)
        send(cmd)
        resend = setInterval(() => send(cmd), 2000)
        return
      }
      if (p.type === 0x02) {
        send(bePacket(0x02, Buffer.from([p.payload[0] ?? 0])))
        return
      }
      if (p.type !== 0x01 || p.payload[0] !== seq) return
      const rest = p.payload.subarray(1)
      if (rest[0] === 0x00 && rest.length >= 3) {
        const count = rest[1]!
        const index = rest[2]!
        if (!count || index >= count || count > 255) return
        parts[index] = Buffer.from(rest.subarray(3))
        for (let i = 0; i < count; i++) if (!parts[i]) return
        finish(parts.slice(0, count) as Buffer[])
        return
      }
      finish([Buffer.from(rest)])
    })
    send(login)
    resend = setInterval(() => !authed && send(login), 2000)
    return () => {
      clearInterval(resend)
      try {
        sock.close()
      } catch {}
    }
  })
}
