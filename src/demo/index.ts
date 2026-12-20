import type { Hono } from 'hono'
import { useDaemon } from '../daemon/client'
import { sql } from '../lib/db'
import { fakeDaemon, forget, sampleUsage, tick } from './daemon'
import { demoGuard } from './guard'
import { isDemo, RESET_EVERY_MS } from './mode'
import { demoStub } from './routes'
import { resetDemo } from './seed'

export { isDemo } from './mode'

export function useDemo(app: Hono) {
  if (!isDemo()) return
  useDaemon(() => fakeDaemon())
  app.use(demoGuard)
  app.route('/', demoStub)
}

export function blockOutbound() {
  const refuse = (() => Promise.reject(new TypeError('Outbound requests are turned off in the demo.'))) as unknown as typeof fetch
  globalThis.fetch = Object.assign(refuse, { preconnect: () => {} })
}

async function lastReset() {
  const [r] = await sql`select value from panel_settings where key = 'demo.reset_at'`
  const at = (r?.value as { at?: string } | undefined)?.at
  return at ? Date.parse(at) : 0
}

export async function runReset() {
  const out = await resetDemo()
  forget()
  console.log(`demo reset: ${out.servers} servers, kept ${out.sessions} demo sessions`)
  return out
}

export async function startDemo() {
  blockOutbound()
  const slot = () => Math.floor(Date.now() / RESET_EVERY_MS)
  if (Math.floor((await lastReset()) / RESET_EVERY_MS) !== slot()) await runReset()
  let busy = false
  setInterval(async () => {
    if (busy) return
    busy = true
    try {
      if (Math.floor((await lastReset()) / RESET_EVERY_MS) !== slot()) await runReset()
      await sampleUsage()
    } catch (e) {
      console.error(`demo upkeep failed: ${e instanceof Error ? e.message : e}`)
    } finally {
      busy = false
    }
  }, 30_000)
  setInterval(() => tick(), 2000)
  await sampleUsage().catch(() => {})
}
