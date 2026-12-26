import type { CreateDecision, DecisionMediaReference, DecisionResult } from '@pushary/server'
import { pusharyClient } from './client'
import { requirePusharyExternalId, type PusharyMastraConfig } from './core'

/** How a question looks and who it is for. Set it from trusted code, never from model output. */
export type PusharyReviewDelivery = Pick<CreateDecision, 'audience' | 'images' | 'video' | 'remind' | 'escalate' | 'sandboxOutcome'>

export type PusharyReviewMedia = Pick<PusharyReviewDelivery, 'images' | 'video'>

export interface ReviewDecisionInput extends Omit<CreateDecision, 'wait' | 'timeoutSeconds' | 'agentName' | 'fallback'> {
  readonly externalId: string
  readonly idempotencyKey: string
}

export const hasMedia = ({ images, video }: PusharyReviewMedia): boolean => Boolean(images?.length || video)

export const createReviewDecision = (config: PusharyMastraConfig, input: ReviewDecisionInput): Promise<DecisionResult> =>
  pusharyClient(config).decisions.create({
    ...input,
    externalId: requirePusharyExternalId(input.externalId),
    agentName: config.agentName,
    ...(config.fallback ? { fallback: config.fallback } : {}),
    wait: false,
  })

/**
 * Upload one picture or video to show inside a question. Keep the returned reference with your
 * draft: a second upload is a different picture, so it opens a new question.
 */
export const uploadPusharyMedia = (config: PusharyMastraConfig, file: Blob, label: string): Promise<DecisionMediaReference> =>
  pusharyClient(config).decisions.uploadMedia(file, label)
