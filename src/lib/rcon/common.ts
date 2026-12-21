import { ApiError } from '../http'

export type Target = { host: string; port: number; password: string }

export type Result = { output: string; truncated: boolean }

export const RCON_LIMITS = { connect: 5000, total: 10_000, quiet: 400, output: 64 * 1024, command: 1000 }

export const rconError = (message: string, code = 'rcon_failed') => new ApiError(502, code, message)

export const authError = () => rconError('The game refused the RCON password.', 'rcon_auth')

export function cleanCommand(v: unknown) {
  if (typeof v !== 'string' || !v.trim()) throw new ApiError(422, 'invalid', 'command must be text.', 'command')
  if (v.length > RCON_LIMITS.command) throw new ApiError(422, 'invalid', `command must be at most ${RCON_LIMITS.command} characters.`, 'command')
  if (/[\u0000-\u001f\u007f]/.test(v)) throw new ApiError(422, 'invalid', 'command must be one line without control characters.', 'command')
  return v.trim()
}

export class Output {
  private parts: string[] = []
  private size = 0
  truncated = false

  add(text: string) {
    if (!text) return
    const room = RCON_LIMITS.output - this.size
    if (room <= 0) {
      this.truncated = true
      return
    }
    const piece = text.length > room ? text.slice(0, room) : text
    if (piece.length < text.length) this.truncated = true
    this.parts.push(piece)
    this.size += piece.length
  }

  get full() {
    return this.size >= RCON_LIMITS.output
  }

  result(): Result {
    return { output: this.parts.join(''), truncated: this.truncated }
  }
}

export function deadline<T>(ms: number, run: (done: (v: T) => void, fail: (e: Error) => void) => () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let over = false
    let cleanup: () => void = () => {}
    const finish = (fn: () => void) => {
      if (over) return
      over = true
      clearTimeout(timer)
      try {
        cleanup()
      } catch {}
      fn()
    }
    const timer = setTimeout(() => finish(() => reject(rconError('The game did not answer over RCON in time.', 'rcon_timeout'))), ms)
    cleanup = run(
      (v) => finish(() => resolve(v)),
      (e) => finish(() => reject(e)),
    )
    if (over) cleanup()
  })
}

export const hostFor = (host: string) => (host.includes(':') ? `[${host}]` : host)
