import { Kysely, sql } from 'kysely'
import { Migration, MigrationProvider } from 'kysely/migration'

const migrations: Record<string, Migration> = {}

export const migrationProvider: MigrationProvider = {
  async getMigrations() {
    return migrations
  },
}

migrations['001'] = {
  async up(db: Kysely<unknown>) {
    await db.schema
      .createTable('sub_state')
      .addColumn('service', 'varchar(255)', (col) => col.primaryKey())
      .addColumn('cursor', 'bigint', (col) => col.notNull())
      .addColumn('restart', 'boolean')
      .execute()

    await db.schema
      .createTable('actor')
      .addColumn('did', 'varchar(255)', (col) => col.primaryKey())
      .addColumn('created_at', 'datetime', (col) => col.notNull())
      .execute()

    await db.schema
      .createTable('follow')
      .addColumn('uri', 'varchar(255)', (col) => col.primaryKey())
      .addColumn('source_did', 'varchar(255)', (col) => col.notNull())
      .addColumn('target_did', 'varchar(255)', (col) => col.notNull())
      .addColumn('created_at', 'datetime', (col) => col.notNull())
      .addColumn('actor_score', 'integer', (col) => col.notNull())
      .execute()
    await db.schema
      .createIndex('idx_follow_source_target')
      .on('follow')
      .columns(['source_did', 'target_did'])
      .execute()
    await db.schema
      .createIndex('idx_follow_target')
      .on('follow')
      .column('target_did')
      .execute()

    await db.schema
      .createTable('post')
      .addColumn('uri', 'varchar(255)', (col) => col.primaryKey())
      .addColumn('cid', 'varchar(255)', (col) => col.notNull())
      .addColumn('author_did', 'varchar(255)', (col) => col.notNull())
      .addColumn('reply_parent_uri', 'varchar(255)')
      .addColumn('reply_parent_did', 'varchar(255)')
      .addColumn('reply_root_uri', 'varchar(255)')
      .addColumn('reply_root_did', 'varchar(255)')
      .addColumn('indexed_at', 'datetime(6)', (col) => col.notNull())
      .addColumn('engagement_count', 'integer')
      .addColumn('properties', 'varchar(1023)')
      .execute()
    await db.schema
      .createIndex('idx_post_indexed_at')
      .on('post')
      .column('indexed_at')
      .execute()
    await db.schema
      .createIndex('idx_post_author_engagement')
      .on('post')
      .columns(['author_did', 'engagement_count desc'])
      .execute()

    await db.schema
      .createTable('auth_session')
      .addColumn('key', 'varchar(255)', (col) => col.primaryKey())
      .addColumn('session', 'text', (col) => col.notNull())
      .execute()
    await db.schema
      .createTable('auth_state')
      .addColumn('key', 'varchar(255)', (col) => col.primaryKey())
      .addColumn('state', 'text', (col) => col.notNull())
      .execute()

    await db.schema
      .createTable('admin')
      .addColumn('did', 'varchar(255)', (col) => col.primaryKey())
      .execute()

    await db.schema
      .createTable('feed_settings')
      .addColumn('actor_did', 'varchar(255)', (col) => col.notNull())
      .addColumn('shortname', 'varchar(255)', (col) => col.notNull())
      .addColumn('updated_at', 'datetime', (col) => col.notNull())
      .addColumn('settings', 'text')
      .execute()
    await db.schema
      .createIndex('idx_feed_settings_actor_shortname')
      .unique()
      .on('feed_settings')
      .columns(['actor_did', 'shortname'])
      .execute()

    await db.schema
      .createTable('profile')
      .addColumn('did', 'varchar(255)', (col) => col.primaryKey())
      .addColumn('handle', 'varchar(255)')
      .addColumn('updated_at', 'datetime', (col) => col.notNull())
      .execute()
    await db.schema
      .createIndex('idx_profile_handle')
      .on('profile')
      .column('handle')
      .execute()

    await db.schema
      .createTable('job')
      .addColumn('id', 'bigint', (col) => col.autoIncrement().primaryKey())
      .addColumn('type', 'varchar(255)', (col) => col.notNull())
      .addColumn('payload', 'varchar(1023)', (col) => col.notNull())
      .addColumn('status', 'varchar(255)', (col) => col.notNull())
      .addColumn('priority', 'integer', (col) => col.notNull().defaultTo(0))
      .addColumn('owner_pid', 'varchar(255)')
      .addColumn('run_after', 'datetime')
      .addColumn('created_at', 'datetime', (col) => col.notNull())
      .addColumn('updated_at', 'datetime', (col) => col.notNull())
      .addColumn('error', 'varchar(1023)')
      .addColumn('failure_count', 'integer', (col) => col.notNull().defaultTo(0))
      .execute()
    await db.schema
      .createIndex('idx_job_status_created_at')
      .on('job')
      .column('status')
      .column('type')
      .column('created_at')
      .execute()
    await db.schema
      .createIndex('idx_job_status_updated_at')
      .on('job')
      .column('status')
      .column('updated_at')
      .execute()
    await db.schema
      .createIndex('idx_job_status_type_run_after_priority_desc_created_at')
      .on('job')
      .column('status')
      .column('type')
      .column('run_after')
      .column('priority desc')
      .column('created_at')
      .execute()

    await db.schema
      .createTable('repost')
      .addColumn('uri', 'varchar(255)', (col) => col.primaryKey())
      .addColumn('cid', 'varchar(255)', (col) => col.notNull())
      .addColumn('author_did', 'varchar(255)', (col) => col.notNull())
      .addColumn('post_uri', 'varchar(255)', (col) => col.notNull())
      .addColumn('indexed_at', 'datetime(6)', (col) => col.notNull())
      .execute()
    await db.schema
      .createIndex('idx_repost_indexed_at')
      .on('repost')
      .column('indexed_at')
      .execute()
    await db.schema
      .createIndex('idx_repost_indexed_at_desc')
      .on('repost')
      .column('indexed_at desc')
      .execute()
    await db.schema
      .createIndex('idx_repost_post_uri_indexed_at')
      .on('repost')
      .columns(['post_uri', 'indexed_at'])
      .execute()
    await db.schema
      .createIndex('idx_repost_author_indexed_at_desc')
      .on('repost')
      .columns(['author_did', 'indexed_at desc'])
      .execute()
  },
}

