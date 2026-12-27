import { createTool } from '@mastra/core/tools'
import { PusharyApiError, type CreateDecision } from '@pushary/server'
import { z } from 'zod'
import { AGENT_STOPPED, isStopped } from './stopped'
import { deterministicKey, type PusharyMastraConfig } from './core'
import { pusharyClient } from './client'
import { createReviewDecision, hasMedia, type PusharyReviewDelivery } from './decision'
import { deriveParameters, renderApprovalQuestion } from '@pushary/server/adapters'
import type { ApprovableAgent, SuspendedAgentRun, SuspendedToolCall } from './approval'
import {
  answerPusharyQuestion,
  fingerprintPusharyAction,
  pusharyAnswerSchema,
  pusharyQuestionSchema,
  type PusharyAnswer,
  type PusharyQuestion,
} from './questions'

const id = z.string().refine((value) => value.trim().length > 0, 'Pushary: an identifier cannot be blank.')
const externalIdSchema = id.refine((value) => value.length <= 256, 'Pushary: externalId must be at most 256 UTF-16 code units.')
const suspendedOutput = z.object({ finishReason: z.literal('suspended') })
const reviewBindingSchema = z.object({
  version: z.literal(1),
  agentId: id,
  runId: id,
  toolCallId: id,
  toolName: id,
  externalId: externalIdSchema,
  actionVersion: id,
  inputHash: id,
  subjectHash: id,
  kind: z.enum(['approval', 'question']),
  question: pusharyQuestionSchema,
  threadId: id.optional(),
  resourceId: id.optional(),
})

const reviewContextSchema = reviewBindingSchema.omit({ question: true }).extend({ questionHash: id })
const contextSchema = z.string().max(2000, 'Pushary: review binding exceeds the decision context limit.')

const approverSchema = z.object({ externalId: externalIdSchema, decisionId: id })

export const pusharyAgentReviewSchema = reviewBindingSchema.extend({
  decisionId: id,
  correlationId: id,
  approvers: z.array(approverSchema).optional(),
  state: z.enum(['pending', 'resuming', 'completed', 'stale', 'uncertain']),
})

export type PusharyAgentReview = z.infer<typeof pusharyAgentReviewSchema>
export type PusharyApprover = z.infer<typeof approverSchema>

export const mergeApprovers = (...lists: readonly (readonly PusharyApprover[])[]): PusharyApprover[] =>
  [...new Map(lists.flat().map((approver) => [approver.decisionId, approver])).values()]
    .sort((left, right) => left.decisionId < right.decisionId ? -1 : 1)

export type PusharyAgentReviewBinding = z.infer<typeof reviewBindingSchema>

export interface PusharyAgentReviewStore {
  save(review: PusharyAgentReview): Promise<void>
  get(decisionId: string): Promise<PusharyAgentReview | null>
  claim(decisionId: string, runId: string): Promise<'claimed' | 'busy' | 'settled'>
  finish(decisionId: string, state: 'pending' | 'completed' | 'stale' | 'uncertain', reason?: string): Promise<void>
  /** Every review saved for one tool call. Needed for several approvers. */
  listForCall?(runId: string, toolCallId: string): Promise<readonly PusharyAgentReview[]>
  /** Move a pending review to stale in one step. Do nothing when it is no longer pending. Needed for several approvers. */
  supersede?(decisionId: string, reason: string): Promise<void>
  /** Pending reviews ordered by decision ID, starting after `after`. Needed to check for missed answers. */
  listPending?(page: { readonly after?: string; readonly limit: number }): Promise<readonly PusharyAgentReview[]>
}

/** A store that supports several approvers and the check for missed answers. */
export type PusharyCompleteReviewStore = Required<PusharyAgentReviewStore>

export interface ResumablePusharyAgent<TOutput = unknown> extends ApprovableAgent<TOutput> {
  resumeGenerate(data: { decisionId: string; withdrawn?: true }, options: { runId: string; toolCallId: string }): Promise<TOutput>
}

const questionSuspensionSchema = z.object({
  pushary: z.literal('question'),
  externalId: externalIdSchema,
  request: pusharyQuestionSchema,
})

const decisionSchema = z.object({
  decisionId: id,
  status: z.enum(['pending', 'answered', 'expired', 'cancelled']),
  type: z.enum(['confirm', 'select', 'input']),
  value: z.string().nullable(),
  externalId: externalIdSchema.nullable(),
  question: z.string(),
  options: z.array(z.string()).nullable(),
  context: contextSchema,
})

