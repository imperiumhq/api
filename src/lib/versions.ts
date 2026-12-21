const SHAPE = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?:-([0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*))?$/

export const validVersion = (v: unknown): v is string => typeof v === 'string' && v.length <= 64 && !v.startsWith('v') && SHAPE.test(v)

export function compareVersions(a: string, b: string): number | null {
  const x = SHAPE.exec(a)
  const y = SHAPE.exec(b)
  if (!x || !y) return null
  for (let i = 1; i <= 3; i++) {
    const d = Number(x[i]) - Number(y[i])
    if (d) return Math.sign(d)
  }
  if (!x[4] || !y[4]) return x[4] ? -1 : y[4] ? 1 : 0
  const p = x[4].split('.')
  const q = y[4].split('.')
  for (let i = 0; i < Math.max(p.length, q.length); i++) {
    if (p[i] === undefined) return -1
    if (q[i] === undefined) return 1
    const m = /^\d+$/.test(p[i]!)
    const n = /^\d+$/.test(q[i]!)
    if (m && n) {
      const d = Number(p[i]) - Number(q[i])
      if (d) return Math.sign(d)
    } else if (m !== n) return m ? -1 : 1
    else if (p[i] !== q[i]) return p[i]! < q[i]! ? -1 : 1
  }
  return 0
}

export const newer = (a: string, b: string) => compareVersions(a, b) === 1
export const sameVersion = (a: string, b: string) => compareVersions(a, b) === 0
export const plainVersion = (v: string) => v.replace(/^v/, '')
