import { ids } from '../lexicon/lexicons'
import type { Record as PostRecord } from '../lexicon/types/app/bsky/feed/post'
import type { Record as RepostRecord } from '../lexicon/types/app/bsky/feed/repost'
import type { Record as LikeRecord } from '../lexicon/types/app/bsky/feed/like'
import type { Record as FollowRecord } from '../lexicon/types/app/bsky/graph/follow'
import { Database } from '../db/database'
import { Jetstream, CommitType, CommitEvent, IdentityEvent } from '@skyware/jetstream'
import WebSocket, { OPEN } from 'ws'
import { Semaphore } from 'async-mutex'
import Queue from 'yocto-queue'
import { sql } from 'kysely'

const semaphore = new Semaphore(128)

const JETSTREAM_ENDPOINT = 'wss://jetstream2.us-east.bsky.network/subscribe'

// The collections addOpsByType handles. Identity events arrive regardless.
const WANTED_COLLECTIONS = [ids.AppBskyFeedPost, ids.AppBskyFeedRepost, ids.AppBskyFeedLike, ids.AppBskyGraphFollow]

const BATCH_SIZE = 10000
const MAX_WAIT_MS = 10000

// Jetstream is high volume, so a stretch of total silence means the connection
// is dead even if the socket still looks fine. See the reconnect check below.
const IDLE_RECONNECT_MS = 30000

export abstract class FirehoseSubscriptionBase {
  public jetstream!: Jetstream // assigned in run()
  private closedByUs = false
  private stopping = false
  private stopped?: Promise<void>
  private onStopped?: () => void

  constructor(public db: Database) {}

  abstract handleOps(ops: OperationsByType, db: Database): Promise<void>

