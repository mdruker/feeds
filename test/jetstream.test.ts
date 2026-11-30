import { test } from 'node:test'
import assert from 'node:assert/strict'
import { batchEvents, source, switchCursorUs } from '../src/util/jetstream'
import { addOpsByType, opsByTypeClean } from '../src/util/subscription'

// An async iterable the test feeds by hand, like a socket that goes quiet.
function channel<E>() {
  const queue: E[] = []
  let waiting: ((result: IteratorResult<E>) => void) | undefined
  let closed = false
  return {
    push(value: E) {
      if (waiting) {
        const resolve = waiting
        waiting = undefined
        resolve({ value, done: false })
      } else {
        queue.push(value)
      }
    },
    close() {
      closed = true
      waiting?.({ value: undefined, done: true })
    },
    [Symbol.asyncIterator]() {
      return {
        next: (): Promise<IteratorResult<E>> => {
          if (queue.length > 0) return Promise.resolve({ value: queue.shift()!, done: false })
          if (closed) return Promise.resolve({ value: undefined, done: true })
          return new Promise((resolve) => { waiting = resolve })
        },
      }
    },
  }
}

function within<T>(ms: number, promise: Promise<T>): Promise<T> {
  return Promise.race([promise, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`no result within ${ms}ms`)), ms))])
}

test('batches fill up to maxSize, and the remainder flushes when the stream ends', async () => {
  const events = channel<number>()
  ;[1, 2, 3, 4, 5].forEach((n) => events.push(n))
  events.close()

  const batches: number[][] = []
  for await (const batch of batchEvents(events, { maxSize: 2, maxWaitMs: 1000 })) batches.push(batch)
  assert.deepEqual(batches, [[1, 2], [3, 4], [5]])
})

test('a partial batch flushes after maxWaitMs even if the stream goes quiet', async () => {
  const events = channel<number>()
  events.push(1)
  const batches = batchEvents(events, { maxSize: 100, maxWaitMs: 20 })[Symbol.asyncIterator]()

  assert.deepEqual((await within(500, batches.next())).value, [1])
})

test('an event that arrives after a timed-out wait is not lost', async () => {
  const events = channel<number>()
  events.push(1)
  const batches = batchEvents(events, { maxSize: 100, maxWaitMs: 20 })[Symbol.asyncIterator]()
  await within(500, batches.next())

  events.push(2)
  events.close()
  assert.deepEqual((await within(500, batches.next())).value, [2])
})

test('v1 and v2 events map to the same ops, with seq as the cursor', () => {
  const commit = {
    kind: 'commit' as const,
    did: 'did:plc:author' as const,
    commit: {
      operation: 'create' as const,
      collection: 'app.bsky.feed.post' as const,
      rkey: '3abc',
      rev: '3abd',
      cid: 'bafypost',
      record: { $type: 'app.bsky.feed.post', text: 'hi', createdAt: '2026-11-30T12:00:00Z' },
    },
  }
  const v1 = opsByTypeClean()
  addOpsByType({ ...commit, seq: 1796058835273682, timeUs: 1796058835273682 }, v1)
  const v2 = opsByTypeClean()
  addOpsByType({ ...commit, seq: 27848160189, time: '2026-11-30T12:00:01Z' }, v2)

  for (const [ops, seq] of [[v1, 1796058835273682], [v2, 27848160189]] as const) {
    assert.equal(ops.cursor, seq)
    assert.deepEqual(ops.posts.creates, [{
      uri: 'at://did:plc:author/app.bsky.feed.post/3abc',
      cid: 'bafypost',
      author: 'did:plc:author',
      record: commit.commit.record,
    }])
  }
})

test('deletes and identity events map like before', () => {
  const ops = opsByTypeClean()
  addOpsByType({
    kind: 'commit', did: 'did:plc:a', seq: 1, time: '2026-11-30T12:00:00Z',
    commit: { operation: 'delete', collection: 'app.bsky.feed.like', rkey: 'r1', rev: 'v1' },
  }, ops)
  addOpsByType({
    kind: 'identity', did: 'did:plc:b', seq: 2, time: '2026-11-30T12:00:00Z',
    identity: { did: 'did:plc:b', handle: 'b.example.com' },
  }, ops)

  assert.deepEqual(ops.likes.deletes, [{ uri: 'at://did:plc:a/app.bsky.feed.like/r1' }])
  assert.deepEqual(ops.identityEvents, [{ did: 'did:plc:b', handle: 'b.example.com' }])
  assert.equal(ops.cursor, 2)
})

test('the version comes from the subscribe path', () => {
  assert.equal(source('wss://jetstream.us-east.bsky.network/xrpc/network.bsky.jetstream.subscribeEvents').version, 2)
  assert.equal(source('wss://jetstream2.us-east.bsky.network/subscribe').version, 1)
})

test('switching to a lagging instance moves the cursor later by its lag, minus a margin', () => {
  const contentTimeUs = Date.parse('2026-11-30T12:00:00Z') * 1000
  const fiveHours = 5 * 3_600_000
  assert.equal(
    switchCursorUs(contentTimeUs, fiveHours, 0),
    Date.parse('2026-11-30T17:00:00Z') * 1000,
  )
  assert.equal(
    switchCursorUs(contentTimeUs, 0, 10 * 60_000),
    Date.parse('2026-11-30T11:50:00Z') * 1000,
  )
})
