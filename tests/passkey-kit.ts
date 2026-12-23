function cbor(v: unknown): Uint8Array {
  const head = (major: number, n: number) => {
    if (n < 24) return [(major << 5) | n]
    if (n < 256) return [(major << 5) | 24, n]
    if (n < 65536) return [(major << 5) | 25, n >> 8, n & 255]
    return [(major << 5) | 26, (n >>> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255]
  }
  const parts: number[] = []
  const walk = (x: unknown) => {
    if (typeof x === 'number') parts.push(...(x >= 0 ? head(0, x) : head(1, -1 - x)))
    else if (typeof x === 'string') {
      const b = new TextEncoder().encode(x)
      parts.push(...head(3, b.length), ...b)
    } else if (x instanceof Uint8Array) parts.push(...head(2, x.length), ...x)
    else if (x instanceof Map) {
      parts.push(...head(5, x.size))
      for (const [k, val] of x) {
        walk(k)
        walk(val)
      }
    } else if (x && typeof x === 'object') walk(new Map(Object.entries(x)))
  }
  walk(v)
  return new Uint8Array(parts)
}

const b64u = (b: Uint8Array) => Buffer.from(b).toString('base64url')
const sha256 = async (b: Uint8Array) => new Uint8Array(await crypto.subtle.digest('SHA-256', b as Uint8Array<ArrayBuffer>))
const concat = (...xs: Uint8Array[]) => {
  const out = new Uint8Array(xs.reduce((n, x) => n + x.length, 0))
  let at = 0
  for (const x of xs) {
    out.set(x, at)
    at += x.length
  }
  return out
}

function der(raw: Uint8Array) {
  const int = (b: Uint8Array) => {
    let i = 0
    while (i < b.length - 1 && b[i] === 0) i++
    let v = b.slice(i)
    if (v[0]! & 0x80) v = concat(new Uint8Array([0]), v)
    return concat(new Uint8Array([2, v.length]), v)
  }
  const body = concat(int(raw.slice(0, 32)), int(raw.slice(32)))
  return concat(new Uint8Array([0x30, body.length]), body)
}

export async function authenticator() {
  const keys = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair
  const jwk = await crypto.subtle.exportKey('jwk', keys.publicKey)
  const credId = crypto.getRandomValues(new Uint8Array(16))
  const rpIdHash = await sha256(new TextEncoder().encode('localhost'))
  let counter = 0
  const counterBytes = () => new Uint8Array([(counter >>> 24) & 255, (counter >> 16) & 255, (counter >> 8) & 255, counter & 255])
  const clientData = (type: string, challenge: string, origin = 'http://localhost:5191') => new TextEncoder().encode(JSON.stringify({ type, challenge, origin, crossOrigin: false }))
  return {
    id: b64u(credId),
    register(options: { challenge: string }, origin?: string) {
      const cose = cbor(new Map<number, unknown>([[1, 2], [3, -7], [-1, 1], [-2, new Uint8Array(Buffer.from(jwk.x!, 'base64url'))], [-3, new Uint8Array(Buffer.from(jwk.y!, 'base64url'))]]))
      const authData = concat(rpIdHash, new Uint8Array([0x45]), counterBytes(), new Uint8Array(16), new Uint8Array([0, credId.length]), credId, cose)
      const attestationObject = cbor({ fmt: 'none', attStmt: new Map(), authData })
      return { id: b64u(credId), rawId: b64u(credId), type: 'public-key', response: { clientDataJSON: b64u(clientData('webauthn.create', options.challenge, origin)), attestationObject: b64u(attestationObject), transports: ['internal'] }, clientExtensionResults: {} }
    },
    async login(options: { challenge: string }) {
      counter++
      const authData = concat(rpIdHash, new Uint8Array([0x05]), counterBytes())
      const cd = clientData('webauthn.get', options.challenge)
      const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, concat(authData, await sha256(cd)) as Uint8Array<ArrayBuffer>))
      return { id: b64u(credId), rawId: b64u(credId), type: 'public-key', response: { clientDataJSON: b64u(cd), authenticatorData: b64u(authData), signature: b64u(der(sig)) }, clientExtensionResults: {} }
    },
  }
}
