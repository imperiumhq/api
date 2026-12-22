import { open } from '../lib/crypto'
import { ApiError } from '../lib/http'
import { newNonce } from '../lib/node-sign'
import { nodeFetch, placeOf } from './place'
import { prove, secureTiming } from './secure'

export type Linked = { tls_cert: string | null; token_enc: Uint8Array; token_next_enc: Uint8Array | null }

const refused = (message: string) => new ApiError(409, 'node_unproven', message, 'apiUrl')

const silent = () => refused('No node answered at that address, so nothing was changed.')
const stranger = () => refused('What answers at that address is not this node, so nothing was changed.')
const unseen = () => refused('This node did not answer with its certificate at that address, so nothing was changed.')
const again = () => refused('This node can not prove itself at a new address. Make a new connect command for it and run that on the machine instead.')

async function shows(url: string, cert: string) {
  const place = placeOf(url, cert)
  try {
    const res = await nodeFetch(place, `${place.url}/api/identity?nonce=${newNonce()}`, { signal: AbortSignal.timeout(secureTiming.answerMs) })
    await res.body?.cancel()
    return place.url
  } catch {
    return null
  }
}

export async function provenAt(n: Linked, url: string): Promise<{ url: string; cert: string }> {
  if (n.tls_cert) {
    const at = await shows(url, n.tls_cert)
    if (!at) throw unseen()
    return { url: at, cert: n.tls_cert }
  }
  let proof = await prove(url, await open(new Uint8Array(n.token_enc)))
  if (proof === 'changed_answer' && n.token_next_enc) proof = await prove(url, await open(new Uint8Array(n.token_next_enc)))
  if (typeof proof === 'string') throw proof === 'no_answer' ? silent() : proof === 'changed_answer' ? stranger() : again()
  const at = await shows(url, proof.cert)
  if (!at) throw again()
  return { url: at, cert: proof.cert }
}