const bindingContext = (binding: PusharyAgentReviewBinding): string => {
  const { question, ...identity } = reviewBindingSchema.parse(binding)
  return contextSchema.parse(JSON.stringify({ ...identity, questionHash: fingerprintPusharyAction(question) }))
}
const toolInput = (call: SuspendedToolCall): unknown => call.requiresApproval
  ? call.args ?? null
  : questionSuspensionSchema.parse(call.suspendPayload).request

const sameCall = (review: PusharyAgentReview, run: SuspendedAgentRun | undefined): boolean => {
  const call = run?.toolCalls.find((item) => item.toolCallId === review.toolCallId)
  if (!call || call.toolName !== review.toolName || call.requiresApproval !== (review.kind === 'approval')) return false
  if (run?.threadId !== review.threadId || run?.resourceId !== review.resourceId) return false
  if (!call.requiresApproval && questionSuspensionSchema.parse(call.suspendPayload).externalId !== review.externalId) return false
  return fingerprintPusharyAction(toolInput(call)) === review.inputHash
}

const verifyDecision = (value: unknown, review: PusharyAgentReviewBinding & { decisionId: string }) => {
  const decision = decisionSchema.parse(value)
  if (decision.decisionId !== review.decisionId || (decision.externalId !== null && decision.externalId !== review.externalId) ||
    decision.type !== review.question.type || decision.question !== review.question.question ||
    fingerprintPusharyAction(decision.options ?? []) !== fingerprintPusharyAction(review.question.options ?? []) ||
    decision.context !== bindingContext(review)) {
    throw new Error('Pushary: decision does not match the saved customer and action binding.')
  }
  return decision
}

export const createPusharyDeferredAskTool = (
  config: PusharyMastraConfig,
  opts: { externalId: string; id?: string; description?: string },
) => createTool({
  id: opts.id ?? 'ask-human',
  description: opts.description ?? 'Ask this customer yes/no, a choice, or a written answer in the Pushary mobile app. Pauses until they answer.',
  inputSchema: pusharyQuestionSchema,
  suspendSchema: questionSuspensionSchema,
  resumeSchema: z.object({ decisionId: id, withdrawn: z.literal(true).optional() }),
  outputSchema: pusharyAnswerSchema,
  execute: async (request, context) => {
    const agent = context?.agent
    if (!agent) throw new Error('Pushary: the deferred question tool must run inside a Mastra agent.')
    if (!agent.resumeData) {
      return await agent.suspend({ pushary: 'question', externalId: externalIdSchema.parse(opts.externalId), request })
    }
    const decision = decisionSchema.parse(await pusharyClient(config).decisions.get(agent.resumeData.decisionId))
    const binding = reviewContextSchema.parse(JSON.parse(decision.context))
    const runtime = z.object({ runId: id.optional() }).parse(agent)
    if (binding.kind !== 'question' || binding.agentId !== agent.agentId || binding.toolCallId !== agent.toolCallId ||
      binding.externalId !== opts.externalId || (runtime.runId !== undefined && binding.runId !== runtime.runId) || binding.threadId !== agent.threadId || binding.resourceId !== agent.resourceId ||
      binding.inputHash !== fingerprintPusharyAction(request) || binding.questionHash !== fingerprintPusharyAction(request)) {
      throw new Error('Pushary: resumed question does not match this customer and tool call.')
    }
    if (agent.resumeData.withdrawn) return answerPusharyQuestion(request, 'cancelled', null)
    const verified = verifyDecision(decision, { ...binding, question: request, decisionId: agent.resumeData.decisionId })
    if (verified.status === 'pending') throw new Error('Pushary: the customer has not answered yet.')
    return answerPusharyQuestion(request, verified.status, verified.value)
  },
})

export interface PusharyAgentReviewTarget extends PusharyReviewDelivery {
  readonly agent: ApprovableAgent
  readonly agentId: string
  readonly runId: string
  readonly toolCallId: string
  readonly externalId: string
  readonly actionVersion: string
  readonly store: PusharyAgentReviewStore
  readonly callbackUrl?: string
  readonly question?: string
  readonly subject?: Pick<CreateDecision, 'parameters' | 'presentation' | 'toolTarget' | 'actor' | 'environment'>
  readonly expiresInSeconds?: number
  readonly requireReachable?: boolean
}

