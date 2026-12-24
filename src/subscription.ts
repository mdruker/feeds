import { FirehoseSubscriptionBase, OperationsByType } from './util/subscription'
import { isLink } from './lexicon/types/app/bsky/richtext/facet'
import { isMain as isExternalEmbed } from './lexicon/types/app/bsky/embed/external'
import { isMain as isRecordEmbed } from './lexicon/types/app/bsky/embed/record'
import { isMain as isRecordWithMediaEmbed } from './lexicon/types/app/bsky/embed/recordWithMedia'
import { Record as PostRecord } from './lexicon/types/app/bsky/feed/post'
import { ids } from './lexicon/lexicons'
import { Database } from './db/database'
import { Post, Repost } from './db/schema'
import { PostProperties } from './util/properties'
import { AtUri } from '@atproto/syntax'
import { debugLog } from './lib/env'
import { sql } from 'kysely'

const ARCHIVED_POST_CUTOFF_HOURS = 24*7

export class FirehoseSubscription extends FirehoseSubscriptionBase {
  async handleOps(ops: OperationsByType, db: Database) {
    const batchProcessDate = new Date()
    // One at a time: they share a transaction, and if one failed the other could
    // still be running queries after the rollback.
    await this.handleMain(ops, batchProcessDate, db)
    await this.handleReposts(ops, batchProcessDate, db)
  }

  async handleMain(ops: OperationsByType, batchProcessDate: Date, db: Database) {
    let t0 = performance.now()

    let identityUpdateDids = ops.identityEvents
      .filter(x => x.handle)
      .map(x => x.did)

    if (identityUpdateDids.length > 0) {
      let res = await db
        .selectFrom('profile')
        .select('did')
        .where('did', 'in', identityUpdateDids)
        .execute()

      let knownProfileDids = res.map(x => x.did)

      const profileUpdatedDids = new Set<string>()
      const profileUpdates = ops.identityEvents
        .filter(x => knownProfileDids.includes(x.did))
        .filter(x => {
          if (profileUpdatedDids.has(x.did)) {
            return false
          }
          profileUpdatedDids.add(x.did)
          return true
        })

        .map(update => ({
          did: update.did,
          handle: update.handle,
          updated_at: batchProcessDate
        }))

      if (profileUpdates.length > 0) {
        await db
          .insertInto('profile')
          .values(profileUpdates)
          .onDuplicateKeyUpdate({
            handle: sql`VALUES(handle)`,
            updated_at: sql`VALUES(updated_at)`
          })
          .execute()
      }
    }

    let actorResult = await db
      .selectFrom('actor')
      .select('did')
      .execute()
    let actors = new Set(actorResult.map(x => x.did))

    // Create new follow relationships we don't know about.
    const followsToCreate = ops.follows.creates
      .filter((x) => actors.has(x.author) && asString(x.record.subject))
      .map((followCreate) => {
        return {
          uri: followCreate.uri,
          source_did: followCreate.author,
          target_did: followCreate.record.subject,
          created_at: batchProcessDate,
          actor_score: 0
        }
      })
    if (followsToCreate.length > 0) {
      await db
        .insertInto('follow')
        .values(followsToCreate)
        .ignore()
        .execute()
    }

    // Reflect follow relationship deletions.
    const followsToDelete = ops.follows.deletes
      .map((followDelete) => followDelete.uri)
    let followsDeleted = 0
    if (followsToDelete.length > 0) {
      // The full entries we're going to delete.
      let followDeleteResults = await db
        .selectFrom('follow')
        .selectAll()
        .where('uri', 'in', followsToDelete)
        .execute()

      // Now we can delete them.
      await db
        .deleteFrom('follow')
        .where('uri', 'in', followsToDelete)
        .execute()

      followsDeleted = followDeleteResults.length
    }

    // We don't want backdated posts in our feeds.
    let archivedPostCutoff = new Date()
    archivedPostCutoff.setHours(archivedPostCutoff.getHours() - ARCHIVED_POST_CUTOFF_HOURS)

    // This is where we'd filter by known follows, if we wanted to.

    let postUrisToCreateOrUpdate: Set<string> = new Set()

    let postsToCreate = ops.posts.creates
      .filter(create => new Date(create.record.createdAt) > archivedPostCutoff)
      .filter(create => {
        if (postUrisToCreateOrUpdate.has(create.uri)) {
          console.log('double create uri')
          return false
        } else {
          return true
        }
      })
      .map((create) => {
        let createdAt = new Date(create.record.createdAt)
        if (batchProcessDate < createdAt) {
          // Future-dated posts shouldn't go to the top of the feed.
          createdAt = batchProcessDate
        }

        let properties: PostProperties = {
          has_link:
            hasLinkFacet(create.record.facets)
            || isExternalEmbed(create.record.embed)
            || undefined
        }

        const replyParentUri = asString(create.record.reply?.parent?.uri)
        const replyRootUri = asString(create.record.reply?.root?.uri)

        let newVar: Post = {
          uri: create.uri,
          cid: create.cid,
          author_did: create.author,
          reply_parent_uri: replyParentUri,
          reply_parent_did: hostnameFromUri(replyParentUri),
          reply_root_uri: replyRootUri,
          reply_root_did: hostnameFromUri(replyRootUri),
          indexed_at: createdAt,
          engagement_count: 0,
          properties: JSON.stringify(properties),
        }
        postUrisToCreateOrUpdate.add(create.uri)

        return newVar
      })

    if (postsToCreate.length > 0) {
      await db
        .insertInto('post')
        .values(postsToCreate)
        .ignore()
        .execute()
    }

    debugLog(`Inserted new posts in db at ${Math.round(performance.now() - t0)}`)

    let postsToUpdateReplyCounts = ops.posts.creates
      .map((x) => asString(x.record.reply?.parent?.uri))
      .filter((x) => x != null)
    let postsToLike = ops.likes.creates
      .map((x) => asString(x.record.subject?.uri))
      .filter((x) => x != null)
    let postsToRepost = ops.reposts.creates
      .map((x) => asString(x.record.subject?.uri))
      .filter((x) => x != null)
    let postsToQuote = ops.posts.creates
      .map((x) => quotedPostUri(x.record.embed))
      .filter((x) => x != null)

    // Calculate engagement count increments
    let postsToUpdateEngagement = postsToUpdateReplyCounts.concat(postsToLike, postsToRepost, postsToQuote)

    if (postsToUpdateEngagement.length > 0) {
      // Count how many times each post URI appears in engagement events
      let engagementCounts = new Map<string, number>()

      for (let postUri of postsToUpdateEngagement) {
        engagementCounts.set(postUri, (engagementCounts.get(postUri) || 0) + 1)
      }

      const engagementsByCount = engagementCounts.entries().reduce((acc, item) => {
        if (!acc.has(item[1])) {
          acc.set(item[1], []);
        }
        acc.get(item[1])!.push(item[0]);
        return acc;
      }, new Map<number, string[]>());

      for (let [count, uris] of engagementsByCount.entries()) {
        await db
          .updateTable('post')
          .set({
            engagement_count: sql`engagement_count + ${count}`,
          })
          .where('uri', 'in', uris)
          .execute()
      }
    }

    debugLog(`Updated engagement counts in db at ${Math.round(performance.now() - t0)}`)

    let postsToDelete = ops.posts.deletes
      .map((x) => x.uri)
    if (postsToDelete.length > 0) {
      await db
        .deleteFrom('post')
        .where('uri', 'in', postsToDelete)
        .execute()
    }

    console.log(`Processed ${ops.posts.creates.length} posts created, ${postsToDelete.length} post deletes, etc. in ${Math.round(performance.now() - t0)} ms`)
  }

