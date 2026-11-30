import { ids } from '../lexicon/lexicons'
import type { Record as PostRecord } from '../lexicon/types/app/bsky/feed/post'
import type { Record as RepostRecord } from '../lexicon/types/app/bsky/feed/repost'
import type { Record as LikeRecord } from '../lexicon/types/app/bsky/feed/like'
import type { Record as FollowRecord } from '../lexicon/types/app/bsky/graph/follow'
import { Database } from '../db/database'
import {
  JetstreamSource,
  activeService,
  StreamEvent,
  batchEvents,
  liveEvents,
  medianLagMs,
  source,
} from './jetstream'

const BATCH_SIZE = 10000
const MAX_WAIT_MS = 10000

// How often to check the DB for a switch or restart requested from the admin panel.
const CONTROL_POLL_MS = 10000

// The collections addOpsByType handles. Identity events arrive regardless.
const WANTED_COLLECTIONS = [ids.AppBskyFeedPost, ids.AppBskyFeedRepost, ids.AppBskyFeedLike, ids.AppBskyGraphFollow]

type ActiveSource = { src: JetstreamSource, cursor?: number }

export abstract class FirehoseSubscriptionBase {
  private stopping = false
  private abort?: AbortController
  private stopped?: Promise<void>
  // Set by a restart request: the cursor to reconnect from, read before an
  // in-flight batch could overwrite it.
  private cursorOverride?: number

  constructor(public db: Database) {}

  abstract handleOps(ops: OperationsByType, db: Database): Promise<void>

  async run() {
    this.stopping = false
    let onStopped!: () => void
    this.stopped = new Promise((resolve) => { onStopped = resolve })

    // finally so a pending stop() (and the shutdown drain awaiting it) can't
    // hang if consuming throws.
    try {
      while (!this.stopping) {
        await this.consume(await this.getActiveSource())
      }
    } finally {
      onStopped()
    }
  }

  // Streams from one instance until stopped, or until a switch or restart
  // aborts it so run() can reconnect.
  private async consume({ src, cursor }: ActiveSource) {
    const abort = new AbortController()
    this.abort = abort
    const poll = setInterval(() => this.checkControl(src, abort), CONTROL_POLL_MS)
    console.log(`Connecting to jetstream ${src.label} from cursor ${cursor}`)

    try {
      const events = liveEvents(src, { collections: WANTED_COLLECTIONS, cursor, signal: abort.signal })
      for await (const batch of batchEvents(events, { maxSize: BATCH_SIZE, maxWaitMs: MAX_WAIT_MS })) {
        const t0 = performance.now()
        const ops = opsByTypeClean()
        for (const event of batch) {
          addOpsByType(event, ops)
        }

        // Only rejects on shutdown: errors are retried internally, so a batch is
        // never dropped. The cursor advances only after it commits.
        await this.transactionalHandleOpsWithRetry(ops)

        const lagMs = contentLagMs(ops)
        await this.saveCursor(src, ops.cursor!, lagMs)
        console.log(`Processed batch of ${batch.length} events in ${Math.round(performance.now() - t0)} ms, updated cursor to ${ops.cursor}, content lag ${formatLag(lagMs)}`)
      }
    } catch (err) {
      if (!abort.signal.aborted) throw err
    } finally {
      clearInterval(poll)
      abort.abort()
    }
  }

  private async checkControl(current: JetstreamSource, abort: AbortController) {
    try {
      const active = await this.getActiveSource()
      if (active.src.service !== current.service) {
        console.log(`Switching jetstream from ${current.label} to ${active.src.label}`)
        abort.abort()
        return
      }

      const row = await this.db
        .selectFrom('sub_state')
        .selectAll()
        .where('service', '=', current.service)
        .executeTakeFirst()
      if (row?.restart) {
        await this.db
          .updateTable('sub_state')
          .where('service', '=', current.service)
          .set('restart', undefined)
          .execute()
        console.log(`Restarting jetstream from cursor ${row.cursor}`)
        this.cursorOverride = row.cursor
        abort.abort()
      }
    } catch (err) {
      console.error('Error checking for jetstream switch or restart:', err)
    }
  }

  private async getActiveSource(): Promise<ActiveSource> {
    const rows = await this.db.selectFrom('sub_state').selectAll().execute()
    const service = activeService(rows)
    const cursor = this.cursorOverride ?? rows.find((row) => row.service === service)?.cursor
    this.cursorOverride = undefined
    return { src: source(service), cursor }
  }

  private async saveCursor(src: JetstreamSource, cursor: number, lagMs: number | undefined) {
    const contentTimeUs = lagMs === undefined ? undefined : (Date.now() - lagMs) * 1000
    await this.db
      .insertInto('sub_state')
      .values({ service: src.service, cursor, content_time_us: contentTimeUs })
      .onDuplicateKeyUpdate({
        cursor,
        ...(contentTimeUs === undefined ? {} : { content_time_us: contentTimeUs }),
      })
      .execute()
  }

