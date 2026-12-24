import { jsonToLex } from '@atproto/lexicon'
import { sql } from 'kysely'
import { Database } from '../db/database'
import { IngestSettings, ProblemRecord } from '../db/schema'
import { lexicons } from '../lexicon/lexicons'
import type { StreamEvent } from './jetstream'

// Records the worker couldn't handle and skipped. Only a pointer to each record
// is kept, plus enough to diagnose it once it's gone: never its content.

export const DEFAULT_SETTINGS: IngestSettings = {
  lag_alert_minutes: 30,
  // Accounts hitting one error within a day before it's worth an alert.
  alert_accounts: 5,
  // Accounts failing in one batch above which nothing is skipped, since the
  // fault is probably ours.
  stop_accounts: 20,
}

const ALERT_WINDOW_MS = 24 * 3_600_000

export async function getIngestSettings(db: Database): Promise<IngestSettings> {
  const row = await db
    .selectFrom('ingest_settings')
    .select(['lag_alert_minutes', 'alert_accounts', 'stop_accounts'])
    .executeTakeFirst()
  return row ?? DEFAULT_SETTINGS
}

export async function getIgnoredErrors(db: Database): Promise<Set<string>> {
  const rows = await db.selectFrom('ignored_error').select('error').execute()
  return new Set(rows.map((row) => row.error))
}

// Errors that enough accounts have hit recently to need a person.
export async function errorsToAlertOn(db: Database, alertAccounts: number, now: number = Date.now()): Promise<string[]> {
  const rows = await db
    .selectFrom('problem_record')
    .select('error')
    .where('failed_at', '>', new Date(now - ALERT_WINDOW_MS))
    .where('error', 'not in', (eb) => eb.selectFrom('ignored_error').select('error'))
    .groupBy('error')
    .having(sql<number>`count(distinct author_did)`, '>=', alertAccounts)
    .execute()
  return rows.map((row) => row.error)
}

// Narrows a failing batch down to the events that fail on their own, by halves.
// `tryEvents` resolves to the error, or undefined if the events are fine.
export async function findProblems<E>(
  events: E[],
  tryEvents: (events: E[]) => Promise<unknown>,
  onProblem: (event: E, err: unknown) => void,
): Promise<void> {
  const err = await tryEvents(events)
  if (err === undefined) return
  if (events.length === 1) return onProblem(events[0], err)

  const middle = Math.ceil(events.length / 2)
  await findProblems(events.slice(0, middle), tryEvents, onProblem)
  await findProblems(events.slice(middle), tryEvents, onProblem)
}

const ER_LOCK_WAIT_TIMEOUT = 1205
const ER_LOCK_DEADLOCK = 1213
const ER_QUERY_INTERRUPTED = 1317

// Whether an error can be down to the record being handled. Lost connections
// and lock conflicts can hit any record.
export function isRecordError(err: any): boolean {
  if (err?.fatal) return false // the DB connection is gone
  if (err?.sqlState !== undefined) {
    return !String(err.sqlState).startsWith('08') // connection errors
      && ![ER_LOCK_WAIT_TIMEOUT, ER_LOCK_DEADLOCK, ER_QUERY_INTERRUPTED].includes(err.errno)
  }
  // Node's own argument errors are ERR_*; anything else is a socket error.
  return err?.code === undefined || String(err.code).startsWith('ERR_')
}