export const createAgentReview = async (
  config: PusharyMastraConfig,
  target: PusharyAgentReviewTarget,
): Promise<PusharyAgentReview> => {
  const run = (await target.agent.listSuspendedRuns()).runs.find((item) => item.runId === target.runId)
  const toolCall = run?.toolCalls.find((item) => item.toolCallId === target.toolCallId)
  if (!run || !toolCall?.toolName) throw new Error('Pushary: the exact agent tool call is not suspended.')
  const suspension = toolCall.requiresApproval ? null : questionSuspensionSchema.parse(toolCall.suspendPayload)
  if (suspension && suspension.externalId !== target.externalId) throw new Error('Pushary: question customer does not match.')
  const question: PusharyQuestion = suspension?.request ?? {
    type: 'confirm',
    question: target.question ?? renderApprovalQuestion(toolCall.toolName, toolCall.args),
  }
  const subject = { ...target.subject, parameters: target.subject?.parameters ?? deriveParameters(toolCall.args) }
  const media = { images: target.images, video: target.video }
  const binding = reviewBindingSchema.parse({
    version: 1,
    agentId: target.agentId,
    runId: run.runId,
    toolCallId: target.toolCallId,
    toolName: toolCall.toolName,
    externalId: target.externalId,
    actionVersion: target.actionVersion,
    kind: toolCall.requiresApproval ? 'approval' : 'question',
    inputHash: fingerprintPusharyAction(toolInput(toolCall)),
    subjectHash: fingerprintPusharyAction(hasMedia(media) ? { ...subject, ...media } : subject),
    question,
    threadId: run.threadId,
    resourceId: run.resourceId,
  })
  const context = bindingContext(binding)
  const created = await createReviewDecision(config, {
    ...question,
    ...subject,
    ...media,
    audience: target.audience,
    remind: target.remind,
    escalate: target.escalate,
    sandboxOutcome: target.sandboxOutcome,
    externalId: binding.externalId,
    toolName: binding.toolName,
    context,
    idempotencyKey: deterministicKey([context]),
    callbackUrl: target.callbackUrl,
    expiresInSeconds: target.expiresInSeconds,
    requireReachable: target.requireReachable,
  })
  if (isStopped(created)) throw new Error(`Pushary: no review was opened. ${AGENT_STOPPED}`)
  return pusharyAgentReviewSchema.parse({
    ...binding,
    decisionId: created.decisionId,
    correlationId: created.decisionId,
    state: 'pending',
  })
}

export const openPusharyAgentReview = async (
  config: PusharyMastraConfig,
  target: PusharyAgentReviewTarget,
): Promise<PusharyAgentReview> => {
  const review = await createAgentReview(config, target)
  await target.store.save(review)
  return review
}

export interface ClosedPusharyReview {
  readonly decisionId: string
  readonly externalId: string
  /** False when the question could not be closed. It is tried again by the next check for missed answers. */
  readonly closed: boolean
  readonly reason?: string
}

export type PusharyAgentResumeOutcome<TOutput> =
  | {
      status: 'resumed'
      review: PusharyAgentReview
      /** Who decided is `review.externalId`. `answer.status` tells a "no" from a question nobody answered. */
      answer: PusharyAnswer
      output: TOutput
      pending: readonly SuspendedAgentRun[]
      discoveryError?: string
      /** Questions to other approvers of the same call, closed because this answer came first. */
      closed?: readonly ClosedPusharyReview[]
    }
  | { status: 'uncertain'; reason?: string; output?: TOutput; persistenceError?: string }
  | { status: 'pending' | 'busy' | 'duplicate' | 'unknown' | 'stale'; reason?: string }

export interface PusharyAgentResumeTarget<TOutput> {
  readonly agent: ResumablePusharyAgent<TOutput>
  readonly agentId: string
  readonly externalId: string
  readonly decisionId: string
  readonly store: PusharyAgentReviewStore
  readonly currentActionVersion: (review: PusharyAgentReview) => Promise<string>
}

type SavedReviewTarget = Pick<PusharyAgentResumeTarget<unknown>, 'agentId' | 'externalId' | 'decisionId' | 'store'>

type OpenedReview =
  | { readonly open: true; readonly review: PusharyAgentReview }
  | { readonly open: false; readonly status: 'unknown' | 'duplicate' | 'uncertain' | 'stale' | 'busy' }

