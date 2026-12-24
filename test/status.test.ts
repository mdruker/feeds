import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AddressInfo } from 'node:net'
import FeedGenerator from '../src/server'
import { SubState } from '../src/db/schema'
import { ingestStatus } from '../src/status'
import { fakeDb } from './fake-db'

const now = Date.parse('2026-12-24T12:00:00Z')
const row = (service: string, minutesBehind: number | null, active: boolean | null): SubState => ({
  service, active, cursor: 1, restart: undefined, last_error: null,
  content_time_us: minutesBehind === null ? null : (now - minutesBehind * 60_000) * 1000,
})
const check = (rows: SubState[]) => ingestStatus(fakeDb((query) => query.sql.includes('`sub_state`') ? rows : []).db, now)

test('ingest is fine until the instance in use is over 30 minutes behind', async () => {
  // The other instance's row stopped moving when we switched away from it.
  const unused = row('wss://old/subscribe', 5000, null)
  assert.equal((await check([unused, row('wss://new/subscribe', 29, true)])).statusCode, 200)
  assert.deepEqual(await check([unused, row('wss://new/subscribe', 31, true)]),
    { statusCode: 503, body: { status: 'behind', lagMinutes: 31 } })
})

test('ingest that has never recorded progress is not reported as fine', async () => {
  assert.equal((await check([])).statusCode, 503)
  assert.equal((await check([row('wss://new/subscribe', null, true)])).statusCode, 503)
})

test('the status URL answers 503 when the DB is down', async () => {
  const { db } = fakeDb(() => { throw new Error('connection refused') })
  const config = { port: 0, listenhost: '127.0.0.1', hostname: '127.0.0.1', serviceDid: 'did:web:feeds.test', publisherDid: 'did:plc:publisher' }
  const server = FeedGenerator.create(config, { db }).app.listen(0, '127.0.0.1')
  try {
    await new Promise((resolve) => server.once('listening', resolve))
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/status/ingest`)
    assert.equal(res.status, 503)
    assert.deepEqual(await res.json(), { status: 'error' })
  } finally {
    server.close()
  }
})