// Identifies a kind of error. Messages often quote the offending value, so only
// the part before any quote is kept.
export function describeError(err: unknown): string {
  const error: any = err instanceof Error ? err : new Error('Unknown error')
  const message = /^Cannot read properties of (undefined|null)/.test(error.message)
    ? error.message // quotes our own code's property name
    : error.message.split(/['"`]/)[0].trim()
  const where = error.stack?.match(/at (?:async )?(?:\w+\.)*(\w+) \([^)]*\/dist\/src\//)?.[1]
  return `${error.code ?? error.name}: ${message}${where ? ` in ${where}` : ''}`.slice(0, 255)
}

// The record's structure without its values, e.g.
// { $type: "app.bsky.embed.record", record: { uri: string } }
export function outline(value: unknown, depth: number = 0): string {
  if (value === null) return 'null'
  if (typeof value !== 'object') return typeof value
  if (depth >= 6) return '…'
  if (Array.isArray(value)) {
    const kinds = [...new Set(value.slice(0, 50).map((item) => outline(item, depth + 1)))]
    return `[${kinds.slice(0, 3).join(', ')}${kinds.length > 3 ? ', …' : ''}]`
  }
  const fields = Object.entries(value).slice(0, 30).map(([key, field]) => {
    const name = /^[\w$.-]{1,40}$/.test(key) ? key : '…'
    const isTypeName = key === '$type' && typeof field === 'string' && /^[\w.#-]{1,100}$/.test(field)
    return `${name}: ${isTypeName ? `"${field}"` : outline(field, depth + 1)}`
  })
  return fields.length > 0 ? `{ ${fields.join(', ')} }` : '{}'
}

// What Bluesky's schema says is wrong with a record, or null if it's valid.
// Only a hint: our copy of the schemas can be out of date.
export function schemaError(collection: string, record: unknown): string | null {
  try {
    const result = lexicons.validate(collection, jsonToLex(record as any))
    return result.success ? null : result.error.message.slice(0, 255)
  } catch {
    return 'Not a readable record'
  }
}

export function problemRecord(event: StreamEvent, err: unknown, now: Date = new Date()): ProblemRecord {
  const commit = event.kind === 'commit' ? event.commit : undefined
  const put = commit && commit.operation !== 'delete' ? commit : undefined
  return {
    uri: (commit ? `at://${event.did}/${commit.collection}/${commit.rkey}` : `at://${event.did}`).slice(0, 512),
    cid: put?.cid ?? null,
    author_did: event.did.slice(0, 255),
    error: describeError(err),
    schema_error: put ? schemaError(put.collection, put.record) : null,
    outline: put ? outline(put.record).slice(0, 4000) : '',
    failed_at: now,
  }
}

export type ProblemGroup = {
  error: string
  ignored: boolean
  records: number
  accounts: number
  recentAccounts: number // within the alert window
  firstSeen: Date | null
  lastSeen: Date | null
  examples: Omit<ProblemRecord, 'error' | 'author_did'>[]
}

// Skipped records by error, those hitting the most accounts lately first.
export async function listProblems(db: Database, now: number = Date.now()): Promise<ProblemGroup[]> {
  const ignored = await getIgnoredErrors(db)
  const groups = await db
    .selectFrom('problem_record')
    .select([
      'error',
      sql<number>`count(*)`.as('records'),
      sql<number>`count(distinct author_did)`.as('accounts'),
      sql<number>`count(distinct case when failed_at > ${new Date(now - ALERT_WINDOW_MS)} then author_did end)`.as('recentAccounts'),
      sql<Date>`min(failed_at)`.as('firstSeen'),
      sql<Date>`max(failed_at)`.as('lastSeen'),
    ])
    .groupBy('error')
    .orderBy('recentAccounts', 'desc')
    .orderBy('lastSeen', 'desc')
    .limit(50)
    .execute()

  const listed: ProblemGroup[] = []
  for (const group of groups) {
    const examples = await db
      .selectFrom('problem_record')
      .select(['uri', 'cid', 'schema_error', 'outline', 'failed_at'])
      .where('error', '=', group.error)
      .orderBy('failed_at', 'desc')
      .limit(5)
      .execute()
    listed.push({ ...group, ignored: ignored.has(group.error), examples })
    ignored.delete(group.error)
  }
  // Ignored errors with nothing saved, so they can still be un-ignored.
  for (const error of ignored) {
    listed.push({ error, ignored: true, records: 0, accounts: 0, recentAccounts: 0, firstSeen: null, lastSeen: null, examples: [] })
  }
  return listed
}

export async function saveProblems(db: Database, problems: ProblemRecord[]): Promise<void> {
  if (problems.length === 0) return
  await db
    .insertInto('problem_record')
    .values(problems)
    .onDuplicateKeyUpdate({
      cid: sql`VALUES(cid)`,
      error: sql`VALUES(error)`,
      schema_error: sql`VALUES(schema_error)`,
      outline: sql`VALUES(outline)`,
      failed_at: sql`VALUES(failed_at)`,
    })
    .execute()
}
