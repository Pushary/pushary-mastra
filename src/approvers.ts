import type { PusharyMastraConfig } from './core'
import {
  callIsAlreadyDecided,
  closeSupersededReview,
  createAgentReview,
  mergeApprovers,
  type PusharyAgentReview,
  type PusharyAgentReviewTarget,
  type PusharyApprover,
  type PusharyCompleteReviewStore,
} from './deferred'
import { fingerprintPusharyAction } from './questions'

const MAX_APPROVERS = 10
const NO_ONE: PusharyApprover = { externalId: '', decisionId: '' }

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

const approverOf = ({ externalId, decisionId }: PusharyAgentReview): PusharyApprover => ({ externalId, decisionId })

const requestOf = (review: PusharyAgentReview): string =>
  fingerprintPusharyAction({ ...review, ...NO_ONE, correlationId: '', approvers: [], state: 'pending' })

const isSameRequestAs = (review: PusharyAgentReview) => (other: PusharyAgentReview): boolean => requestOf(other) === requestOf(review)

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
  const saveWith = async (review: PusharyAgentReview, asked: readonly PusharyApprover[]): Promise<PusharyAgentReview> => {
    const member = { ...review, approvers: [...asked] }
    await target.store.save(member)
    return member
  }
  const savedBefore = await target.store.listForCall(target.runId, target.toolCallId)
  const waitingBefore = savedBefore.filter(({ state, actionVersion }) => state === 'pending' && actionVersion === target.actionVersion)
  const openedBesideOtherRequest: PusharyAgentReview[] = []
  const openFor = (externalId: string) => attemptReview(externalId, async () => {
    const review = await createAgentReview(config, { ...target, externalId })
    const waitingForSameRequest = waitingBefore.filter(isSameRequestAs(review))
    const joinsOtherRequest = waitingForSameRequest.length === 0 && waitingBefore.length > 0
    if (joinsOtherRequest) openedBesideOtherRequest.push(review)
    const alreadyVisible = joinsOtherRequest ? openedBesideOtherRequest : waitingForSameRequest
    const asked = [...alreadyVisible, review].map(approverOf)
    await Promise.allSettled(alreadyVisible.map((visible) => saveWith(visible, mergeApprovers(visible.approvers ?? [], asked))))
    return review
  })
  const attempts = await Promise.all(approvers.map(openFor))
  const created = attempts.flatMap(attempt => attempt.opened ? [attempt.review] : [])
  const asked = mergeApprovers(
    savedBefore.filter((saved) => created.some(isSameRequestAs(saved))).flatMap((saved) => [approverOf(saved), ...saved.approvers ?? []]),
    created.map(approverOf),
  )
  const saveMember = (review: PusharyAgentReview) => attemptReview(review.externalId, () => saveWith(review, asked))
  const saved = await Promise.all(created.map(saveMember))
  const reviews = saved.flatMap(attempt => attempt.opened ? [attempt.review] : [])
  const notAsked = [...attempts, ...saved].flatMap(attempt => attempt.opened ? [] : [attempt.failure])
  if (reviews.length === 0) throw notAsked[0].error
  for (const review of reviews) {
    if (await callIsAlreadyDecided(target.store, review)) await closeSupersededReview(config, target.store, review)
  }
  return { reviews, notAsked }
}