migrations['002'] = {
  async up(db: Kysely<unknown>) {
    await db.schema
      .createTable('news_post')
      .addColumn('actor_did', 'varchar(255)', (col) => col.notNull())
      .addColumn('shortname', 'varchar(255)', (col) => col.notNull())
      .addColumn('post_uri', 'varchar(255)', (col) => col.notNull())
      .addColumn('created_at', 'datetime', (col) => col.notNull())
      .addColumn('cursor_when_shown', 'varchar(255)')
      .execute()
    await db.schema
      .createIndex('unq_news_post_actor_did_shortname')
      .on('news_post')
      .columns(['actor_did', 'shortname'])
      .unique()
      .execute()
  },
}

migrations['003'] = {
  async up(db: Kysely<unknown>) {
    await db.schema
      .createTable('feed_state')
      .addColumn('actor_did', 'varchar(255)', (col) => col.notNull())
      .addColumn('shortname', 'varchar(255)', (col) => col.notNull())
      .addColumn('latest_seen_cursor', 'varchar(255)')
      .execute()

    await db.schema
      .createIndex('unq_feed_state_actor_did_shortname')
      .on('feed_state')
      .columns(['actor_did', 'shortname'])
      .unique()
      .execute()
  },
}

migrations['004'] = {
  async up(db: Kysely<unknown>) {
    await db.schema
      .createTable('seen_post')
      .addColumn('actor_did', 'varchar(255)', (col) => col.notNull())
      .addColumn('shortname', 'varchar(255)', (col) => col.notNull())
      .addColumn('post_uri', 'varchar(255)', (col) => col.notNull())
      .addColumn('created_at', 'datetime', (col) => col.notNull())
      .execute()

    await db.schema
      .createIndex('unq_seen_post_actor_did_shortname_post_uri')
      .on('seen_post')
      .columns(['actor_did', 'shortname', 'post_uri'])
      .unique()
      .execute()

    await db.schema
      .createIndex('idx_seen_post_created_at')
      .on('seen_post')
      .column('created_at')
      .execute()
  },
}

migrations['005'] = {
  async up(db: Kysely<unknown>) {
    // Supports the network-wide "most-100" feed: pull the highest-engagement
    // posts in the last day. Leading engagement_count desc serves the ORDER BY
    // ... LIMIT; indexed_at lets the time-window filter be applied in-index.
    await db.schema
      .createIndex('idx_post_engagement_indexed')
      .on('post')
      .columns(['engagement_count desc', 'indexed_at'])
      .execute()
  },
}

