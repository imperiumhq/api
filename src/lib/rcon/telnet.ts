import { connect } from 'node:net'
import { authError, deadline, Output, RCON_LIMITS, rconError, type Result, type Target } from './common'

const IAC = 255

export function stripTelnet(b: Buffer) {
  const out: number[] = []
  for (let i = 0; i < b.length; i++) {
    const c = b[i]!
    if (c !== IAC) {
      out.push(c)
      continue
    }
    const cmd = b[i + 1]
    if (cmd === IAC) {
      out.push(IAC)
      i++
    } else if (cmd === 250) {
      const end = b.indexOf(240, i + 2)
      i = end < 0 ? b.length : end
    } else if (cmd !== undefined && cmd >= 251 && cmd <= 254) i += 2
    else i++
  }
  return Buffer.from(out).toString('utf8')
}

const PROMPT = /password\s*:?\s*$/i
const OK = /logon successful|logged in|login successful|authenticated/i
const NO = /password incorrect|wrong password|incorrect password|login failed|invalid password|authentication failed/i

export function telnetRcon(t: Target, command: string): Promise<Result> {
  return deadline(RCON_LIMITS.total, (done, fail) => {
    let stage: 'login' | 'wait' | 'command' = 'login'
    let seen = ''
    let quiet: ReturnType<typeof setTimeout> | undefined
    let nudge: ReturnType<typeof setTimeout> | undefined
    const sock = connect({ host: t.host, port: t.port, timeout: RCON_LIMITS.connect })
    const send = (line: string) => sock.write(`${line}\r\n`)
    const finish = () => {
      const o = new Output()
      o.add(seen.startsWith(command) ? seen.slice(command.length).replace(/^\r?\n/, '') : seen)
      done(o.result())
    }
    const run = () => {
      stage = 'command'
      seen = ''
      send(command)
      quiet = setTimeout(finish, RCON_LIMITS.quiet * 4)
    }
    sock.on('connect', () => {
      sock.setTimeout(0)
      nudge = setTimeout(() => {
        if (stage !== 'login') return
        stage = 'wait'
        send(`login ${t.password}`)
      }, RCON_LIMITS.quiet * 3)
    })
    sock.on('timeout', () => fail(rconError('Could not connect to the game over RCON.', 'rcon_unreachable')))
    sock.on('error', () => fail(rconError('Could not connect to the game over RCON.', 'rcon_unreachable')))
    sock.on('close', () => (stage === 'command' ? finish() : fail(rconError('The game closed the RCON connection.', 'rcon_closed'))))
    sock.on('data', (chunk: Buffer) => {
      const text = stripTelnet(chunk)
      if (stage === 'command') {
        clearTimeout(quiet)
        seen += text
        if (seen.length > RCON_LIMITS.output + command.length + 2) return finish()
        quiet = setTimeout(finish, RCON_LIMITS.quiet)
        return
      }
      seen = (seen + text).slice(-4000)
      if (NO.test(seen)) return fail(authError())
      if (OK.test(seen)) {
        clearTimeout(nudge)
        return run()
      }
      if (stage === 'login' && PROMPT.test(seen.trimEnd())) {
        clearTimeout(nudge)
        stage = 'wait'
        seen = ''
        send(t.password)
      }
    })
    return () => {
      clearTimeout(quiet)
      clearTimeout(nudge)
      try {
        sock.write('exit\r\n')
      } catch {}
      sock.destroy()
    }
  })
}
