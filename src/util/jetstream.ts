import type { NsidString } from '@atproto/lex'
import { Jetstream, JetstreamV1, RawEvent, RawEventV1, RawRecordJson, websocketTransport } from '@bsky/jetstream'

export type JetstreamSource = {
  // The subscribe URL. Also the sub_state key, so each instance keeps its own cursor.
  service: string
  version: 1 | 2
  label: string
}

const V1_PATH = '/subscribe'
const V2_PATH = '/xrpc/network.bsky.jetstream.subscribeEvents'

export const PUBLIC_SOURCES: JetstreamSource[] = [
  source('wss://jetstream.us-east.bsky.network' + V2_PATH, 'US East (v2)'),
  source('wss://jetstream.us-west.bsky.network' + V2_PATH, 'US West (v2)'),
  source('wss://jetstream1.us-east.bsky.network' + V1_PATH, 'US East 1 (v1)'),
  source('wss://jetstream2.us-east.bsky.network' + V1_PATH, 'US East 2 (v1)'),
  source('wss://jetstream1.us-west.bsky.network' + V1_PATH, 'US West 1 (v1)'),
  source('wss://jetstream2.us-west.bsky.network' + V1_PATH, 'US West 2 (v1)'),
]

// Used until a source is picked in the admin panel.
export const DEFAULT_SERVICE = 'wss://jetstream2.us-east.bsky.network' + V1_PATH

export function activeService(rows: { service: string, active: boolean | null }[]): string {
  return rows.find((row) => row.active)?.service ?? DEFAULT_SERVICE
}

// How far behind real time the worker is, or undefined before its first batch.
// Keeps growing while the worker is stuck, since only a commit moves it.
export function workerLagMs(
  rows: { service: string, active: boolean | null, content_time_us: number | null }[],
  now: number = Date.now(),
): number | undefined {
  const contentTimeUs = rows.find((row) => row.service === activeService(rows))?.content_time_us
  return contentTimeUs ? now - contentTimeUs / 1000 : undefined
}

// Extra history to replay when switching, to cover error in the lag estimates.
// Re-delivered records are idempotent.
const SWITCH_MARGIN_MS = 10 * 60_000

export function source(service: string, label?: string): JetstreamSource {
  const url = new URL(service)
  const version = url.pathname === V2_PATH ? 2 : 1
  return { service, version, label: label ?? url.host }
}

export type StreamEvent = RawEvent<RawRecordJson> | RawEventV1

export type LiveOptions = {
  collections: NsidString[]
  cursor?: number
  signal: AbortSignal
}

// Live events from either version. Reconnects, heartbeats, and backpressure are
// the client's: it pauses the socket while we're busy handling a batch.
export function liveEvents(src: JetstreamSource, { collections, cursor, signal }: LiveOptions): AsyncIterable<StreamEvent> {
  const host = new URL(src.service)
  host.protocol = 'https:'
  const origin = host.origin

  const opts = {
    collections,
    cursor: { load: async () => cursor, save: async () => {} },
    signal,
    raw: true as const,
    onError: (err: Error) => console.error(`Jetstream ${src.label} skipped a frame:`, err),
    liveTransport: websocketTransport({
      // Room to keep reading while a batch is being handled: v2 drops a
      // connection that stops reading. Counted at about twice the wire size.
      highWaterMark: 64 * 1024 * 1024,
      // Filtering is server-side, so the stream goes quiet while the server
      // scans a burst of other collections (once ~4M records, ~3 min).
      // Pings still detect a dead connection.
      idleTimeoutMs: 10 * 60_000,
      onReconnect: (err, { attempt }) => console.warn(`Jetstream ${src.label} reconnecting (attempt ${attempt}):`, err),
    }),
  }
  if (src.version === 2) {
    return new Jetstream(origin).live({
      ...opts,
      kinds: ['commit', 'identity'],
      onInfo: (info) => console.warn(`Jetstream ${src.label}: ${info.name} ${info.message ?? ''}`),
    })
  }
  return new JetstreamV1(origin).live(opts)
}

// Groups events into batches of up to maxSize, flushing a partial batch once its
// first event is maxWaitMs old even if the stream has gone quiet.
export async function* batchEvents<E>(
  events: AsyncIterable<E>,
  { maxSize, maxWaitMs }: { maxSize: number, maxWaitMs: number },
): AsyncGenerator<E[]> {
  const iterator = events[Symbol.asyncIterator]()
  let batch: E[] = []
  let deadline = 0
  // Kept across a timeout: the next event is still on its way and must not be dropped.
  let pending: Promise<IteratorResult<E>> | undefined

  while (true) {
    pending ??= iterator.next()
    const result = batch.length === 0
      ? await pending
      : await withTimeout(pending, deadline - performance.now())

    if (result === TIMED_OUT) {
      yield batch
      batch = []
      continue
    }
    pending = undefined
    if (result.done) {
      if (batch.length > 0) yield batch
      return
    }

    if (batch.length === 0) deadline = performance.now() + maxWaitMs
    batch.push(result.value)
    if (batch.length >= maxSize) {
      yield batch
      batch = []
    }
  }
}

const TIMED_OUT = Symbol('timed out')

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<typeof TIMED_OUT>((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), Math.max(ms, 0)) }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

// Median age of new records' createdAt. Instances stamp events with when they
// received them, so this is the only way to see an instance running behind.
export function medianLagMs(createdAts: string[], now: number = Date.now()): number | undefined {
  const lags = createdAts
    .map((createdAt) => now - Date.parse(createdAt))
    .filter((lag) => !isNaN(lag))
    .sort((a, b) => a - b)
  return lags.length > 0 ? lags[Math.floor(lags.length / 2)] : undefined
}

export type LagMeasurement = {
  service: string
  lagMs?: number
  events: number
  error?: string
}

// Briefly tails an instance's posts and reports how far behind their content is.
export async function measureLag(src: JetstreamSource, durationMs: number = 5000): Promise<LagMeasurement> {
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), durationMs)
  const createdAts: string[] = []
  let events = 0
  try {
    for await (const event of liveEvents(src, { collections: ['app.bsky.feed.post'], signal: abort.signal })) {
      if (event.kind !== 'commit' || event.commit.operation !== 'create') continue
      events++
      const createdAt = (event.commit.record as { createdAt?: unknown }).createdAt
      if (typeof createdAt === 'string') createdAts.push(createdAt)
      if (events >= 500) break
    }
  } catch (err) {
    if (!abort.signal.aborted) {
      return { service: src.service, events, error: err instanceof Error ? err.message : String(err) }
    }
  } finally {
    clearTimeout(timer)
    abort.abort()
  }
  return { service: src.service, lagMs: medianLagMs(createdAts), events }
}

// The cursor to start a target instance at so it resumes at the content we last
// committed. An instance running `lag` behind received that content `lag` after
// it was created, and cursors (or v2 timestamp cursors) are in received time.
export function switchCursorUs(contentTimeUs: number, targetLagMs: number, marginMs: number = SWITCH_MARGIN_MS): number {
  return Math.floor(contentTimeUs + (targetLagMs - marginMs) * 1000)
}