migrations['006'] = {
  async up(db: Kysely<unknown>) {
    // Per-(viewer, subject, feed) settings about how a feed should treat a given
    // account. Designed to later absorb actor_score (a score column) and a
    // '*' global shortname.
    await db.schema
      .createTable('feed_subject_settings')
      .addColumn('actor_did', 'varchar(255)', (col) => col.notNull())
      .addColumn('subject_did', 'varchar(255)', (col) => col.notNull())
      .addColumn('shortname', 'varchar(255)', (col) => col.notNull())
      .addColumn('muted', 'boolean', (col) => col.notNull().defaultTo(false))
      .addColumn('hide_reposts', 'boolean', (col) => col.notNull().defaultTo(false))
      .addColumn('updated_at', 'datetime', (col) => col.notNull())
      .execute()
    await db.schema
      .createIndex('unq_feed_subject_settings_actor_subject_shortname')
      .unique()
      .on('feed_subject_settings')
      .columns(['actor_did', 'subject_did', 'shortname'])
      .execute()
  },
}

migrations['007'] = {
  async up(db: Kysely<unknown>) {
    await db.schema
      .createTable('feed_usage')
      .addColumn('day', 'date', (col) => col.notNull())
      .addColumn('shortname', 'varchar(255)', (col) => col.notNull())
      .addColumn('actor_did', 'varchar(255)', (col) => col.notNull())
      .addColumn('first_pages', 'integer', (col) => col.notNull().defaultTo(0))
      .addColumn('next_pages', 'integer', (col) => col.notNull().defaultTo(0))
      .addColumn('items_served', 'integer', (col) => col.notNull().defaultTo(0))
      .addColumn('seen', 'integer', (col) => col.notNull().defaultTo(0))
      .addColumn('opens', 'integer', (col) => col.notNull().defaultTo(0))
      .addColumn('engaged', 'integer', (col) => col.notNull().defaultTo(0))
      .addColumn('shaped', 'integer', (col) => col.notNull().defaultTo(0))
      .execute()
    await db.schema
      .createIndex('unq_feed_usage_day_shortname_actor_did')
      .unique()
      .on('feed_usage')
      .columns(['day', 'shortname', 'actor_did'])
      .execute()
  },
}

migrations['008'] = {
  async up(db: Kysely<unknown>) {
    // Which jetstream instance the worker reads from (set from the admin panel),
    // and the createdAt time of the content its cursor has reached, which is
    // what lets a switch pick a matching cursor on another instance.
    await db.schema
      .alterTable('sub_state')
      .addColumn('active', 'boolean')
      .execute()
    await db.schema
      .alterTable('sub_state')
      .addColumn('content_time_us', 'bigint')
      .execute()
  },
}

migrations['009'] = {
  async up(db: Kysely<unknown>) {
    // Pointers to records the worker skipped because it couldn't handle them.
    await db.schema
      .createTable('problem_record')
      .addColumn('uri', 'varchar(512)', (col) => col.primaryKey())
      .addColumn('cid', 'varchar(255)')
      .addColumn('author_did', 'varchar(255)', (col) => col.notNull())
      .addColumn('error', 'varchar(255)', (col) => col.notNull())
      .addColumn('schema_error', 'varchar(255)')
      .addColumn('outline', 'text', (col) => col.notNull())
      .addColumn('failed_at', 'datetime', (col) => col.notNull())
      .execute()
    await db.schema
      .createIndex('idx_problem_record_error_failed_at')
      .on('problem_record')
      .columns(['error', 'failed_at'])
      .execute()
    await db.schema
      .createIndex('idx_problem_record_failed_at')
      .on('problem_record')
      .column('failed_at')
      .execute()

    // Errors an admin has said never to alert on.
    await db.schema
      .createTable('ignored_error')
      .addColumn('error', 'varchar(255)', (col) => col.primaryKey())
      .addColumn('created_at', 'datetime', (col) => col.notNull())
      .execute()

    // At most one row, id 1. The defaults live in code.
    await db.schema
      .createTable('ingest_settings')
      .addColumn('id', 'integer', (col) => col.primaryKey())
      .addColumn('lag_alert_minutes', 'integer', (col) => col.notNull())
      .addColumn('alert_accounts', 'integer', (col) => col.notNull())
      .addColumn('stop_accounts', 'integer', (col) => col.notNull())
      .execute()

    await db.schema
      .alterTable('sub_state')
      .addColumn('last_error', 'varchar(1023)')
      .execute()
  },
}
