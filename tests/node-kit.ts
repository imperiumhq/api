import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { connect as dial, createServer, type AddressInfo, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHmac, sign } from 'node:crypto'
import { fingerprintOf } from '../src/daemon/place'

export type Pair = { key: string; cert: string }

export function certificate(): Pair {
  const dir = mkdtempSync(join(tmpdir(), 'node-cert-'))
  try {
    const r = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '30', '-subj', '/CN=imperium-node', '-addext', 'subjectAltName=DNS:imperium-node', '-keyout', join(dir, 'k'), '-out', join(dir, 'c')])
    if (r.exitCode !== 0) throw new Error(r.stderr.toString())
    return { key: readFileSync(join(dir, 'k'), 'utf8'), cert: readFileSync(join(dir, 'c'), 'utf8') }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export function vouchFor(old: Pair, next: Pair, signer = old) {
  const was = fingerprintOf(old.cert)
  const text = ['imperium certificate v1', was, fingerprintOf(next.cert)].join('\n')
  return { was, signature: sign('sha256', Buffer.from(text), signer.key).toString('hex') }
}

export type Heard = { tls: boolean; path: string; key: string | null; body: string }

export class FakeNode {
  heard: Heard[] = []
  mode: 'new' | 'old' | 'forged' | 'no_tls' = 'new'
  only = false
  rotates = true
  loseAnswer = false
  keyFrom: 'file' | 'environment' | undefined
  vouch: { was: string; signature: string } | undefined
  private own: Pair
  private servers: Bun.Server<undefined>[] = []
  private door!: Server
  port = 0

  constructor(
    public key: string,
    pair: Pair,
  ) {
    this.own = pair
  }

  private async answer(req: Request, tls: boolean): Promise<Response> {
    const u = new URL(req.url)
    const key = req.headers.get('authorization')?.replace(/^Bearer /, '') ?? null
    this.heard.push({ tls, path: u.pathname, key, body: await req.text() })
    if (u.pathname === '/api/identity') {
      if (this.mode === 'old') return Response.json({ error: 'no' }, { status: 404 })
      const signer = this.mode === 'forged' ? 'someone else' : this.key
      const proof = createHmac('sha256', signer).update(['imperium identity v1', u.searchParams.get('nonce'), fingerprintOf(this.own.cert)].join('\n')).digest('hex')
      return Response.json({ certificate: this.own.cert, proof, vouch: this.vouch })
    }
    if (this.only && !tls) return Response.json({ error: 'encrypted only' }, { status: 403 })
    if (key !== this.key && !u.searchParams.has('token')) return Response.json({ error: 'unauthorised' }, { status: 401 })
    if (u.pathname === '/api/system/secure') {
      const next = (JSON.parse(this.heard.at(-1)!.body) as { key: string }).key
      if (this.rotates) this.key = next
      this.only = true
      return this.loseAnswer ? Response.json({ error: 'cut off' }, { status: 502 }) : Response.json({ rotated: this.rotates })
    }
    if (u.pathname === '/api/servers') return Response.json([])
    if (u.pathname.startsWith('/download/')) return new Response('level data')
    return Response.json({ version: '1.0.0', features: ['tls'], key_from: this.keyFrom })
  }

  private serve(tls: boolean) {
    const node = this
    return Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      ...(tls ? { tls: { key: this.own.key, cert: this.own.cert } } : {}),
      fetch(req: Request, server: Bun.Server<undefined>) {
        if (new URL(req.url).pathname.endsWith('/ws') && server.upgrade(req)) return
        return node.answer(req, tls)
      },
      websocket: {
        open: (ws: Bun.ServerWebSocket) => void ws.send(tls ? 'over tls' : 'in the open'),
        message: (ws: Bun.ServerWebSocket, m: string | Buffer) => void ws.send(`echo ${m}`),
      },
    } as never) as Bun.Server<undefined>
  }

  async start() {
    this.servers = [this.serve(false), this.serve(true)]
    this.door = createServer((from) => {
      from.on('error', () => from.destroy())
      from.once('data', (first) => {
        from.pause()
        const tls = first[0] === 0x16
        if (tls && this.mode === 'no_tls') return void from.destroy()
        const to = dial(this.servers[tls ? 1 : 0]!.port!, '127.0.0.1', () => {
          to.write(first)
          from.pipe(to).pipe(from)
        })
        to.on('error', () => from.destroy())
        from.on('close', () => to.destroy())
      })
    })
    await new Promise<void>((done) => this.door.listen(this.port, '127.0.0.1', done))
    this.port = (this.door.address() as AddressInfo).port
    return this
  }

  async swap(pair: Pair) {
    this.own = pair
    const old = this.servers
    this.servers = [this.serve(false), this.serve(true)]
    for (const s of old) await s.stop(true)
  }

  get url() {
    return `http://0.0.0.0:${this.port}`
  }

  openKeys() {
    return this.heard.filter((h) => !h.tls && h.key !== null)
  }

  stop() {
    this.door.close()
    for (const s of this.servers) s.stop(true)
  }
}
