import { battlEyeRcon } from './battleye'
import { cleanCommand, RCON_LIMITS, type Result, type Target } from './common'
import { sourceRcon } from './source'
import { telnetRcon } from './telnet'
import { webRcon } from './webrcon'

export type { Result, Target } from './common'
export { cleanCommand, RCON_LIMITS }

export type RconProtocol = 'source' | 'webrcon' | 'telnet' | 'battleye'

const clients: Record<RconProtocol, (t: Target, command: string) => Promise<Result>> = {
  source: sourceRcon,
  webrcon: webRcon,
  telnet: telnetRcon,
  battleye: battlEyeRcon,
}

export function rcon(protocol: RconProtocol, target: Target, command: string) {
  return clients[protocol](target, cleanCommand(command))
}
