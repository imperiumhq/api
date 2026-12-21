import { createHash, createHmac } from 'node:crypto'
import { addressesOf, fetchAt, PrivateAddress, privateAllowed } from './net'

export type Bucket = { endpoint: string; region: string; bucket: string; prefix: string; pathStyle: boolean; keyId: string; secret: string; allowPrivate?: boolean }
export type Part = { number: number; etag: string; bytes: number }
export type Fault = { kind: string; status?: number | null; code?: string; message?: string; region?: string }

export class StorageError extends Error {
  constructor(public fault: Fault, public who = 'The panel') {
    super(`storage: ${[fault.status, fault.code || fault.kind].filter(Boolean).join(' ')}`)
  }
}

const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
const hmac = (key: string | Buffer, data: string) => createHmac('sha256', key).update(data).digest()
const sha = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')

function place(b: Bucket, key: string) {
  const base = new URL(b.endpoint)
  return { protocol: base.protocol, host: b.pathStyle ? base.host : `${b.bucket}.${base.host}`, path: `/${[...(b.pathStyle ? [b.bucket] : []), ...key.split('/')].map(enc).join('/')}` }
}

const stampOf = (now: Date) => now.toISOString().replace(/[-:]|\.\d{3}/g, '')

const searchOf = (params: Record<string, string>) =>
  Object.entries(params)
    .map(([k, v]) => [enc(k), enc(v)] as const)
    .sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&')

function signature(b: Bucket, stamp: string, scope: string, request: string) {
  const signing = [stamp.slice(0, 8), b.region, 's3', 'aws4_request'].reduce<string | Buffer>((k, part) => hmac(k, part), `AWS4${b.secret}`)
  return createHmac('sha256', signing).update(`AWS4-HMAC-SHA256\n${stamp}\n${scope}\n${sha(request)}`).digest('hex')
}

export function signed(b: Bucket, method: string, key: string, query: Record<string, string> = {}, body: string | Uint8Array = '', now = new Date()) {
  const { protocol, host, path } = place(b, key)
  const stamp = stampOf(now)
  const scope = `${stamp.slice(0, 8)}/${b.region}/s3/aws4_request`
  const search = searchOf(query)
  const names = 'host;x-amz-content-sha256;x-amz-date'
  const content = sha(body)
  const request = `${method}\n${path}\n${search}\nhost:${host}\nx-amz-content-sha256:${content}\nx-amz-date:${stamp}\n\n${names}\n${content}`
  return {
    url: `${protocol}//${host}${path}${search ? `?${search}` : ''}`,
    headers: { 'x-amz-content-sha256': content, 'x-amz-date': stamp, authorization: `AWS4-HMAC-SHA256 Credential=${b.keyId}/${scope}, SignedHeaders=${names}, Signature=${signature(b, stamp, scope, request)}` },
  }
}

