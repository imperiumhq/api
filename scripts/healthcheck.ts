export {}

const res = await fetch(`http://127.0.0.1:${process.env.PORT ?? 3080}/api/health`, { signal: AbortSignal.timeout(4000) }).catch(() => null)
process.exit(res?.ok ? 0 : 1)