type SettledCall<TOutput> =
  | { status: 'stale' }
  | { status: 'uncertain'; reason: string; output?: TOutput; persistenceError?: string }
  | { status: 'resumed'; review: PusharyAgentReview; output: TOutput; pending: readonly SuspendedAgentRun[]; discoveryError?: string }

const ANSWERED_BY_ANOTHER_APPROVER = 'Another approver answered first.'
const ASKED_MEANWHILE = 'Another approver was asked while this answer was applied.'
const STILL_OPEN = 'Pushary could not close the question.'
const CLOSED_STATUSES: ReadonlySet<string> = new Set(['answered', 'expired', 'cancelled'])
const NOT_FOUND = 404
const MAX_RESTARTS = 20
const CALL_CHANGED = 'The call or business action changed before resumption.'
const WITHDRAWN = 'The request was withdrawn.'

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

const readSavedReview = async (target: SavedReviewTarget): Promise<OpenedReview> => {
  const saved = await target.store.get(id.parse(target.decisionId))
  if (!saved) return { open: false, status: 'unknown' }
  const review = pusharyAgentReviewSchema.parse(saved)
  if (review.agentId !== target.agentId || review.externalId !== target.externalId || review.decisionId !== target.decisionId) {
    throw new Error('Pushary: review belongs to a different customer or agent.')
  }
  switch (review.state) {
    case 'completed': return { open: false, status: 'duplicate' }
    case 'resuming': return { open: false, status: 'busy' }
    case 'uncertain':
    case 'stale': return { open: false, status: review.state }
    case 'pending': return { open: true, review }
  }
}

const otherReviewsOfCall = async (store: PusharyAgentReviewStore, review: PusharyAgentReview): Promise<readonly PusharyAgentReview[]> =>
  (await store.listForCall?.(review.runId, review.toolCallId) ?? []).filter((other) => other.decisionId !== review.decisionId)

const isBeingApplied = (review: PusharyAgentReview): boolean => review.state === 'resuming' || review.state === 'uncertain'

const unsavedReviewsOf = (saved: readonly PusharyAgentReview[]): readonly PusharyAgentReview[] => {
  const savedIds = new Set(saved.map(({ decisionId }) => decisionId))
  const unsaved = saved.flatMap((review) => (review.approvers ?? [])
    .filter(({ decisionId }) => !savedIds.has(decisionId))
    .map((approver): PusharyAgentReview => ({ ...review, ...approver, correlationId: approver.decisionId, state: 'pending' })))
  return [...new Map(unsaved.map((review) => [review.decisionId, review])).values()]
}

/**
 * Reviews of people who were asked but whose review is missing from the store. Each is saved again
 * if possible. It counts either way, so a failed save cannot hide a no or leave a question open.
 */
const recoverUnsavedReviews = async (
  store: PusharyAgentReviewStore,
  saved: readonly PusharyAgentReview[],
): Promise<readonly PusharyAgentReview[]> => {
  const unsaved = unsavedReviewsOf(saved)
  await Promise.allSettled(unsaved.map(async (review) => store.save(review)))
  return unsaved
}

const isPending = (review: PusharyAgentReview): boolean => review.state === 'pending'
const isCompleted = (review: PusharyAgentReview): boolean => review.state === 'completed'
const isForSameVersionAs = (review: PusharyAgentReview) => (other: PusharyAgentReview): boolean =>
  other.actionVersion === review.actionVersion

interface QuestionClosing {
  readonly review: PusharyAgentReview
  readonly result: ClosedPusharyReview
  /** Pushary confirmed that this request closed the question, so nobody answered it before. */
  readonly closedUnanswered: boolean
}

const isNotFound = (error: unknown): boolean => error instanceof PusharyApiError && error.status === NOT_FOUND

const closeQuestion = async (config: PusharyMastraConfig, review: PusharyAgentReview): Promise<QuestionClosing> => {
  const { decisionId, externalId } = review
  try {
    const { cancelled, status } = await pusharyClient(config).decisions.cancel(decisionId)
    return cancelled || CLOSED_STATUSES.has(status)
      ? { review, result: { decisionId, externalId, closed: true }, closedUnanswered: cancelled }
      : { review, result: { decisionId, externalId, closed: false, reason: STILL_OPEN }, closedUnanswered: false }
  } catch (error) {
    if (isNotFound(error)) return { review, result: { decisionId, externalId, closed: true }, closedUnanswered: true }
    return { review, result: { decisionId, externalId, closed: false, reason: messageOf(error) }, closedUnanswered: false }
  }
}

