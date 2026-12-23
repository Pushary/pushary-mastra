import { z } from 'zod'
import { pusharyClient } from './client'
import type { PusharyMastraConfig } from './core'

const recordedDecisionSchema = z.object({
  decisionId: z.string(),
  status: z.enum(['pending', 'answered', 'expired', 'cancelled']),
  value: z.string().nullable(),
})

export type RecordedAnswer =
  | { readonly outcome: 'settled'; readonly status: 'answered' | 'expired' | 'cancelled'; readonly value: string | null }
  | { readonly outcome: 'waiting'; readonly waitingFor: 'answer' | 'pushary'; readonly reason: string }

type FetchedDecision = { readonly found: true; readonly decision: unknown } | { readonly found: false; readonly reason: string }

const fetchDecision = async (config: PusharyMastraConfig, decisionId: string): Promise<FetchedDecision> => {
  try {
    return { found: true, decision: await pusharyClient(config).decisions.get(decisionId) }
  } catch (error) {
    return { found: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

export const readRecordedAnswer = async (config: PusharyMastraConfig, decisionId: string): Promise<RecordedAnswer> => {
  const fetched = await fetchDecision(config, decisionId)
  if (!fetched.found) return { outcome: 'waiting', waitingFor: 'pushary', reason: fetched.reason }
  const { status, value, decisionId: returnedId } = recordedDecisionSchema.parse(fetched.decision)
  if (returnedId !== decisionId) throw new Error('Pushary: the returned decision is not the one this step opened.')
  if (status === 'pending') return { outcome: 'waiting', waitingFor: 'answer', reason: 'Nobody has answered this decision yet.' }
  return { outcome: 'settled', status, value }
}
