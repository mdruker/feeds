import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FirehoseSubscriptionBase, OperationsByType } from '../src/util/subscription'
import { StreamEvent, source } from '../src/util/jetstream'
import { describeError, findProblems, isRecordError, outline, problemRecord } from '../src/util/problem-records'
import { fakeDb } from './fake-db'

const secret = 'something private'
const badPost = {
  $type: 'app.bsky.feed.post', text: secret, createdAt: '2026-12-24T00:23:42Z', langs: ['en', 'fr'],
  embed: { $type: 'app.bsky.embed.record', facts: { cid: 'bafy', uri: 'at://quoted' }, 'free text key!': secret },
}
const event = (did: string, rkey: string, record: object = badPost) => ({
  kind: 'commit', did, seq: Number(rkey), time: '2026-12-24T00:23:42Z',
  commit: { operation: 'create', collection: 'app.bsky.feed.post', rkey, rev: 'r', cid: 'bafy', record },
}) as unknown as StreamEvent

test('findProblems finds exactly the events that fail, without trying each one', async () => {
  const bad = new Set([0, 511, 512, 999])
  let tries = 0
  const found: number[] = []
  await findProblems([...Array(1000).keys()],
    async (events) => { tries++; return events.some((e) => bad.has(e)) ? new Error('bad') : undefined },
    (e) => found.push(e))
  assert.deepEqual(found, [...bad])
  assert.ok(tries < 100, `${tries} tries`)
})

test('a saved problem describes the record without its content', () => {
  const problem = problemRecord(event('did:plc:a', '1'), new TypeError("Cannot read properties of undefined (reading 'uri')"))
  assert.equal(problem.uri, 'at://did:plc:a/app.bsky.feed.post/1')
  assert.equal(problem.schema_error, 'Record/embed must have the property "record"')
  assert.equal(problem.outline,
    '{ $type: "app.bsky.feed.post", text: string, createdAt: string, langs: [string],'
    + ' embed: { $type: "app.bsky.embed.record", facts: { cid: string, uri: string }, …: string } }')
  assert.ok(!JSON.stringify(problem).includes(secret))
})

test('outline copes with content posing as a type, deep nesting and empty values', () => {
  assert.equal(outline({ $type: 'not a type name', a: null, b: [], c: {} }), '{ $type: string, a: null, b: [], c: {} }')
  let nested: object = {}
  for (let i = 0; i < 1000; i++) nested = { nested }
  assert.ok(outline(nested).length < 200)
})

test('error descriptions name our code but never quote values', () => {
  assert.match(describeError(new TypeError("Cannot read properties of undefined (reading 'uri')")), /^TypeError: .*reading 'uri'\)/)
  const dbError = Object.assign(new Error(`Incorrect string value: '${secret}' for column 'x' at row 7`), { code: 'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD' })
  assert.equal(describeError(dbError), 'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD: Incorrect string value:')

  const thrown = new Error('oops')
  thrown.stack = 'Error: oops\n    at Array.map (<anonymous>)\n    at async FirehoseSubscription.handleMain (/app/dist/src/subscription.js:163:14)'
  assert.equal(describeError(thrown), 'Error: oops in handleMain')
})

test('connection trouble and lock conflicts are not blamed on records', () => {
  const error = (props: object) => Object.assign(new Error('x'), props)
  for (const err of [
    error({ code: 'ECONNREFUSED' }),
    error({ code: 'PROTOCOL_CONNECTION_LOST', fatal: true }),
    error({ fatal: true }),
    error({ code: 'ER_LOCK_DEADLOCK', errno: 1213, sqlState: '40001' }),
    error({ code: 'ER_SERVER_SHUTDOWN', errno: 1053, sqlState: '08S01' }),
  ]) assert.equal(isRecordError(err), false, JSON.stringify(err))

  assert.equal(isRecordError(new TypeError('x')), true)
  assert.equal(isRecordError(error({ code: 'ERR_INVALID_ARG_TYPE' })), true)
  assert.equal(isRecordError(error({ code: 'ER_DATA_TOO_LONG', errno: 1406, sqlState: '22001' })), true)
})

class TestSubscription extends FirehoseSubscriptionBase {
  async handleOps(ops: OperationsByType) {
    if (ops.posts.creates.some((create) => (create.record as any).bad)) {
      throw Object.assign(new TypeError('bad record'), { stack: '' })
    }
  }
  handle = (batch: StreamEvent[]) => this.handleBatchWithRetry(batch, source('wss://test/subscribe'))
}

test('a batch commits without its bad records, which are saved', async () => {
  const { db, queries } = fakeDb()
  const batch = [1, 2, 3, 4, 5].map((n) => event(`did:plc:${n}`, String(n), { bad: n === 4 }))
  const ops = await new TestSubscription(db).handle(batch)

  assert.deepEqual(ops.posts.creates.map((create) => create.author), ['did:plc:1', 'did:plc:2', 'did:plc:3', 'did:plc:5'])
  const saved = queries.filter((query) => query.sql.startsWith('insert into `problem_record`'))
  assert.equal(saved.length, 1)
  assert.ok(saved[0].parameters.includes('at://did:plc:4/app.bsky.feed.post/4'))
})

test('nothing is skipped when too many accounts fail, unless the error is ignored', async () => {
  const run = async (accounts: number, ignored: string[] = []) => {
    const { db, queries } = fakeDb((query) => {
      if (query.sql.includes('`ingest_settings`')) return [{ lag_alert_minutes: 30, alert_accounts: 5, stop_accounts: 3 }]
      return query.sql.includes('`ignored_error`') ? ignored.map((error) => ({ error })) : []
    })
    const subscription = new TestSubscription(db)
    const handled = subscription.handle([...Array(accounts).keys()].map((n) => event(`did:plc:${n}`, String(n), { bad: true })))
    const outcome = await Promise.race([
      handled.then(() => 'skipped', () => 'gave up'),
      new Promise((resolve) => setTimeout(resolve, 1500, 'still retrying')),
    ])
    const lastError = queries.find((query) => query.sql.startsWith('update `sub_state`'))?.parameters[0]
    await subscription.stop()
    return { outcome, lastError }
  }
  const [atLimit, overLimit, ignored] = await Promise.all([run(3), run(4), run(4, ['TypeError: bad record'])])

  assert.deepEqual(atLimit, { outcome: 'skipped', lastError: undefined })
  assert.equal(overLimit.outcome, 'still retrying')
  assert.match(String(overLimit.lastError), /more than 3 accounts fail in one batch\. TypeError: bad record/)
  assert.deepEqual(ignored, { outcome: 'skipped', lastError: undefined })
})