  async run() {
    this.stopping = false
    this.stopped = new Promise((resolve) => { this.onStopped = resolve })
    let lastSuccessfulCursor = await this.getCursor()
    const eventQueue = new Queue<JetstreamEvent>()
    let lastEventAt = performance.now()

    this.jetstream = new Jetstream({
      ws: WebSocket,
      cursor: lastSuccessfulCursor,
      endpoint: JETSTREAM_ENDPOINT,
      wantedCollections: WANTED_COLLECTIONS,
    })

    this.jetstream.on('open', async () => {
      console.log('Jetstream opening')
    })

    this.jetstream.on('close', async () => {
      console.log('Jetstream closing')
    })

    this.jetstream.on('error', async (error, cursor) => {
      console.log(`Jetstream error at ${cursor}`, error)
    })

    const throttleIfBacklogged = () => {
      if (eventQueue.size > BATCH_SIZE * 3 && this.jetstream.ws?.readyState == OPEN) {
        console.log('Too many events in queue, closing jetstream')
        this.closedByUs = true
        this.jetstream.close()
      }
    }

    this.jetstream.on('commit', (event) => {
      lastEventAt = performance.now()
      eventQueue.enqueue({
        timeUs: event.time_us,
        identityEvent: undefined,
        commitEvent: event
      })

      throttleIfBacklogged()
    })

    this.jetstream.on('identity', (event) => {
      lastEventAt = performance.now()
      eventQueue.enqueue({
        timeUs: event.time_us,
        identityEvent: event,
        commitEvent: undefined
      })

      throttleIfBacklogged()
    })

    const processQueue = async () => {
      let t0: number = performance.now()
      let opsByType: OperationsByType = opsByTypeClean()

      while (!this.stopping) {
        if (eventQueue.size === 0) {
          // TODO: understand why this is necessary
          await new Promise((resolve) => setTimeout(resolve, 50))
        }

        const event = eventQueue.dequeue()
        if (event) {
          let batchRaceWon = false
          await semaphore.acquire().then(async ([value, release]) => {
            if (opsByType.opsProcessed === 0) {
              console.log(`Starting firehose batch at time ${event.timeUs}`)
              t0 = performance.now()
            }
            addOpsByType(event, opsByType)

            batchRaceWon = true
            release()
          })
          if (!batchRaceWon) {
            console.log(`Lost a race to process a batch`)
          }
        }

        if (opsByType.opsProcessed > 0
          && (opsByType.opsProcessed >= BATCH_SIZE || performance.now() - t0 > MAX_WAIT_MS)) {
          let t1 = performance.now()

          // handleOpsWithRetry only rejects on shutdown — errors are retried
          // internally, so a batch is never dropped. Cursor advances on success.
          let handledHere = false
          let lagMs: number | undefined
          await semaphore.acquire().then(async ([value, release]) => {
            await this.transactionalHandleOpsWithRetry(opsByType)
              .then(() => {
                lastSuccessfulCursor = opsByType.cursor
                lagMs = contentLagMs(opsByType)
                opsByType = opsByTypeClean()

                handledHere = true
              })
              .finally(() => {
                release()
              })
          })

          if (handledHere) {
            let t2 = performance.now()
            await this.updateDbCursorAndCheckForRestart(lastSuccessfulCursor!!)
            console.log(`Processed batch in ${Math.round(t1 - t0)} ms (fetching) and ${Math.round(t2 - t1)} ms (handling), updated cursor to ${lastSuccessfulCursor}, content lag ${formatLag(lagMs)}`)

            // partysocket reconnects on its own after a drop, and its
            // readyState reads CLOSED for the 1-10s it spends backing off
            if (this.closedByUs && eventQueue.size < BATCH_SIZE) {
              this.restartJetstream()
            }
          } else {
            console.log(`Lost a race to handle a batch`)
          }
        }

        if (!this.stopping
          && eventQueue.size === 0
          && performance.now() - lastEventAt > IDLE_RECONNECT_MS) {
          const idleSeconds = Math.round((performance.now() - lastEventAt) / 1000)
          console.log(`No jetstream events for ${idleSeconds}s — reconnecting`)
          lastEventAt = performance.now()
          // Resume from the last committed batch: anything after it rolled back,
          // and re-delivered records are idempotent.
          this.jetstream.cursor = lastSuccessfulCursor
          this.restartJetstream()
        }
      }
    }

    console.log(`Starting jetstream.`)
    this.jetstream.cursor = lastSuccessfulCursor
    this.jetstream.start()

    // finally so a pending stop() (and the shutdown drain awaiting it) can't
    // hang if processQueue throws.
    try {
      await processQueue()
    } finally {
      this.onStopped?.()
    }
  }

  // Closing first clears partysocket's reconnect flag, so existing instance
  // can't quietly reconnect.
  private restartJetstream(): void {
    try {
      this.jetstream.close()
    } catch (err) {
      console.error('jetstream close:', err)
    }
    this.closedByUs = false
    this.jetstream.start()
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
        // stop() is only called on shutdown: bail so the queue loop can exit.
        // The batch rolled back and isn't acked, so we resume from the cursor.
        if (this.stopping) throw err
        attempt++
        const delay = Math.min(BASE_DELAY_MS * 2 ** (attempt - 1), MAX_DELAY_MS)
        console.error(`Error handling batch (attempt ${attempt}) — retrying in ${delay}ms:`, err)
        await new Promise((resolve) => setTimeout(resolve, delay))
      }
    }
  }

  // Stop consuming: close the websocket and let the queue loop finish its
  // current batch and exit. Resolves once the loop has stopped (the last cursor
  // it handled is already persisted), or immediately if it was never started.
  stop(): Promise<void> {
    this.stopping = true
    try {
      this.jetstream?.close()
    } catch (err) {
      console.error('jetstream close:', err)
    }
    return this.stopped ?? Promise.resolve()
  }

  private async getDbCursor() {
    return await this.db
      .selectFrom('sub_state')
      .selectAll()
      .where('service', '=', JETSTREAM_ENDPOINT)
      .executeTakeFirst()
  }

  async updateDbCursorAndCheckForRestart(cursor: number) {
    let dbCursor = await this.getDbCursor()

    if (dbCursor?.restart == 1) {
      await this.db
        .updateTable('sub_state')
        .where('service', '=', JETSTREAM_ENDPOINT)
        .set('restart', undefined)
        .execute()

      this.jetstream.cursor = dbCursor.cursor
      this.restartJetstream()
      await new Promise((resolve) => setTimeout(resolve, 50))
    }

    await this.db
      .insertInto('sub_state')
      .values({ service: JETSTREAM_ENDPOINT, cursor: cursor})
      .onDuplicateKeyUpdate({
        cursor: cursor
      })
      .execute()
  }

  async getCursor(): Promise<number | undefined> {
    const res = await this.getDbCursor()
    if (res) {
      console.log(`Fetching fresh cursor: ${res.cursor}`)
      return res.cursor
    }
    return undefined
  }
}