export function presign(b: Bucket, method: string, key: string, query: Record<string, string> = {}, seconds = 900, now = new Date()) {
  const { protocol, host, path } = place(b, key)
  const stamp = stampOf(now)
  const scope = `${stamp.slice(0, 8)}/${b.region}/s3/aws4_request`
  const params = {
    ...query,
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${b.keyId}/${scope}`,
    'X-Amz-Date': stamp,
    'X-Amz-Expires': String(seconds),
    'X-Amz-SignedHeaders': 'host',
  }
  const search = searchOf(params)
  const request = `${method}\n${path}\n${search}\nhost:${host}\n\nhost\nUNSIGNED-PAYLOAD`
  return `${protocol}//${host}${path}?${search}&X-Amz-Signature=${signature(b, stamp, scope, request)}`
}

const plain = (s: string) => s.replace(/&quot;/g, '"').replace(/&#34;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
const tag = (xml: string, name: string) => plain(new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1] ?? '')
export const bare = (etag: string) => etag.replace(/^W\//, '').replace(/"/g, '').toLowerCase()

function network(e: unknown): Fault {
  if (e instanceof PrivateAddress) return { kind: 'private' }
  const x = e as { name?: string; code?: string; message?: string }
  const text = `${x.name ?? ''} ${x.code ?? ''} ${x.message ?? ''}`
  if (/timeout|timedout|abort/i.test(text)) return { kind: 'timeout' }
  if (/cert|tls|ssl|self.signed|unable_to/i.test(text)) return { kind: 'tls' }
  if (/dns|notfound|getaddrinfo/i.test(text)) return { kind: 'dns' }
  if (/refused/i.test(text)) return { kind: 'refused' }
  return { kind: 'network' }
}

async function send(b: Bucket, method: string, key: string, query: Record<string, string> = {}, body?: string | Uint8Array<ArrayBuffer>, timeout = 30_000) {
  let res: Response
  let text = ''
  try {
    const { url, headers } = signed(b, method, key, query, body)
    const ips = await addressesOf(new URL(url).hostname, b.allowPrivate === true)
    res = await fetchAt(url, { method, body, headers: body === undefined ? headers : { ...headers, 'content-type': typeof body === 'string' ? 'application/xml' : 'application/octet-stream' }, redirect: 'manual', signal: AbortSignal.timeout(timeout) }, ips)
    if (method !== 'HEAD') text = await res.text()
  } catch (e) {
    throw new StorageError(network(e))
  }
  const code = tag(text, 'Code')
  if (!res.ok || (code && /<Error[\s>]/.test(text))) {
    throw new StorageError({ kind: 'http', status: res.ok ? 500 : res.status, code, message: tag(text, 'Message').slice(0, 300), region: tag(text, 'Region') || res.headers.get('x-amz-bucket-region') || '' })
  }
  return { res, text }
}

export async function begin(b: Bucket, key: string) {
  const { text } = await send(b, 'POST', key, { uploads: '' })
  const id = tag(text, 'UploadId')
  if (!id) throw new StorageError({ kind: 'http', status: 502, code: 'NoUploadId' })
  return id
}

export async function sentParts(b: Bucket, key: string, uploadId: string) {
  const out: Part[] = []
  let marker = ''
  for (;;) {
    const { text } = await send(b, 'GET', key, { uploadId, 'max-parts': '1000', ...(marker ? { 'part-number-marker': marker } : {}) })
    for (const m of text.matchAll(/<Part>([\s\S]*?)<\/Part>/g)) out.push({ number: Number(tag(m[1]!, 'PartNumber')), etag: bare(tag(m[1]!, 'ETag')), bytes: Number(tag(m[1]!, 'Size')) })
    const next = tag(text, 'NextPartNumberMarker')
    if (tag(text, 'IsTruncated') !== 'true' || !next || next === marker) return out
    marker = next
  }
}

export async function complete(b: Bucket, key: string, uploadId: string, parts: Pick<Part, 'number' | 'etag'>[]) {
  const list = [...parts].sort((x, y) => x.number - y.number).map((p) => `<Part><PartNumber>${p.number}</PartNumber><ETag>"${p.etag}"</ETag></Part>`)
  await send(b, 'POST', key, { uploadId }, `<CompleteMultipartUpload xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${list.join('')}</CompleteMultipartUpload>`, 280_000)
}

export async function abandon(b: Bucket, key: string, uploadId: string) {
  await send(b, 'DELETE', key, { uploadId }).catch((e) => {
    if (!missing(e)) throw e
  })
}

const versioned = (b: Bucket) => !/\.r2\.cloudflarestorage\.com$/i.test(new URL(b.endpoint).hostname)

export const versionOf = (b: Bucket, version: string | null | undefined): Record<string, string> => (version && versioned(b) ? { versionId: version } : {})

const noVersions = (e: unknown) => e instanceof StorageError && (e.fault.status === 501 || e.fault.code === 'NotImplemented' || (e.fault.status === 400 && !e.fault.code))

export async function putPart(b: Bucket, key: string, uploadId: string, number: number, body: Uint8Array<ArrayBuffer>) {
  await send(b, 'PUT', key, { partNumber: String(number), uploadId }, body)
}

export async function read(b: Bucket, key: string, version: string | null = null) {
  return (await send(b, 'GET', key, versionOf(b, version))).text
}

export type Seen = { bytes: number; etag: string; version: string | null }

export async function look(b: Bucket, key: string, version: string | null = null): Promise<Seen | null> {
  const query = versionOf(b, version)
  try {
    const { res } = await send(b, 'HEAD', key, query)
    const said = res.headers.get('x-amz-version-id')
    return { bytes: Number(res.headers.get('content-length') ?? -1), etag: bare(res.headers.get('etag') ?? ''), version: said && said !== 'null' && versioned(b) ? said : null }
  } catch (e) {
    if (query.versionId && noVersions(e)) {
      const there = await look(b, key)
      return there && { ...there, version: null }
    }
    if (e instanceof StorageError && e.fault.status === 404) return null
    throw e
  }
}

export function whole(there: Pick<Seen, 'bytes' | 'etag'>, bytes: number, parts: number) {
  const count = /-(\d+)$/.exec(there.etag)?.[1]
  return there.bytes === bytes && (count === undefined || Number(count) === parts)
}

export async function remove(b: Bucket, key: string, version: string | null = null) {
  const query = versionOf(b, version)
  try {
    await send(b, 'DELETE', key, query)
  } catch (e) {
    if (e instanceof StorageError && e.fault.status === 404 && e.fault.code !== 'NoSuchBucket') return
    if (query.versionId && (noVersions(e) || (e instanceof StorageError && e.fault.status === 403))) return remove(b, key)
    throw e
  }
}

export const missing = (e: unknown) => e instanceof StorageError && (e.fault.code === 'NoSuchUpload' || (e.fault.status === 404 && e.fault.code !== 'NoSuchBucket'))

const MIB = 1024 * 1024
export const partSize = (bytes: number) => Math.max(16 * MIB, Math.ceil(bytes / 1000 / MIB) * MIB)

export const passing = (f: Fault) => (f.status ? f.status >= 500 || f.status === 408 || f.status === 429 || f.code === 'RequestTimeout' : ['timeout', 'dns', 'refused', 'network'].includes(f.kind))

const host = (b: Bucket) => new URL(b.endpoint).host

export function explain(f: Fault, b: Bucket, who = 'The panel') {
  const code = f.code ?? ''
  const said = f.message ?? ''
  if (f.kind === 'dns') return `${who} could not find ${host(b)}. Check the endpoint.`
  if (f.kind === 'refused') return `${who} reached the machine at ${host(b)}, but nothing answers there. Check the endpoint and its port.`
  if (f.kind === 'timeout') return `${who} got no answer from ${host(b)}. A firewall may be blocking it.`
  if (f.kind === 'tls') return `${who} could not make a secure connection to ${host(b)}. Its certificate is not trusted.`
  if (f.kind === 'private') return privateAllowed() ? `${host(b)} is on a private network. If this is your own storage, turn on "On a private network" for it.` : `${host(b)} is on a private network, which this panel does not connect to.`
  if (f.kind === 'network') return `${who} lost the connection to ${host(b)}.`
  if (code === 'Damaged') return 'The copy on the node no longer matches its checksum, so it was not sent. Make a new backup.'
  if (f.kind === 'file') return `The node could not read the backup${said ? `: ${said}` : '.'}`
  if (code === 'WrongContent') return 'The storage gave back something other than what was written. Check the endpoint.'
  if (code === 'InvalidAccessKeyId' || /access key.*(length|malformed|not valid)|malformed access key/i.test(said)) return 'The storage does not know this key ID. Check it for typos, or make a new key.'
  if (code === 'RequestTimeTooSkewed' || code === 'RequestExpired' || /not yet valid|has expired|request.*expired/i.test(said)) return "The panel's clock is wrong, so the storage refused the request. Turn on time sync on the panel's machine."
  if (code === 'AuthorizationHeaderMalformed' || code === 'InvalidRegionName' || code === 'PermanentRedirect' || code === 'TemporaryRedirect' || code === 'IllegalLocationConstraintException' || f.status === 301 || f.status === 307 || (code === 'AuthorizationQueryParametersError' && /region/i.test(said)))
    return f.region && f.region !== b.region ? `The region is wrong. This bucket is in ${f.region}.` : 'The region or endpoint does not match the bucket. Check both on the bucket page.'
  if (code === 'SignatureDoesNotMatch') return 'The secret key is wrong, or it belongs to another key ID. If both are right, check the region.'
  if (code === 'NoSuchBucket') return `There is no bucket called ${b.bucket} at ${host(b)}. Check the name and the endpoint.`
  if (code === 'NoSuchKey') return 'The backup is no longer in the storage. Someone may have deleted it there.'
  if (f.status === 401 || f.status === 403) return `The key is not allowed to do this in ${b.bucket}. It has to read, write, list and delete files.`
  if (f.status === 404) return `${host(b)} does not have the bucket ${b.bucket}, or it is not an S3 address. Check both.`
  if (f.status === 507 || /quota|storage.?full|insufficient/i.test(`${code} ${said}`)) return 'The storage is full or over its limit.'
  if (f.status && f.status >= 500) return `The storage is having trouble right now (it answered ${f.status}). Try again later.`
  return `The storage refused the request${code ? ` (${code})` : f.status ? ` (${f.status})` : ''}.${said ? ` It said: ${said}` : ''}`
}
