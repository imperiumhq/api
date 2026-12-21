import { createHash } from 'node:crypto'

type Bytes = Uint8Array<ArrayBuffer>
type Upload = { key: string; parts: Map<number, Bytes> }

const md5 = (b: Uint8Array | string) => createHash('md5').update(b).digest('hex')
const xml = (code: string, status: number, extra = '') => new Response(`<?xml version="1.0"?><Error><Code>${code}</Code><Message>no</Message>${extra}</Error>`, { status })

export function s3Server() {
  const objects = new Map<string, { body: Bytes; etag: string }>()
  const uploads = new Map<string, Upload>()
  const seen: string[] = []
  const state: { refuse: ((method: string, q: URLSearchParams) => Response | null) | null; versions: boolean; etag: ((real: string) => string) | null } = { refuse: null, versions: false, etag: null }
  let next = 0
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const u = new URL(req.url)
      const q = u.searchParams
      seen.push(`${req.method} ${[...q.keys()].filter((k) => !k.startsWith('X-Amz')).join(',')}`)
      const signed = /^AWS4-HMAC-SHA256 Credential=.+, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/.test(req.headers.get('authorization') ?? '')
      if (!signed && !q.get('X-Amz-Signature')) return xml('AccessDenied', 403)
      if (req.method === 'POST' && !signed) return xml('NotImplemented', 501)
      if (q.has('versionId') && !state.versions) return xml('NotImplemented', 501)
      const no = state.refuse?.(req.method, q)
      if (no) return no
      const [, bucket, ...rest] = decodeURIComponent(u.pathname).split('/')
      const key = rest.join('/')
      if (bucket !== 'backups') return xml('NoSuchBucket', 404)
      const id = q.get('uploadId')
      if (req.method === 'POST' && q.has('uploads')) {
        uploads.set(`up${++next}`, { key, parts: new Map() })
        return new Response(`<InitiateMultipartUploadResult><UploadId>up${next}</UploadId></InitiateMultipartUploadResult>`)
      }
      if (id) {
        const up = uploads.get(id)
        if (!up) return xml('NoSuchUpload', 404)
        if (req.method === 'PUT') {
          const body = new Uint8Array(await req.arrayBuffer())
          up.parts.set(Number(q.get('partNumber')), body)
          return new Response(null, { headers: { etag: `"${md5(body)}"` } })
        }
        if (req.method === 'GET') return new Response(`<ListPartsResult>${[...up.parts].map(([n, b]) => `<Part><PartNumber>${n}</PartNumber><ETag>&quot;${md5(b)}&quot;</ETag><Size>${b.length}</Size></Part>`).join('')}<IsTruncated>false</IsTruncated></ListPartsResult>`)
        if (req.method === 'DELETE') {
          uploads.delete(id)
          return new Response(null, { status: 204 })
        }
        const parts = [...up.parts].sort(([a], [b]) => a - b).map(([, b]) => b)
        objects.set(up.key, { body: new Uint8Array(Buffer.concat(parts)), etag: (state.etag ?? String)(`${md5(Buffer.from(parts.map((p) => md5(p)).join(''), 'hex'))}-${parts.length}`) })
        uploads.delete(id)
        return new Response('<CompleteMultipartUploadResult></CompleteMultipartUploadResult>')
      }
      if (req.method === 'PUT') {
        const body = new Uint8Array(await req.arrayBuffer())
        objects.set(key, { body, etag: md5(body) })
        return new Response(null, { headers: { etag: `"${md5(body)}"` } })
      }
      const o = objects.get(key)
      if (req.method === 'DELETE') {
        objects.delete(key)
        return new Response(null, { status: 204 })
      }
      if (!o) return xml('NoSuchKey', 404)
      return new Response(o.body, { headers: { etag: `"${o.etag}"`, ...(state.versions ? { 'x-amz-version-id': 'v1' } : {}) } })
    },
  })
  return { objects, uploads, seen, state, endpoint: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true), xml }
}

export { md5 }
