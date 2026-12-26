import { PusharyApiError } from '@pushary/server'
import type { PusharyMastraConfig } from './core'
import {
  resumePusharyAgentReview,
  type PusharyAgentResumeOutcome,
  type PusharyAgentReview,
  type PusharyCompleteReviewStore,
  type ResumablePusharyAgent,
} from './deferred'

const DEFAULT_LIMIT = 100

export interface CheckedPusharyReview<TOutput> {
  /** The review whose answer was applied. It can be another approver's, because a no comes before a yes. */
  readonly review: PusharyAgentReview
  readonly outcome: PusharyAgentResumeOutcome<TOutput> | { readonly status: 'failed'; readonly error: unknown }
}

export interface PusharyAnswerCheck<TOutput> {
  readonly checked: readonly CheckedPusharyReview<TOutput>[]
  /** Pass it as `after` to check the next reviews. Absent when every pending review was checked. */
  readonly next?: string
}

/**
 * Read every pending review from Pushary and resume the runs that have an answer or whose question
 * expired. Run it on a schedule: Pushary calls back only when a person answers, and a callback can
 * be missed. A failure on one review does not stop the others.
 */
export const checkPusharyAgentReviews = async <TOutput>(
  config: PusharyMastraConfig,
  target: {
    readonly store: PusharyCompleteReviewStore
    readonly agentFor: (review: PusharyAgentReview) => ResumablePusharyAgent<TOutput>
    readonly currentActionVersion: (review: PusharyAgentReview) => Promise<string>
    readonly after?: string
    readonly limit?: number
  },
): Promise<PusharyAnswerCheck<TOutput>> => {
  const limit = target.limit ?? DEFAULT_LIMIT
  if (!Number.isInteger(limit) || limit < 1) throw new Error('Pushary: limit must be a whole number of at least 1.')
  const reviews = await target.store.listPending({ after: target.after, limit })
  const checked: CheckedPusharyReview<TOutput>[] = []
  let lastChecked = target.after ?? ''
  for (const review of reviews) {
    try {
      const outcome = await resumePusharyAgentReview(config, {
        agent: target.agentFor(review),
        agentId: review.agentId,
        externalId: review.externalId,
        decisionId: review.decisionId,
        store: target.store,
        currentActionVersion: target.currentActionVersion,
      })
      checked.push({ review: outcome.status === 'resumed' ? outcome.review : review, outcome })
    } catch (error) {
      if (error instanceof PusharyApiError && error.isRateLimited) {
        return { checked, next: lastChecked }
      }
      checked.push({ review, outcome: { status: 'failed', error } })
    }
    lastChecked = review.decisionId
  }
  const last = reviews.at(-1)
  return reviews.length === limit && last ? { checked, next: last.decisionId } : { checked }
}
