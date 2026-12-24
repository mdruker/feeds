import { DidResolver, getPds } from '@atproto/identity'
import { AtUri } from '@atproto/syntax'

const TIMEOUT_MS = 10_000
const MAX_BYTES = 2 * 1024 * 1024

export type FetchedRecord = { cid: string, value: unknown }

// A record as its author's server has it now, or undefined if it's gone.
// Rejects if we couldn't find out.
export async function fetchRecord(didResolver: DidResolver, uri: string): Promise<FetchedRecord | undefined> {
  const { host: did, collection, rkey } = new AtUri(uri)
  const doc = await didResolver.resolve(did, true)
  const pds = doc && getPds(doc)
  if (!pds) return undefined

  // The author picks this address, so don't let it reach anything internal.
  const url = new URL('/xrpc/com.atproto.repo.getRecord', pds)
  if (url.protocol !== 'https:') throw new Error('Not an https server')
  url.search = new URLSearchParams({ repo: did, collection, rkey }).toString()

  const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) })
  if (res.status === 400 || res.status === 404) return undefined // no such record or account
  if (!res.ok || !res.body) throw new Error(`The author's server answered ${res.status}`)

  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of res.body) {
    size += chunk.byteLength
    if (size > MAX_BYTES) throw new Error('The record is too large')
    chunks.push(chunk)
  }
  const { cid, value } = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  return { cid, value }
}
