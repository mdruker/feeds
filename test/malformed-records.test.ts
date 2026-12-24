import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FirehoseSubscription } from '../src/subscription'
import { OperationsByType, opsByTypeClean } from '../src/util/subscription'
import { recordingDb } from './fake-db'

const createdAt = new Date().toISOString()
const postUri = 'at://did:plc:author/app.bsky.feed.post/3abc'
const create = (rkey: string, record: object) =>
  ({ uri: `at://did:plc:a/c/${rkey}`, cid: 'bafy', author: 'did:plc:a', record: { createdAt, ...record } as any })

async function handle(ops: Partial<OperationsByType>) {
  const { db, queries } = recordingDb()
  await new FirehoseSubscription(db).handleOps({ ...opsByTypeClean(), ...ops }, db)
  return (sqlStart: string) => queries.find((query) => query.sql.startsWith(sqlStart))?.parameters ?? []
}

test('posts with malformed facets or replies are still stored', async () => {
  const link = { $type: 'app.bsky.richtext.facet#link', uri: 'https://example.com' }
  const records = [
    { facets: [{}] },
    { facets: [null] },
    { facets: {} },
    { facets: [{ features: [null] }] },
    { reply: { parent: { uri: ['a', 'b'] }, root: null } },
    { facets: [null, { features: [link] }] },
  ]
  const inserted = (await handle({
    posts: { creates: records.map((record, i) => create(`post${i}`, record)), deletes: [] },
  }))('insert ignore into `post`')

  records.forEach((_, i) => assert.ok(inserted.includes(`at://did:plc:a/c/post${i}`), `post${i} missing`))
  assert.equal(inserted.filter((value) => value === '{"has_link":true}').length, 1)
  assert.ok(!inserted.some(Array.isArray), 'the driver would expand a list into extra values')
})

test('reposts and likes without a usable subject are ignored, and the rest kept', async () => {
  const creates = [
    create('missing', {}),
    create('null', { subject: null }),
    create('number', { subject: { uri: 42 } }),
    create('good', { subject: { uri: postUri, cid: 'bafy' } }),
  ]
  const params = await handle({ reposts: { creates, deletes: [] }, likes: { creates, deletes: [] } })

  assert.deepEqual(params('insert ignore into `repost`').filter((value) => String(value).startsWith('at://')),
    ['at://did:plc:a/c/good', postUri])
  assert.deepEqual(params('update `post`'), [2, postUri])
})