const recordAsSuperseded = async (
  store: PusharyAgentReviewStore,
  { review, result }: QuestionClosing,
  reason: string,
): Promise<ClosedPusharyReview> => {
  if (!result.closed) return result
  try {
    await store.supersede?.(review.decisionId, reason)
    return result
  } catch (error) {
    return { ...result, closed: false, reason: messageOf(error) }
  }
}

const recordAllAsSuperseded = (
  store: PusharyAgentReviewStore,
  closings: readonly QuestionClosing[],
  reason: string,
): Promise<readonly ClosedPusharyReview[]> =>
  Promise.all(closings.map((closing) => recordAsSuperseded(store, closing, reason)))

interface OtherAnswer {
  readonly review: PusharyAgentReview
  readonly status: 'waiting' | 'yes' | 'no' | 'none'
}

const readOtherAnswer = async (config: PusharyMastraConfig, review: PusharyAgentReview): Promise<OtherAnswer> => {
  try {
    const { status, value } = verifyDecision(await pusharyClient(config).decisions.get(review.decisionId), review)
    if (status === 'pending') return { review, status: 'waiting' }
    if (status !== 'answered') return { review, status: 'none' }
    return { review, status: answerPusharyQuestion(review.question, status, value).approved ? 'yes' : 'no' }
  } catch (error) {
    if (isNotFound(error)) return { review, status: 'none' }
    throw error
  }
}

type ApprovalClearance =
  | { readonly cleared: true; readonly closings: readonly QuestionClosing[] }
  | { readonly cleared: false; readonly refusedBy: PusharyAgentReview }

/**
 * Close every other question before a yes runs the action, so no recorded no can be missed. A
 * question that Pushary did not confirm as closed is read once more. Throws when someone could still
 * say no: nothing is claimed yet, so the same answer can be applied later.
 */
const clearOtherApprovers = async (config: PusharyMastraConfig, others: readonly PusharyAgentReview[]): Promise<ApprovalClearance> => {
  const closings = await Promise.all(others.map((other) => closeQuestion(config, other)))
  const unconfirmed = closings.filter(({ closedUnanswered }) => !closedUnanswered)
  const answers = await Promise.all(unconfirmed.map(({ review }) => readOtherAnswer(config, review)))
  const refusal = answers.find(({ status }) => status === 'no')
  if (refusal) return { cleared: false, refusedBy: refusal.review }
  const waiting = answers.find(({ status }) => status === 'waiting')
  if (waiting) throw new Error(`Pushary: the question to ${waiting.review.externalId} could not be closed, so nothing was approved yet.`)
  return {
    cleared: true,
    closings: closings.map((closing) => ({ ...closing, result: { decisionId: closing.review.decisionId, externalId: closing.review.externalId, closed: true } })),
  }
}

const settleClaimedCall = async <TOutput>(
  target: Pick<PusharyAgentResumeTarget<TOutput>, 'agent' | 'store'>,
  review: PusharyAgentReview,
  isCurrent: (run: SuspendedAgentRun | undefined) => Promise<boolean>,
  answerCall: (call: { runId: string; toolCallId: string }) => Promise<TOutput>,
): Promise<SettledCall<TOutput>> => {
  const scope = { threadId: review.threadId, resourceId: review.resourceId }
  let output: TOutput | undefined
  try {
    const current = (await target.agent.listSuspendedRuns(scope)).runs.find((run) => run.runId === review.runId)
    if (!await isCurrent(current)) {
      await target.store.finish(review.decisionId, 'stale', CALL_CHANGED)
      return { status: 'stale' }
    }
    output = await answerCall({ runId: review.runId, toolCallId: review.toolCallId })
    await target.store.finish(review.decisionId, 'completed')
    const completed: PusharyAgentReview = { ...review, state: 'completed' }
    try {
      const pending = (await target.agent.listSuspendedRuns(scope)).runs.filter((run) => run.runId === review.runId)
      if (suspendedOutput.safeParse(output).success && pending.length === 0) throw new Error('Mastra returned a suspension but its snapshot is not discoverable.')
      return { status: 'resumed', review: completed, output, pending }
    } catch (error) {
      return { status: 'resumed', review: completed, output, pending: [], discoveryError: messageOf(error) }
    }
  } catch (error) {
    const reason = messageOf(error)
    try {
      await target.store.finish(review.decisionId, 'uncertain', reason)
      return { status: 'uncertain', reason, output }
    } catch (persistenceError) {
      return { status: 'uncertain', reason, output, persistenceError: messageOf(persistenceError) }
    }
  }
}

