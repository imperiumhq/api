import type { Context } from 'hono'
import { HTTPException } from 'hono/http-exception'

export class ApiError extends Error {
  constructor(public status: 400 | 401 | 402 | 403 | 404 | 409 | 413 | 422 | 429 | 502 | 503, public code: string, message: string, public field?: string) {
    super(message)
  }
}

export const bad = (message: string, field?: string) => new ApiError(422, 'invalid', message, field)
export const notFound = (what = 'That') => new ApiError(404, 'not_found', `${what} was not found.`)
export const forbidden = (message = 'You do not have permission to do that.') => new ApiError(403, 'forbidden', message)
export const conflict = (message: string, code = 'conflict', field?: string) => new ApiError(409, code, message, field)

export function onError(err: Error, c: Context) {
  if (err instanceof ApiError) return c.json({ error: { code: err.code, message: err.message, ...(err.field ? { field: err.field } : {}) } }, err.status)
  if (err instanceof HTTPException) return c.json({ error: { code: 'http', message: err.message } }, err.status)
  console.error(err)
  return c.json({ error: { code: 'server_error', message: 'Something went wrong on our side.' } }, 500)
}

export async function body<T extends Record<string, unknown>>(c: Context): Promise<Partial<T>> {
  try {
    const v = await c.req.json()
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {}
  } catch {
    return {}
  }
}

export function str(v: unknown, field: string, opts: { min?: number; max?: number; optional?: boolean } = {}): string {
  if (v === undefined || v === null || v === '') {
    if (opts.optional) return ''
    throw bad(`${field} is required.`, field)
  }
  if (typeof v !== 'string') throw bad(`${field} must be text.`, field)
  const s = v.trim()
  if (opts.min !== undefined && s.length < opts.min) throw bad(`${field} must be at least ${opts.min} characters.`, field)
  if (opts.max !== undefined && s.length > opts.max) throw bad(`${field} must be at most ${opts.max} characters.`, field)
  return s
}

export function int(v: unknown, field: string, opts: { min?: number; max?: number } = {}): number {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v
  if (typeof n !== 'number' || !Number.isInteger(n)) throw bad(`${field} must be a whole number.`, field)
  if (opts.min !== undefined && n < opts.min) throw bad(`${field} must be at least ${opts.min}.`, field)
  if (opts.max !== undefined && n > opts.max) throw bad(`${field} must be at most ${opts.max}.`, field)
  return n
}

export const bool = (v: unknown, field: string): boolean => {
  if (typeof v !== 'boolean') throw bad(`${field} must be true or false.`, field)
  return v
}
