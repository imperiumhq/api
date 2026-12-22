import { authError, deadline, hostFor, Output, RCON_LIMITS, rconError, type Result, type Target } from './common'

const TOO_LONG = 1024 * 1024

export function webRcon(t: Target, command: string): Promise<Result> {
  return deadline(RCON_LIMITS.total, (done, fail) => {
    const out = new Output()
    const id = 1000 + Math.floor(Math.random() * 1_000_000)
    let opened = false
    const ws = new WebSocket(`ws://${hostFor(t.host)}:${t.port}/${encodeURIComponent(t.password)}`)
    const connectTimer = setTimeout(() => !opened && fail(rconError('Could not connect to the game over RCON.', 'rcon_unreachable')), RCON_LIMITS.connect)
    ws.onopen = () => {
      opened = true
      clearTimeout(connectTimer)
      ws.send(JSON.stringify({ Identifier: id, Message: command, Name: 'Imperium' }))
    }
    ws.onerror = () => fail(opened ? rconError('The RCON connection failed.', 'rcon_closed') : authError())
    ws.onclose = () => fail(opened ? rconError('The game closed the RCON connection.', 'rcon_closed') : authError())
    ws.onmessage = (e) => {
      if (typeof e.data !== 'string') return
      if (e.data.length > TOO_LONG) return fail(rconError('The game sent too much at once.', 'rcon_closed'))
      if (e.data.length > 4 * RCON_LIMITS.output) return
      let m: { Identifier?: unknown; Message?: unknown }
      try {
        m = JSON.parse(e.data)
      } catch {
        return
      }
      if (m.Identifier !== id) return
      out.add(typeof m.Message === 'string' ? m.Message : '')
      done(out.result())
    }
    return () => {
      clearTimeout(connectTimer)
      ws.onclose = null
      ws.onerror = null
      try {
        ws.close()
      } catch {}
    }
  })
}