export const closeSupersededReview = async (
  config: PusharyMastraConfig,
  store: PusharyAgentReviewStore,
  review: PusharyAgentReview,
): Promise<ClosedPusharyReview> => recordAsSuperseded(store, await closeQuestion(config, review), ANSWERED_BY_ANOTHER_APPROVER)

export const callIsAlreadyDecided = async (store: PusharyAgentReviewStore, review: PusharyAgentReview): Promise<boolean> =>
  (await otherReviewsOfCall(store, review)).some(isCompleted)

const someoneWasAdded = async (
  store: PusharyAgentReviewStore,
  review: PusharyAgentReview,
  known: readonly PusharyAgentReview[],
): Promise<boolean> => {
  const knownIds = new Set([review, ...known].map(({ decisionId }) => decisionId))
  const saved = await store.listForCall?.(review.runId, review.toolCallId) ?? []
  return [...saved, ...unsavedReviewsOf(saved)]
    .filter(isPending)
    .filter(isForSameVersionAs(review))
    .some(({ decisionId }) => !knownIds.has(decisionId))
}

const releaseClaim = async (store: PusharyAgentReviewStore, review: PusharyAgentReview, reason: string): Promise<void> => {
  try {
    await store.finish(review.decisionId, 'pending', reason)
  } catch (error) {
    throw new Error(`Pushary: nothing was approved, but the review is still claimed. ${reason} ${messageOf(error)}`)
  }
}

const releaseIfSomeoneWasAdded = async (
  store: PusharyAgentReviewStore,
  review: PusharyAgentReview,
  known: readonly PusharyAgentReview[],
): Promise<boolean> => {
  try {
    if (!await someoneWasAdded(store, review, known)) return false
  } catch (error) {
    await releaseClaim(store, review, messageOf(error))
    throw error
  }
  await releaseClaim(store, review, ASKED_MEANWHILE)
  return true
}

const resumeWithin = async <TOutput>(
  restarts: number,
  config: PusharyMastraConfig,
  target: PusharyAgentResumeTarget<TOutput>,
): Promise<PusharyAgentResumeOutcome<TOutput>> => {
  if (restarts === 0) throw new Error('Pushary: the people asked kept changing, so nothing was approved yet.')
  const saved = await readSavedReview(target)
  if (!saved.open) return { status: saved.status }
  const { review } = saved
  const others = await otherReviewsOfCall(target.store, review)
  if (others.some(isCompleted)) {
    const { closed, reason } = await closeSupersededReview(config, target.store, review)
    return closed ? { status: 'stale', reason: ANSWERED_BY_ANOTHER_APPROVER } : { status: 'busy', reason }
  }
  if (others.some(isBeingApplied)) return { status: 'busy' }
  const openOthers = [...others.filter(isPending), ...await recoverUnsavedReviews(target.store, [review, ...others])]
  const decision = verifyDecision(await pusharyClient(config).decisions.get(review.decisionId), review)
  if (decision.status === 'pending') return { status: 'pending' }
  const answer = answerPusharyQuestion(review.question, decision.status, decision.value)
  const sameVersion = openOthers.filter(isForSameVersionAs(review))
  if (answer.status !== 'answered') {
    const otherAnswers = await Promise.all(sameVersion.map((other) => readOtherAnswer(config, other)))
    if (otherAnswers.some(({ status }) => status !== 'none')) return { status: 'pending' }
  }
  let closings: readonly QuestionClosing[] = []
  if (answer.approved) {
    const clearance = await clearOtherApprovers(config, sameVersion)
    if (!clearance.cleared) {
      const { externalId, decisionId } = clearance.refusedBy
      if (!await target.store.get(decisionId)) await target.store.save(clearance.refusedBy)
      return resumeWithin(restarts - 1, config, { ...target, externalId, decisionId })
    }
    closings = clearance.closings
  }
  const alreadyClosed = new Set(closings.map((closing) => closing.review))
  const claimed = await target.store.claim(review.decisionId, review.runId)
  if (claimed !== 'claimed') return { status: claimed === 'busy' ? 'busy' : 'duplicate' }
  if (answer.approved && await releaseIfSomeoneWasAdded(target.store, review, [...others, ...openOthers])) {
    return resumeWithin(restarts - 1, config, target)
  }

  const settled = await settleClaimedCall(
    target,
    review,
    async (run) => sameCall(review, run) && await target.currentActionVersion(review) === review.actionVersion,
    async (call) => {
      const rest = openOthers.filter((other) => !alreadyClosed.has(other))
      closings = [...closings, ...await Promise.all(rest.map((other) => closeQuestion(config, other)))]
      if (review.kind === 'question') return target.agent.resumeGenerate({ decisionId: review.decisionId }, call)
      return answer.approved
        ? target.agent.approveToolCallGenerate(call)
        : target.agent.declineToolCallGenerate({ ...call, reason: decision.status === 'answered' ? 'The customer declined.' : `The review ${decision.status}.` })
    },
  )
  if (settled.status !== 'resumed') return settled
  if (openOthers.length === 0) return { ...settled, answer }
  return { ...settled, answer, closed: await recordAllAsSuperseded(target.store, closings, ANSWERED_BY_ANOTHER_APPROVER) }
}