function addOpsByType(jetstreamEvent: JetstreamEvent, opsByType: OperationsByType) {
  opsByType.cursor = jetstreamEvent.timeUs
  opsByType.opsProcessed++

  if (jetstreamEvent.identityEvent) {
    let event = jetstreamEvent.identityEvent

    opsByType.identityEvents.push({
      did: event.identity.did,
      handle: event.identity.handle
    })
  } else if (jetstreamEvent.commitEvent) {
    let event = jetstreamEvent.commitEvent

    const uri = `at://${event.did}/${event.commit.collection}/${event.commit.rkey}`
    const collection = event.commit.collection

    if (event.commit.operation === CommitType.Update) {
      return
    }

    if (event.commit.operation === CommitType.Create) {
      if (!event.commit.cid) return

      const entry = {
        uri,
        cid: event.commit.cid.toString(),
        author: event.did,
        record: event.commit.record
      }

      if (collection === ids.AppBskyFeedPost) {
        opsByType.posts.creates.push(entry)
      } else if (collection === ids.AppBskyFeedRepost) {
        opsByType.reposts.creates.push(entry)
      } else if (collection === ids.AppBskyFeedLike) {
        opsByType.likes.creates.push(entry)
      } else if (collection === ids.AppBskyGraphFollow) {
        opsByType.follows.creates.push(entry)
      } else {
        return
      }
    }

    if (event.commit.operation === CommitType.Delete) {
      if (collection === ids.AppBskyFeedPost) {
        opsByType.posts.deletes.push({ uri })
      } else if (collection === ids.AppBskyFeedRepost) {
        opsByType.reposts.deletes.push({ uri })
      } else if (collection === ids.AppBskyFeedLike) {
        opsByType.likes.deletes.push({ uri })
      } else if (collection === ids.AppBskyGraphFollow) {
        opsByType.follows.deletes.push({ uri })
      } else {
        return
      }
    }
  }
}

// Median age of the batch's new records. The cursor can't show this: Jetstream
// stamps events with when it received them, so it looks current even when its
// upstream is hours behind.
export function contentLagMs(ops: OperationsByType, now: number = Date.now()): number | undefined {
  const lags = [ops.posts, ops.reposts, ops.likes, ops.follows]
    .flatMap((operations) => operations.creates.map((create) => now - Date.parse(create.record.createdAt)))
    .filter((lag) => !isNaN(lag))
    .sort((a, b) => a - b)
  return lags.length > 0 ? lags[Math.floor(lags.length / 2)] : undefined
}

function formatLag(lagMs: number | undefined): string {
  if (lagMs === undefined) return 'unknown'
  if (lagMs < 120_000) return `${Math.round(lagMs / 1000)}s`
  if (lagMs < 7_200_000) return `${Math.round(lagMs / 60_000)}m`
  return `${(lagMs / 3_600_000).toFixed(1)}h`
}

type JetstreamEvent = {
  timeUs: number
  commitEvent: CommitEvent<any> | undefined
  identityEvent: IdentityEvent | undefined
}

function opsByTypeClean() {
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

