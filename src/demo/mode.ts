export const isDemo = () => process.env.DEMO_MODE === '1'

export const DEMO_USERNAME = 'demo'
export const DEMO_PASSWORD = 'imperium-demo'
export const DEMO_EMAIL = 'demo@imperiumpanel.com'
export const RESET_EVERY_MS = 3_600_000

export const nextReset = (now = Date.now()) => new Date(Math.floor(now / RESET_EVERY_MS) * RESET_EVERY_MS + RESET_EVERY_MS)

export const readOnlyMessage = 'This is a read-only demo.'