  private async transactionalHandleOpsWithRetry(ops: OperationsByType): Promise<void> {
    const BASE_DELAY_MS = 250
    const MAX_DELAY_MS = 30000
    let attempt = 0
    while (true) {
      try {
        await this.db.transaction().execute((trx) => this.handleOps(ops, trx))
        if (attempt > 0) {
          console.log(`Batch succeeded after ${attempt} ${attempt === 1 ? 'retry' : 'retries'}`)
        }
        return
      } catch (err) {
        // stop() is only called on shutdown: bail so the loop can exit.
        // The batch rolled back and isn't acked, so we resume from the cursor.
        if (this.stopping) throw err
        attempt++
        const delay = Math.min(BASE_DELAY_MS * 2 ** (attempt - 1), MAX_DELAY_MS)
        console.error(`Error handling batch (attempt ${attempt}) — retrying in ${delay}ms:`, err)
        await new Promise((resolve) => setTimeout(resolve, delay))
      }
    }
  }

  // Stop consuming: close the connection and let the loop finish its current
  // batch and exit. Resolves once the loop has stopped (the last cursor it
  // handled is already persisted), or immediately if it was never started.
  stop(): Promise<void> {
    this.stopping = true
    this.abort?.abort()
    return this.stopped ?? Promise.resolve()
  }
}

export function addOpsByType(event: StreamEvent, opsByType: OperationsByType) {
  opsByType.cursor = event.seq
  opsByType.opsProcessed++

  if (event.kind === 'identity') {
    opsByType.identityEvents.push({
      did: event.identity.did,
      handle: event.identity.handle
    })
  } else if (event.kind === 'commit') {
    const commit = event.commit
    const uri = `at://${event.did}/${commit.collection}/${commit.rkey}`
    const collection = commit.collection

    if (commit.operation === 'update') {
      return
    }

    if (commit.operation === 'create') {
      if (!commit.cid) return

      const entry = {
        uri,
        cid: commit.cid,
        author: event.did,
        record: commit.record as any
      }

      if (collection === ids.AppBskyFeedPost) {
        opsByType.posts.creates.push(entry)
      } else if (collection === ids.AppBskyFeedRepost) {
        opsByType.reposts.creates.push(entry)
      } else if (collection === ids.AppBskyFeedLike) {
        opsByType.likes.creates.push(entry)
      } else if (collection === ids.AppBskyGraphFollow) {
        opsByType.follows.creates.push(entry)
      }
    }

    if (commit.operation === 'delete') {
      if (collection === ids.AppBskyFeedPost) {
        opsByType.posts.deletes.push({ uri })
      } else if (collection === ids.AppBskyFeedRepost) {
        opsByType.reposts.deletes.push({ uri })
      } else if (collection === ids.AppBskyFeedLike) {
        opsByType.likes.deletes.push({ uri })
      } else if (collection === ids.AppBskyGraphFollow) {
        opsByType.follows.deletes.push({ uri })
      }
    }
  }
}

// Median age of the batch's new records. The cursor can't show this: Jetstream
// stamps events with when it received them, so it looks current even when its
// upstream is hours behind.
export function contentLagMs(ops: OperationsByType, now: number = Date.now()): number | undefined {
  const createdAts = [ops.posts, ops.reposts, ops.likes, ops.follows]
    .flatMap((operations) => operations.creates.map((create) => create.record.createdAt))
  return medianLagMs(createdAts, now)
}

function formatLag(lagMs: number | undefined): string {
  if (lagMs === undefined) return 'unknown'
  if (lagMs < 120_000) return `${Math.round(lagMs / 1000)}s`
  if (lagMs < 7_200_000) return `${Math.round(lagMs / 60_000)}m`
  return `${(lagMs / 3_600_000).toFixed(1)}h`
}

export function opsByTypeClean(): OperationsByType {
  return {
    posts: { creates: [], deletes: [] },
    reposts: { creates: [], deletes: [] },
    likes: { creates: [], deletes: [] },
    follows: { creates: [], deletes: [] },
    identityEvents: [],
    cursor: undefined,
    opsProcessed: 0
  }
}

export type OperationsByType = {
  posts: Operations<PostRecord>
  reposts: Operations<RepostRecord>
  likes: Operations<LikeRecord>
  follows: Operations<FollowRecord>
  identityEvents: IdentityOp[]
  cursor: number | undefined
  opsProcessed: number
}

type Operations<T = Record<string, unknown>> = {
  creates: CreateOp<T>[]
  deletes: DeleteOp[]
}

type CreateOp<T> = {
  uri: string
  cid: string
  author: string
  record: T
}

type DeleteOp = {
  uri: string
}

type IdentityOp = {
  did: string
  handle: string | undefined
}
