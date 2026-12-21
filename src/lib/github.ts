import { ApiError } from './http'
import { createHmac, timingSafeEqual } from 'node:crypto'

export function verifySignature(secret: string, payload: string | Uint8Array, header: string | undefined | null): boolean {
  if (!header || !header.startsWith('sha256=')) return false
  const given = header.slice(7)
  if (!/^[0-9a-f]{64}$/i.test(given)) return false
  const want = createHmac('sha256', secret).update(payload).digest()
  const got = Buffer.from(given, 'hex')
  return got.length === want.length && timingSafeEqual(got, want)
}

export const sign = (secret: string, payload: string) => `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`

const alphabet = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'

export function newSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  let out = ''
  for (const b of bytes) {
    if (b >= 224) continue
    out += alphabet[b % alphabet.length]
    if (out.length === 24) break
  }
  while (out.length < 24) out += alphabet[crypto.getRandomValues(new Uint8Array(1))[0]! % alphabet.length]
  return `whsec_${out}`
}

export function parseRepo(input: string): string | null {
  const s = input.trim().replace(/^https?:\/\//i, '').replace(/^www\./i, '')
  const m = s.match(/^(?:github\.com[/:])?([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/)
  if (!m) return null
  if (m[2] === '.' || m[2] === '..') return null
  return `${m[1]}/${m[2]}`
}

export const branchOk = (b: string) => b.length > 0 && b.length <= 200 && /^[A-Za-z0-9._\/-]+$/.test(b) && !b.includes('..') && !b.startsWith('/') && !b.endsWith('/') && !b.endsWith('.lock')

export const tarballUrl = (repo: string, branch: string) => `https://codeload.github.com/${repo}/tar.gz/${branch.split('/').map(encodeURIComponent).join('/')}`

export async function privateArchive(repo: string, branch: string, token: string): Promise<string> {
  let res: Response
  try {
    res = await fetcher(`https://api.github.com/repos/${repo}/tarball/${branch.split('/').map(encodeURIComponent).join('/')}`, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'imperium-panel', authorization: `Bearer ${token}` },
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    })
  } catch {
    throw new ApiError(502, 'github', 'GitHub could not be reached. Try again in a minute.')
  }
  const to = res.headers.get('location')
  if (res.status >= 300 && res.status < 400 && to) {
    const u = new URL(to, 'https://api.github.com')
    if (u.protocol === 'https:' && u.hostname === 'codeload.github.com') return u.toString()
  }
  if (res.status === 401) throw new ApiError(502, 'github', 'GitHub refused the token. It may have run out, so add a new one.')
  if (res.status === 403 || res.status === 429) throw new ApiError(502, 'github', 'GitHub does not let this token read the repository right now. It needs read access to its contents.')
  if (res.status === 404) throw new ApiError(502, 'github', `GitHub does not show ${repo}@${branch} to this token. Check the branch and give the token read access to the contents.`)
  throw new ApiError(502, 'github', `GitHub answered ${res.status} instead of the files.`)
}

export type Commit = { sha: string; message: string; author: string }

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>
let fetcher: Fetcher = (u, i) => fetch(u, i)
export const useGithubFetch = (f?: Fetcher) => (fetcher = f ?? ((u, i) => fetch(u, i)))

export async function latestCommit(repo: string, branch: string, token?: string | null): Promise<Commit | null> {
  try {
    const res = await fetcher(`https://api.github.com/repos/${repo}/commits/${encodeURIComponent(branch)}`, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'imperium-panel', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      signal: AbortSignal.timeout(8000),
    })
    if (!res.ok) return null
    const d = (await res.json()) as { sha?: string; commit?: { message?: string; author?: { name?: string } }; author?: { login?: string } | null }
    if (!d.sha) return null
    return { sha: d.sha, message: (d.commit?.message ?? '').split('\n')[0]!.slice(0, 200), author: d.author?.login ?? d.commit?.author?.name ?? '' }
  } catch {
    return null
  }
}
