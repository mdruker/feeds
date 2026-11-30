import { test } from 'node:test'
import assert from 'node:assert/strict'
import { contentLagMs, OperationsByType } from '../src/util/subscription'

const now = Date.parse('2026-11-30T12:00:00Z')

function opsWithPostsCreatedAt(createdAts: string[]): OperationsByType {
  const none = { creates: [], deletes: [] }
  return {
    posts: {
      creates: createdAts.map((createdAt, i) => ({
        uri: `at://did:plc:a/app.bsky.feed.post/${i}`,
        cid: 'bafy',
        author: 'did:plc:a',
        record: { $type: 'app.bsky.feed.post', text: '', createdAt },
      })),
      deletes: [],
    },
    reposts: none,
    likes: none,
    follows: none,
    identityEvents: [],
    cursor: undefined,
    opsProcessed: createdAts.length,
  }
}

test('lag is the median age, so a backdated record does not skew it', () => {
  const ops = opsWithPostsCreatedAt([
    '2026-11-30T07:00:00Z', // 5h
    '2026-11-30T07:10:00Z', // 4h50m
    '2020-01-01T00:00:00Z', // backdated
  ])
  assert.equal(contentLagMs(ops, now), 5 * 3_600_000)
})

test('lag is unknown when the batch has no new records', () => {
  assert.equal(contentLagMs(opsWithPostsCreatedAt([]), now), undefined)
})

test('unparseable createdAt values are ignored', () => {
  const ops = opsWithPostsCreatedAt(['not a date', '2026-11-30T11:59:58Z'])
  assert.equal(contentLagMs(ops, now), 2000)
})
