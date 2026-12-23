import { PusharyApiError } from '@pushary/server'
import { z } from 'zod'
import { pusharyClient } from './client'
import type { PusharyMastraConfig } from './core'

const recordedDecisionSchema = z.object({
  decisionId: z.string(),
  status: z.enum(['pending', 'answered', 'expired', 'cancelled']),
  value: z.string().nullable(),
})

const NOBODY_ANSWERED = 'Nobody has answered this decision yet.'
const UNREADABLE_REPLY = 'Pushary sent a reply this version of @pushary/mastra cannot read.'

interface FailedRead {
  readonly waitingFor: 'pushary'
  readonly reason: string
  readonly retryable: boolean
  readonly httpStatus?: number
}

export type WaitingAnswer = { readonly waitingFor: 'answer'; readonly reason: string } | FailedRead

export type RecordedAnswer =
  | { readonly outcome: 'settled'; readonly status: 'answered' | 'expired' | 'cancelled'; readonly value: string | null }
  | { readonly outcome: 'waiting'; readonly waiting: WaitingAnswer }

type FetchedDecision =
  | { readonly found: true; readonly decision: unknown }
  | { readonly found: false; readonly failure: FailedRead }

const HTTP_REQUEST_TIMEOUT = 408

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

const isRetryable = (error: PusharyApiError): boolean =>
  error.isRateLimited || error.isServerError || error.status === HTTP_REQUEST_TIMEOUT

const unusableConfig = (error: unknown): FailedRead => ({ waitingFor: 'pushary', reason: messageOf(error), retryable: false })

const failedReadOf = (error: unknown): FailedRead => error instanceof PusharyApiError
  ? { waitingFor: 'pushary', reason: error.message, retryable: isRetryable(error), httpStatus: error.status }
  : { waitingFor: 'pushary', reason: messageOf(error), retryable: true }

type OpenedClient =
  | { readonly ready: true; readonly client: ReturnType<typeof pusharyClient> }
  | { readonly ready: false; readonly failure: FailedRead }

const openClient = (config: PusharyMastraConfig): OpenedClient => {
  try {
    return { ready: true, client: pusharyClient(config) }
  } catch (error) {
    return { ready: false, failure: unusableConfig(error) }
  }
}

const fetchDecision = async (config: PusharyMastraConfig, decisionId: string): Promise<FetchedDecision> => {
  const opened = openClient(config)
  if (!opened.ready) return { found: false, failure: opened.failure }
  try {
    return { found: true, decision: await opened.client.decisions.get(decisionId) }
  } catch (error) {
    return { found: false, failure: failedReadOf(error) }
  }
}

export const readRecordedAnswer = async (config: PusharyMastraConfig, decisionId: string): Promise<RecordedAnswer> => {
  const fetched = await fetchDecision(config, decisionId)
  if (!fetched.found) return { outcome: 'waiting', waiting: fetched.failure }
  const parsed = recordedDecisionSchema.safeParse(fetched.decision)
  if (!parsed.success) return { outcome: 'waiting', waiting: { waitingFor: 'pushary', reason: UNREADABLE_REPLY, retryable: true } }
  const { status, value, decisionId: returnedId } = parsed.data
  if (returnedId !== decisionId) throw new Error('Pushary: the returned decision is not the one this step opened.')
  if (status === 'pending') return { outcome: 'waiting', waiting: { waitingFor: 'answer', reason: NOBODY_ANSWERED } }
  return { outcome: 'settled', status, value }
}
