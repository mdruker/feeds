import { Generated } from 'kysely'

export type DatabaseSchema = {
  sub_state: SubState
  actor: Actor
  follow: Follow
  post: Post
  auth_session: AuthSession
  auth_state: AuthState
  admin: Admin
  feed_settings: FeedSettings
  profile: Profile
  job: Job
  repost: Repost,
  news_post: NewsPost
  feed_state: FeedState
  seen_post: SeenPost
  feed_subject_settings: FeedSubjectSettings
  feed_usage: FeedUsage
  problem_record: ProblemRecord
  ignored_error: IgnoredError
  ingest_settings: IngestSettings & { id: number }
}

export type SubState = {
  service: string
  cursor: number
  restart: number | undefined
  active: boolean | null
  content_time_us: number | null
  last_error: string | null // set while the worker is stuck on a batch
}

export type Actor = {
  did: string
  created_at: Date
}

export type Follow = {
  uri: string
  source_did: string
  target_did: string
  created_at: Date
  actor_score: number
}

export type Post = {
  uri: string
  cid: string
  author_did: string
  reply_parent_uri: string | undefined
  reply_parent_did: string | undefined
  reply_root_uri: string | undefined
  reply_root_did: string | undefined
  indexed_at: Date
  engagement_count: number
  properties: string | undefined
}

export type AuthSession = {
  key: string
  session: AuthSessionJson
}

export type AuthState = {
  key: string
  state: AuthStateJson
}

type AuthStateJson = string

type AuthSessionJson = string

export type Admin = {
  did: string
}

export type FeedSettings = {
  shortname: string
  actor_did: string
  settings: SettingsJson,
  updated_at: Date
}

type SettingsJson = string

export type Profile = {
  did: string
  handle: string | undefined
  updated_at: Date
}

export type Job = {
  id: Generated<number>
  type: string  
  payload: string // JSON payload
  status: 'pending' | 'running' | 'completed' | 'failed'
  priority: number
  owner_pid: string | null
  created_at: Date
  updated_at: Date
  error: string | null
  failure_count: number
  run_after: Date | null
}

export type Repost = {
  uri: string
  cid: string
  author_did: string
  post_uri: string
  indexed_at: Date
}

export type NewsPost = {
  actor_did: string
  shortname: string
  post_uri: string
  created_at: Date
  cursor_when_shown: string
}

export type FeedState = {
  actor_did: string
  shortname: string
  latest_seen_cursor: string
}

export type SeenPost = {
  actor_did: string
  shortname: string
  post_uri: string
  created_at: Date
}

export type FeedSubjectSettings = {
  actor_did: string
  subject_did: string
  shortname: string
  muted: boolean
  hide_reposts: boolean
  updated_at: Date
}

export type FeedUsage = {
  day: string // YYYY-MM-DD, UTC
  shortname: string
  actor_did: string // '' for anonymous requests
  first_pages: number
  next_pages: number
  items_served: number
  seen: number
  opens: number
  engaged: number
  shaped: number
}

export type ProblemRecord = {
  uri: string
  cid: string | null
  author_did: string
  error: string
  schema_error: string | null
  outline: string
  failed_at: Date
}

export type IgnoredError = {
  error: string
  created_at: Date
}

export type IngestSettings = {
  lag_alert_minutes: number
  alert_accounts: number
  stop_accounts: number
}