export const resumePusharyAgentReview = <TOutput>(
  config: PusharyMastraConfig,
  target: PusharyAgentResumeTarget<TOutput>,
): Promise<PusharyAgentResumeOutcome<TOutput>> => resumeWithin(MAX_RESTARTS, config, target)

type WithdrawnCall<TOutput> = Omit<Extract<SettledCall<TOutput>, { status: 'resumed' }>, 'status'>

export type PusharyWithdrawOutcome<TOutput> =
  | (WithdrawnCall<TOutput> & { status: 'cleanup_pending'; closed: readonly ClosedPusharyReview[] })
  | (WithdrawnCall<TOutput> & { status: 'withdrawn' })
  | { status: 'uncertain'; reason?: string; output?: TOutput; persistenceError?: string }
  | { status: 'busy' | 'duplicate' | 'unknown' | 'stale' }

/**
 * Take a request back: close every open question about this tool call, then decline the call. A yes
 * that arrives while you withdraw does not run the action. `duplicate` means the call was already
 * decided, and `busy` means an answer is being applied right now.
 */
export const withdrawPusharyAgentReview = async <TOutput>(
  config: PusharyMastraConfig,
  target: Omit<PusharyAgentResumeTarget<TOutput>, 'currentActionVersion'> & { readonly reason?: string },
): Promise<PusharyWithdrawOutcome<TOutput>> => {
  const saved = await readSavedReview(target)
  if (!saved.open) return { status: saved.status }
  const { review } = saved
  const others = await otherReviewsOfCall(target.store, review)
  if (others.some(isCompleted)) return { status: 'duplicate' }
  if (others.some(isBeingApplied)) return { status: 'busy' }
  const openOthers = [...others.filter(isPending), ...await recoverUnsavedReviews(target.store, [review, ...others])]
  const claimed = await target.store.claim(review.decisionId, review.runId)
  if (claimed !== 'claimed') return { status: claimed === 'busy' ? 'busy' : 'duplicate' }
  const own = (await closeQuestion(config, review)).result
  if (!own.closed) {
    await target.store.finish(review.decisionId, 'pending', own.reason)
    throw new Error(`Pushary: the question could not be closed, so nothing was withdrawn. ${own.reason}`)
  }
  const closings = await Promise.all(openOthers.map((other) => closeQuestion(config, other)))
  const settled = await settleClaimedCall(
    target,
    review,
    async (run) => sameCall(review, run),
    (call) => review.kind === 'question'
      ? target.agent.resumeGenerate({ decisionId: review.decisionId, withdrawn: true }, call)
      : target.agent.declineToolCallGenerate({ ...call, reason: target.reason ?? WITHDRAWN }),
  )
  if (settled.status !== 'resumed') return settled
  const closed = await recordAllAsSuperseded(target.store, closings, WITHDRAWN)
  if (closed.some(result => !result.closed)) return { ...settled, status: 'cleanup_pending', closed }
  return { ...settled, status: 'withdrawn' }
}
