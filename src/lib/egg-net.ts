import { ApiError, bad } from './http'
import { addressesOf, fetchAt, PrivateAddress } from './net'

export const eggNet = { addresses: (host: string) => addressesOf(host, false), fetch: fetchAt }

const TIMEOUT = 20_000
const HOPS = 4

type Opts = { max: number; hosts?: readonly string[]; headers?: Record<string, string>; field?: string }
export type Download = { status: number; headers: Headers; bytes: Uint8Array; url: string }

export function rawLink(link: string): string {
  const m = link.trim().match(/^https?:\/\/(?:www\.)?github\.com\/([^/?#]+\/[^/?#]+)\/(?:blob|raw)\/([^?#]+)/i)
  return m ? `https://raw.githubusercontent.com/${m[1]}/${m[2]}` : link.trim()
}

async function readAll(res: Response, max: number, field?: string): Promise<Uint8Array> {
  const tooBig = () => bad(`That is over the ${Math.round(max / 1024 / 1024)} MB limit.`, field)
  if (Number(res.headers.get('content-length') ?? 0) > max) {
    void res.body?.cancel().catch(() => {})
    throw tooBig()
  }
  const reader = res.body?.getReader()
  if (!reader) return new Uint8Array()
  const parts: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > max) {
      void reader.cancel().catch(() => {})
      throw tooBig()
    }
    parts.push(value)
  }
  return new Uint8Array(Buffer.concat(parts))
}

export async function download(link: string, opts: Opts): Promise<Download> {
  const signal = AbortSignal.timeout(TIMEOUT)
  let url: URL
  try {
    url = new URL(link)
  } catch {
    throw bad('That is not a web address.', opts.field)
  }
  for (let hop = 0; hop < HOPS; hop++) {
    if (url.protocol !== 'https:') throw bad('Only https links can be read.', opts.field)
    if (url.username || url.password) throw bad('Leave the username and password out of the link.', opts.field)
    if (opts.hosts && !opts.hosts.includes(url.hostname)) throw new ApiError(502, 'source_unavailable', `${url.hostname} was not expected here, so nothing was read from it.`)
    let res: Response
    try {
      res = await eggNet.fetch(url, { headers: { 'user-agent': 'imperium-panel', accept: '*/*', ...opts.headers }, redirect: 'manual', signal }, await eggNet.addresses(url.hostname))
    } catch (e) {
      if (e instanceof PrivateAddress) throw bad('That address is on a private network. Download the file yourself and choose it here.', opts.field)
      throw new ApiError(502, 'source_unavailable', `${url.hostname} did not answer. Try again in a minute.`)
    }
    const to = res.headers.get('location')
    if (res.status >= 300 && res.status < 400 && res.status !== 304 && to) {
      void res.body?.cancel().catch(() => {})
      try {
        url = new URL(to, url)
      } catch {
        throw new ApiError(502, 'source_unavailable', `${url.hostname} sent an address that can not be read.`)
      }
      continue
    }
    try {
      return { status: res.status, headers: res.headers, bytes: await readAll(res, opts.max, opts.field), url: url.toString() }
    } catch (e) {
      if (e instanceof ApiError) throw e
      throw new ApiError(502, 'source_unavailable', `${url.hostname} stopped answering halfway. Try again in a minute.`)
    }
  }
  throw bad('That link keeps pointing somewhere else.', opts.field)
}

export async function eggFrom(link: string, max: number, field = 'url'): Promise<string> {
  const r = await download(rawLink(link), { max, field })
  if (r.status === 404) throw bad('There is no file at that link.', field)
  if (r.status !== 200) throw bad(`${new URL(r.url).hostname} answered with ${r.status} instead of the file.`, field)
  return new TextDecoder().decode(r.bytes)
}
