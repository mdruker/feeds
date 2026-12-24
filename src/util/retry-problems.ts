import { DidResolver } from '@atproto/identity'
import { AtUri } from '@atproto/syntax'
import { Database } from '../db/database'
import { FirehoseSubscription } from '../subscription'
import { FetchedRecord, fetchRecord } from './fetch-record'
import type { StreamEvent } from './jetstream'
import { isRecordError, problemRecord, saveProblems } from './problem-records'
import { toOps } from './subscription'

const MAX_RECORDS = 500
const FETCH_CONCURRENCY = 10

// Handles the skipped records behind an error again, after a fix. Those that
// work or no longer exist are dropped from the list, and the rest stay on it.
export async function retryProblems(
  db: Database,
  didResolver: DidResolver,
  error: string,
  fetch: (uri: string) => Promise<FetchedRecord | undefined> = (uri) => fetchRecord(didResolver, uri),
) {
  const subscription = new FirehoseSubscription(db)
  const problems = await db
    .selectFrom('problem_record')
    .selectAll()
    .where('error', '=', error)
    .orderBy('failed_at', 'desc')
    .limit(MAX_RECORDS)
    .execute()

  const counts = { handled: 0, gone: 0, failed: 0 }
  for (let i = 0; i < problems.length; i += FETCH_CONCURRENCY) {
    const chunk = problems.slice(i, i + FETCH_CONCURRENCY)
    const fetched = await Promise.allSettled(chunk.map(async (problem) => fetch(problem.uri)))

    for (const [j, problem] of chunk.entries()) {
      const result = fetched[j]
      if (result.status === 'rejected') {
        counts.failed++
        continue
      }
      const { host, collection, rkey } = new AtUri(problem.uri)
      const event = result.value && {
        kind: 'commit',
        did: host,
        commit: { operation: 'create', collection, rkey, cid: result.value.cid, record: result.value.value },
      } as StreamEvent
      try {
        // Together, so a record can't be handled twice.
        await db.transaction().execute(async (trx) => {
          await trx.deleteFrom('problem_record').where('uri', '=', problem.uri).execute()
          if (event) await subscription.handleOps(toOps([event]), trx)
        })
        counts[event ? 'handled' : 'gone']++
      } catch (err) {
        if (!event || !isRecordError(err)) throw err
        counts.failed++
        // Possibly a different error now. When it was skipped hasn't changed.
        await saveProblems(db, [problemRecord(event, err, problem.failed_at)])
      }
    }
  }
  console.log(`Retried "${error}": ${counts.handled} handled, ${counts.gone} gone, ${counts.failed} still failing`)
  return counts
}