  async handleReposts(ops: OperationsByType, batchProcessDate: Date, db: Database) {
    let t0 = performance.now()

    // We don't want backdated posts in our feeds.
    let archivedPostCutoff = new Date()
    archivedPostCutoff.setHours(archivedPostCutoff.getHours() - ARCHIVED_POST_CUTOFF_HOURS)

    // Handle repost creates
    const repostsToCreate = ops.reposts.creates
      .filter(create => asString(create.record.subject?.uri))
      .filter(create => new Date(create.record.createdAt) > archivedPostCutoff)
      .map((create) => {
        let createdAt = new Date(create.record.createdAt)
        if (batchProcessDate < createdAt) {
          // Future-dated records shouldn't go to the top of the feed.
          createdAt = batchProcessDate
        }

        const newVar: Repost = {
          uri: create.uri,
          cid: create.cid,
          author_did: create.author,
          post_uri: create.record.subject.uri,
          indexed_at: createdAt,
        }
        return newVar
      })

    if (repostsToCreate.length > 0) {
      await db
        .insertInto('repost')
        .values(repostsToCreate)
        .ignore()
        .execute()
    }

    // Handle repost deletes
    const repostsToDelete = ops.reposts.deletes.map((x) => x.uri)
    if (repostsToDelete.length > 0) {
      await db
        .deleteFrom('repost')
        .where('uri', 'in', repostsToDelete)
        .execute()
    }

    debugLog(`Processed ${repostsToCreate.length} repost creates, ${repostsToDelete.length} repost deletes in ${Math.round(performance.now() - t0)}`)
  }
}

// Records aren't validated upstream, so any field can be missing or the wrong
// type, whatever its TypeScript type says.
function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function hasLinkFacet(facets: PostRecord['facets']): boolean {
  return Array.isArray(facets) && facets.some((facet) =>
    Array.isArray(facet?.features) && facet.features.some((feature) => isLink(feature)))
}

// Record embeds can also quote lists, feeds, and starter packs.
export function quotedPostUri(embed: PostRecord['embed']): string | undefined {
  const uri = asString(
    isRecordEmbed(embed) ? embed.record?.uri
      : isRecordWithMediaEmbed(embed) ? embed.record?.record?.uri
      : undefined)
  return uri?.includes(`/${ids.AppBskyFeedPost}/`) ? uri : undefined
}

function hostnameFromUri(uri: string | undefined): string | undefined {
  if (!uri) return undefined

  try {
    return new AtUri(uri).host
  } catch (err) {}

  return undefined
}
