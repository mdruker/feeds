import { Database } from './db/database'
import { workerLagMs } from './util/jetstream'

// Checks for an outside uptime monitor: 200 when fine, 503 when someone should
// look. Served by the web tier, so they still answer if the worker is dead.
// They're public, so keep the details in the admin panel.
export type Status = { statusCode: 200 | 503, body: Record<string, unknown> }

const LAG_ALERT_MINUTES = 30

export async function ingestStatus(db: Database, now: number = Date.now()): Promise<Status> {
  const lagMs = workerLagMs(await db.selectFrom('sub_state').selectAll().execute(), now)
  if (lagMs === undefined) return { statusCode: 503, body: { status: 'unknown' } }

  const behind = lagMs > LAG_ALERT_MINUTES * 60_000
  return {
    statusCode: behind ? 503 : 200,
    body: { status: behind ? 'behind' : 'ok', lagMinutes: Math.max(0, Math.round(lagMs / 60_000)) },
  }
}
