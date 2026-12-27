import type { PusharyMastraConfig } from './core'
import {
  callIsAlreadyDecided,
  closeSupersededReview,
  createAgentReview,
  type PusharyAgentReview,
  type PusharyAgentReviewTarget,
  type PusharyCompleteReviewStore,
} from './deferred'

const MAX_APPROVERS = 10

export interface UnopenedPusharyReview {
  readonly externalId: string
  readonly error: unknown
}

export interface OpenedPusharyReviews {
  readonly reviews: readonly PusharyAgentReview[]
  /** People who could not be asked, for example because they have no connected phone. */
  readonly notAsked: readonly UnopenedPusharyReview[]
}

type OpenAttempt =
  | { readonly opened: true; readonly review: PusharyAgentReview }
  | { readonly opened: false; readonly failure: UnopenedPusharyReview }

const attemptReview = async (externalId: string, operation: () => Promise<PusharyAgentReview>): Promise<OpenAttempt> => {
  try {
    return { opened: true, review: await operation() }
  } catch (error) {
    return { opened: false, failure: { externalId, error } }
  }
}

/**
 * Ask several people about the same protected tool call. The first answer, yes or no, decides, and
 * the other questions are closed. If one person's question expires, the others can still answer.
 */
export const openPusharyAgentReviews = async (
  config: PusharyMastraConfig,
  { externalIds, ...target }: Omit<PusharyAgentReviewTarget, 'externalId' | 'store'> & {
    readonly externalIds: readonly string[]
    readonly store: PusharyCompleteReviewStore
  },
): Promise<OpenedPusharyReviews> => {
  const approvers = [...new Set(externalIds)]
  if (approvers.length === 0 || approvers.length > MAX_APPROVERS) {
    throw new Error(`Pushary: name between 1 and ${MAX_APPROVERS} approvers.`)
  }
  const openFor = (externalId: string) =>
    attemptReview(externalId, () => createAgentReview(config, { ...target, externalId }))
  const attempts = await Promise.all(approvers.map(openFor))
  const created = attempts.flatMap(attempt => attempt.opened ? [attempt.review] : [])
  const groupDecisionIds = created.map(review => review.decisionId).sort()
  const saveMember = (review: PusharyAgentReview) => attemptReview(review.externalId, async () => {
    const member = { ...review, groupDecisionIds }
    await target.store.save(member)
    return member
  })
  const saved = await Promise.all(created.map(saveMember))
  const reviews = saved.flatMap(attempt => attempt.opened ? [attempt.review] : [])
  const notAsked = [...attempts, ...saved].flatMap(attempt => attempt.opened ? [] : [attempt.failure])
  if (reviews.length === 0) throw notAsked[0].error
  for (const review of reviews) {
    if (await callIsAlreadyDecided(target.store, review)) await closeSupersededReview(config, target.store, review)
  }
  return { reviews, notAsked }
}
