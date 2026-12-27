import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Agent } from '@mastra/core/agent'
import { Mastra } from '@mastra/core'
import { InMemoryStore } from '@mastra/core/storage'
import { createTool } from '@mastra/core/tools'
import { z } from 'zod'
import {
  checkPusharyAgentReviews,
  createPusharyDeferredAskTool,
  createPusharySqliteStore,
  openPusharyAgentReview,
  openPusharyAgentReviews,
  resumePusharyAgentReview,
  withdrawPusharyAgentReview,
  type PusharyAgentReview,
  type PusharyAgentReviewTarget,
  type PusharySqliteDatabase,
  type PusharySqlReviewStore,
} from './index'

const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as { DatabaseSync: new (path: string) => PusharySqliteDatabase }
const config = { apiKey: 'pk_test.sk_test', baseUrl: 'https://pushary.test/api/v1/server' }
const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } }
const DRAFT = { caption: 'Winter sale starts Monday' }

const modelThatPublishesOnce = {
  specificationVersion: 'v3', provider: 'scripted', modelId: 'publishes-once', supportedUrls: {},
  doGenerate: async ({ prompt }: { readonly prompt: readonly { readonly role: string }[] }) => {
    const toolAnswered = prompt.some(({ role }) => role === 'tool')
    return {
      warnings: [], usage, finishReason: { unified: toolAnswered ? 'stop' : 'tool-calls', raw: undefined },
      content: toolAnswered
        ? [{ type: 'text', text: 'done' }]
        : [{ type: 'tool-call', toolCallId: 'call_1', toolName: 'publish', input: JSON.stringify(DRAFT) }],
    }
  },
}

interface ServerDecision { [field: string]: unknown; decisionId: string; externalId: string; status: string; value: string | null }
type Route = (method: string, decisionId: string | undefined) => Response | undefined

let decisions: Map<string, ServerDecision>
let answerInstead: Route
let store: PusharySqlReviewStore
let published: string[]
let version: string

const askedPerson = (externalId: string): ServerDecision => {
  const decision = [...decisions.values()].find((item) => item.externalId === externalId)
  if (!decision) throw new Error(`${externalId} was not asked`)
  return decision
}
const answer = (externalId: string, value: string) => Object.assign(askedPerson(externalId), { status: 'answered', answered: true, value })
const expire = (externalId: string) => Object.assign(askedPerson(externalId), { status: 'expired' })

const pusharyServer = async (url: string | URL, init?: RequestInit): Promise<Response> => {
  const method = init?.method ?? 'GET'
  const lastSegment = new URL(url).pathname.split('/').at(-1)
  const instead = answerInstead(method, lastSegment)
  if (instead) return instead
  if (method === 'POST') {
    const body = JSON.parse(String(init?.body))
    const existing = [...decisions.values()].find((item) => item.idempotencyKey === body.idempotencyKey)
    if (existing) return Response.json(existing)
    const decisionId = `decision_${decisions.size + 1}`
    const decision = { ...body, decisionId, status: 'pending', answered: false, value: null, options: body.options ?? null }
    decisions.set(decisionId, decision)
    return Response.json(decision)
  }
  const decision = decisions.get(lastSegment ?? '')
  if (!decision) return Response.json({ error: 'not found' }, { status: 404 })
  if (method === 'DELETE') {
    const cancelled = decision.status === 'pending' || decision.status === 'cancelled'
    if (cancelled) decision.status = 'cancelled'
    return Response.json({ decisionId: decision.decisionId, cancelled, status: decision.status })
  }
  return Response.json(decision)
}

const suspendedAgent = async () => {
  const publish = createTool({
    id: 'publish', description: 'Publish the post', requireApproval: true, inputSchema: z.object({ caption: z.string() }),
    execute: async ({ caption }) => {
      published.push(caption)
      return { published: true }
    },
  })
  const agent = new Agent({ id: 'writer', name: 'Writer', instructions: 'Publish the post.', model: modelThatPublishesOnce as never, tools: { publish } })
  new Mastra({ agents: { agent }, storage: new InMemoryStore(), logger: false })
  const output = await agent.generate('Publish the post')
  expect(output.finishReason).toBe('suspended')
  const target = { agent, agentId: 'writer', runId: output.runId ?? '', toolCallId: 'call_1', actionVersion: version, store } satisfies Omit<PusharyAgentReviewTarget, 'externalId'>
  const resume = (review: PusharyAgentReview) => resumePusharyAgentReview(config, {
    agent, agentId: 'writer', externalId: review.externalId, decisionId: review.decisionId, store, currentActionVersion: async () => version,
  })
  const withdraw = (review: PusharyAgentReview) => withdrawPusharyAgentReview(config, {
    agent, agentId: 'writer', externalId: review.externalId, decisionId: review.decisionId, store,
  })
  const check = (page: { after?: string; limit?: number } = {}) =>
    checkPusharyAgentReviews(config, { store, agentFor: () => agent, currentActionVersion: async () => version, ...page })
  const askAll = (...externalIds: string[]) => openPusharyAgentReviews(config, { ...target, externalIds })
  return { agent, target, resume, withdraw, check, askAll }
}

const statesOf = async (reviews: readonly PusharyAgentReview[]) =>
  Promise.all(reviews.map(async ({ decisionId }) => (await store.get(decisionId))?.state))

beforeEach(async () => {
  decisions = new Map()
  answerInstead = () => undefined
  published = []
  version = 'draft_1'
  store = createPusharySqliteStore(new DatabaseSync(':memory:'))
  await store.setup()
  vi.stubGlobal('fetch', vi.fn(pusharyServer))
})
afterEach(() => vi.unstubAllGlobals())

describe('several approvers for one tool call', () => {
  it('runs the action once on the first yes, says who gave it and closes the other question', async () => {
    const run = await suspendedAgent()
    const { reviews, notAsked } = await run.askAll('ana', 'ben', 'ana')
    expect(reviews).toHaveLength(2)
    expect(notAsked).toEqual([])
    answer('ben', 'yes')
    const outcome = await run.resume(reviews[1])
    expect(outcome).toMatchObject({
      status: 'resumed', review: { externalId: 'ben' }, answer: { status: 'answered', approved: true }, closed: [{ externalId: 'ana', closed: true }],
    })
    expect(published).toEqual([DRAFT.caption])
    expect(askedPerson('ana').status).toBe('cancelled')
    expect(await statesOf(reviews)).toEqual(['stale', 'completed'])
  })

  it('runs the action once when both say yes at the same moment', async () => {
    const run = await suspendedAgent()
    const { reviews } = await run.askAll('ana', 'ben')
    answer('ana', 'yes')
    answer('ben', 'yes')
    const outcomes = await Promise.all(reviews.map(run.resume))
    expect(outcomes.filter(({ status }) => status === 'resumed')).toHaveLength(1)
    expect(published).toEqual([DRAFT.caption])
    await run.check()
    expect(published).toEqual([DRAFT.caption])
    expect((await statesOf(reviews)).sort()).toEqual(['completed', 'stale'])
  })

  it('does not run the action when the first answer is no, even if a yes follows', async () => {
    const run = await suspendedAgent()
    const { reviews } = await run.askAll('ana', 'ben')
    answer('ana', 'no')
    expect(await run.resume(reviews[0])).toMatchObject({ status: 'resumed', answer: { status: 'answered', approved: false } })
    answer('ben', 'yes')
    expect(await run.resume(reviews[1])).toMatchObject({ status: 'stale' })
    expect(published).toEqual([])
  })

  it('applies a no that nobody processed before a later yes', async () => {
    const run = await suspendedAgent()
    const { reviews } = await run.askAll('ana', 'ben')
    answer('ben', 'no')
    answer('ana', 'yes')
    expect(await run.resume(reviews[0])).toMatchObject({
      status: 'resumed', review: { externalId: 'ben' }, answer: { status: 'answered', approved: false }, closed: [{ externalId: 'ana', closed: true }],
    })
    expect(published).toEqual([])
    expect(await statesOf(reviews)).toEqual(['stale', 'completed'])
  })

  it('names the person who said no when the missed-answer check meets the yes first', async () => {
    const run = await suspendedAgent()
    await run.askAll('ana', 'ben')
    answer('ana', 'yes')
    answer('ben', 'no')
    expect((await run.check()).checked[0]).toMatchObject({ review: { externalId: 'ben' }, outcome: { status: 'resumed', answer: { approved: false } } })
    expect(published).toEqual([])
  })

  it('applies a no that arrives while the yes is being applied', async () => {
    const run = await suspendedAgent()
    const { reviews } = await run.askAll('ana', 'ben')
    answer('ana', 'yes')
    answerInstead = (method, decisionId) => {
      if (method === 'DELETE' && decisionId === reviews[1].decisionId && askedPerson('ben').status === 'pending') answer('ben', 'no')
      return undefined
    }
    expect(await run.resume(reviews[0])).toMatchObject({ status: 'resumed', review: { externalId: 'ben' }, answer: { approved: false } })
    expect(published).toEqual([])
    expect(await statesOf(reviews)).toEqual(['stale', 'completed'])
  })

  it('does not run the action when it cannot tell whether somebody said no', async () => {
    const run = await suspendedAgent()
    const { reviews } = await run.askAll('ana', 'ben')
    answer('ana', 'yes')
    answerInstead = (_method, decisionId) => decisionId === reviews[1].decisionId ? Response.json({ error: 'bad' }, { status: 400 }) : undefined
    await expect(run.resume(reviews[0])).rejects.toMatchObject({ status: 400 })
    expect(published).toEqual([])
    answerInstead = () => undefined
    expect(await run.resume(reviews[0])).toMatchObject({ status: 'resumed', answer: { approved: true } })
    expect(published).toEqual([DRAFT.caption])
  })

  it.each([
    ['says it is still open', (decisionId?: string) => Response.json({ decisionId, cancelled: false, status: 'pending' })],
    ['fails', () => Response.json({ error: 'down' }, { status: 400 })],
  ])('approves nothing while closing the other question %s, and approves later', async (_name, reply) => {
    const run = await suspendedAgent()
    const { reviews } = await run.askAll('ana', 'ben')
    answer('ana', 'yes')
    answerInstead = (method, decisionId) => method === 'DELETE' ? reply(decisionId) : undefined
    await expect(run.resume(reviews[0])).rejects.toThrow('nothing was approved yet')
    expect(published).toEqual([])
    expect(await statesOf(reviews)).toEqual(['pending', 'pending'])
    answerInstead = () => undefined
    await run.check()
    expect(published).toEqual([DRAFT.caption])
    expect(await statesOf(reviews)).toEqual(['completed', 'stale'])
  })

  it.each([
    ['still says pending', (decisionId?: string) => Response.json({ decisionId, cancelled: false, status: 'pending' })],
    ['fails', () => Response.json({ error: 'down' }, { status: 400 })],
  ])('applies a no that lands while the reply to closing it %s', async (_name, reply) => {
    const run = await suspendedAgent()
    const { reviews } = await run.askAll('ana', 'ben')
    answer('ana', 'yes')
    answerInstead = (method, decisionId) => {
      if (method !== 'DELETE' || decisionId !== reviews[1].decisionId) return undefined
      answer('ben', 'no')
      return reply(decisionId)
    }
    expect(await run.resume(reviews[0])).toMatchObject({ status: 'resumed', review: { externalId: 'ben' }, answer: { approved: false } })
    expect(published).toEqual([])
  })

  it('goes on without a question that no longer exists', async () => {
    const run = await suspendedAgent()
    const { reviews } = await run.askAll('ana', 'ben')
    answer('ana', 'yes')
    decisions.delete(reviews[1].decisionId)
    expect(await run.resume(reviews[0])).toMatchObject({ status: 'resumed', answer: { approved: true } })
    expect(await statesOf(reviews)).toEqual(['completed', 'stale'])
  })

  it('keeps waiting when one question expires while another person can still answer', async () => {
    const run = await suspendedAgent()
    const { reviews } = await run.askAll('ana', 'ben')
    expire('ana')
    expect(await run.resume(reviews[0])).toEqual({ status: 'pending' })
    answer('ben', 'yes')
    expect(await run.resume(reviews[1])).toMatchObject({ status: 'resumed', answer: { approved: true } })
    expect(published).toEqual([DRAFT.caption])
  })

  it('declines once every question expired, and tells that apart from a no', async () => {
    const run = await suspendedAgent()
    const { reviews } = await run.askAll('ana', 'ben')
    expire('ana')
    expire('ben')
    expect(await run.resume(reviews[0])).toMatchObject({ status: 'resumed', answer: { status: 'expired', value: null, approved: false } })
    expect(published).toEqual([])
    expect(await statesOf(reviews)).toEqual(['completed', 'stale'])
  })

  it('asks the others when one person cannot be reached, and fails when nobody can', async () => {
    const run = await suspendedAgent()
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) =>
      init?.method === 'POST' && JSON.parse(String(init.body)).externalId !== 'ben'
        ? Response.json({ error: 'unreachable' }, { status: 409 })
        : pusharyServer(url, init)))
    const { reviews, notAsked } = await run.askAll('ana', 'ben')
    expect(reviews.map(({ externalId }) => externalId)).toEqual(['ben'])
    expect(notAsked).toMatchObject([{ externalId: 'ana', error: { status: 409 } }])
    await expect(run.askAll('ana')).rejects.toMatchObject({ status: 409 })
    await expect(run.askAll()).rejects.toThrow('between 1 and 10')
  })

  it('picks up the same question, and counts its no, after saving it failed the first time', async () => {
    const run = await suspendedAgent()
    const save = store.save
    store = { ...store, save: async (review) => {
      if (review.externalId === 'ben') throw new Error('database is down')
      return save(review)
    } }
    const first = await openPusharyAgentReviews(config, { ...run.target, store, externalIds: ['ana', 'ben'] })
    expect(first.notAsked).toMatchObject([{ externalId: 'ben', error: { message: 'database is down' } }])
    store = { ...store, save }
    answer('ben', 'no')
    const { reviews, notAsked } = await run.askAll('ana', 'ben')
    expect(notAsked).toEqual([])
    expect(decisions.size).toBe(2)
    answer('ana', 'yes')
    expect(await run.resume(reviews[0])).toMatchObject({ status: 'resumed', review: { externalId: 'ben' }, answer: { approved: false } })
    expect(published).toEqual([])
  })

  it('closes a leftover question later when closing it failed after a no', async () => {
    const run = await suspendedAgent()
    const { reviews } = await run.askAll('ana', 'ben')
    answer('ana', 'no')
    answerInstead = (method) => method === 'DELETE' ? Response.json({ error: 'down' }, { status: 400 }) : undefined
    expect(await run.resume(reviews[0])).toMatchObject({ status: 'resumed', closed: [{ externalId: 'ben', closed: false }] })
    expect(await statesOf(reviews)).toEqual(['completed', 'pending'])
    answerInstead = () => undefined
    expect((await run.check()).checked).toMatchObject([{ review: { externalId: 'ben' }, outcome: { status: 'stale' } }])
    expect(askedPerson('ben').status).toBe('cancelled')
    expect(await statesOf(reviews)).toEqual(['completed', 'stale'])
    expect(published).toEqual([])
  })

  it('does not close a question about the new draft when a late answer arrives for the old one', async () => {
    const run = await suspendedAgent()
    const first = await openPusharyAgentReview(config, { ...run.target, externalId: 'ana' })
    version = 'draft_2'
    const second = await openPusharyAgentReview(config, { ...run.target, actionVersion: 'draft_2', externalId: 'ben' })
    answer('ana', 'yes')
    expect(await run.resume(first)).toEqual({ status: 'stale' })
    expect(askedPerson('ben').status).toBe('pending')
    answer('ben', 'yes')
    expect(await run.resume(second)).toMatchObject({ status: 'resumed' })
    expect(published).toEqual([DRAFT.caption])
  })
})

describe('withdrawing a request', () => {
  it('closes every question and declines the call', async () => {
    const run = await suspendedAgent()
    const { reviews } = await run.askAll('ana', 'ben')
    expect(await run.withdraw(reviews[0])).toMatchObject({ status: 'withdrawn' })
    expect([askedPerson('ana').status, askedPerson('ben').status]).toEqual(['cancelled', 'cancelled'])
    expect(await statesOf(reviews)).toEqual(['completed', 'stale'])
    expect((await run.agent.listSuspendedRuns()).runs).toEqual([])
    expect(await run.withdraw(reviews[0])).toEqual({ status: 'duplicate' })
    expect(published).toEqual([])
  })

  it('does not run the action when a yes arrived just before', async () => {
    const run = await suspendedAgent()
    const { reviews } = await run.askAll('ana', 'ben')
    answer('ben', 'yes')
    expect(await run.withdraw(reviews[0])).toMatchObject({ status: 'withdrawn' })
    expect(await run.resume(reviews[1])).toEqual({ status: 'stale' })
    expect(published).toEqual([])
  })

  it('changes nothing when the question cannot be closed', async () => {
    const run = await suspendedAgent()
    const { reviews } = await run.askAll('ana')
    answerInstead = (method) => method === 'DELETE' ? Response.json({ error: 'down' }, { status: 400 }) : undefined
    await expect(run.withdraw(reviews[0])).rejects.toThrow('nothing was withdrawn')
    answerInstead = (method, decisionId) => method === 'DELETE' ? Response.json({ decisionId, cancelled: false, status: 'pending' }) : undefined
    await expect(run.withdraw(reviews[0])).rejects.toThrow('nothing was withdrawn')
    expect(await statesOf(reviews)).toEqual(['pending'])
    expect((await run.agent.listSuspendedRuns()).runs).toHaveLength(1)
  })
})

describe('withdrawing a request that Pushary no longer has', () => {
  it('declines the call', async () => {
    const run = await suspendedAgent()
    const { reviews } = await run.askAll('ana')
    decisions.clear()
    expect(await run.withdraw(reviews[0])).toMatchObject({ status: 'withdrawn' })
    expect((await run.agent.listSuspendedRuns()).runs).toEqual([])
    expect(published).toEqual([])
  })
})

describe('withdrawing a question', () => {
  it('gives the agent no answer, even when the customer answered just before', async () => {
    const toolResults: unknown[] = []
    const model = {
      ...modelThatPublishesOnce,
      doGenerate: async ({ prompt }: { readonly prompt: readonly { readonly role: string; readonly content: unknown }[] }) => {
        const answered = prompt.find(({ role }) => role === 'tool')
        if (answered) toolResults.push(answered.content)
        return {
          warnings: [], usage, finishReason: { unified: answered ? 'stop' : 'tool-calls', raw: undefined },
          content: answered
            ? [{ type: 'text', text: 'done' }]
            : [{ type: 'tool-call', toolCallId: 'call_1', toolName: 'askHuman', input: JSON.stringify({ question: 'Send the offer?', type: 'confirm' }) }],
        }
      },
    }
    const askHuman = createPusharyDeferredAskTool(config, { externalId: 'ana' })
    const agent = new Agent({ id: 'writer', name: 'Writer', instructions: 'Ask first.', model: model as never, tools: { askHuman } })
    new Mastra({ agents: { agent }, storage: new InMemoryStore(), logger: false })
    const { runId } = await agent.generate('Send the offer')
    const review = await openPusharyAgentReview(config, {
      agent, agentId: 'writer', runId: runId ?? '', toolCallId: 'call_1', externalId: 'ana', actionVersion: version, store,
    })
    answer('ana', 'yes')
    const outcome = await withdrawPusharyAgentReview(config, { ...review, agent, store })
    expect(outcome.status).toBe('withdrawn')
    expect(JSON.stringify('output' in outcome ? outcome.output?.toolResults : null)).toContain('"status":"cancelled"')
    expect(toolResults).toHaveLength(1)
    expect(JSON.stringify(toolResults[0])).not.toContain('yes')
  })
})

describe('checking for missed answers', () => {
  it('finds an answer whose callback never came, and leaves an open question alone', async () => {
    const run = await suspendedAgent()
    await run.askAll('ana')
    expect((await run.check()).checked).toMatchObject([{ outcome: { status: 'pending' } }])
    answer('ana', 'yes')
    expect(await run.check()).toMatchObject({ checked: [{ outcome: { status: 'resumed' } }] })
    expect(await run.check()).toEqual({ checked: [] })
    expect(published).toEqual([DRAFT.caption])
  })

  it('goes on after one failure, and pages with next', async () => {
    const run = await suspendedAgent()
    const { reviews } = await run.askAll('ana', 'ben')
    answerInstead = (method, decisionId) => method === 'GET' && decisionId === reviews[0].decisionId
      ? Response.json({ error: 'gone' }, { status: 404 })
      : undefined
    const ids = reviews.map(({ decisionId }) => decisionId).sort()
    const all = await run.check()
    expect(all.checked.map(({ outcome }) => outcome.status).sort()).toEqual(['failed', 'pending'])
    expect(all.next).toBeUndefined()
    const first = await run.check({ limit: 1 })
    expect(first.next).toBe(ids[0])
    expect((await run.check({ limit: 1, after: first.next })).checked[0].review.decisionId).toBe(ids[1])
  })

  it('stops at a rate limit and says where to go on', async () => {
    const run = await suspendedAgent()
    const { reviews } = await run.askAll('ana', 'ben')
    const [first, second] = reviews.map(({ decisionId }) => decisionId).sort()
    answerInstead = (method, decisionId) => method === 'GET' && decisionId === second ? Response.json({ error: 'slow down' }, { status: 429 }) : undefined
    expect(await run.check()).toMatchObject({ checked: [{ outcome: { status: 'pending' } }], next: first })
  })
})

describe('what a question shows', () => {
  it('sends the picture, who it is for, the reminder and the call rule', async () => {
    const run = await suspendedAgent()
    await openPusharyAgentReview(config, {
      ...run.target, externalId: 'ana', audience: 'end_user', images: [{ id: 'media_1', label: 'The post' }],
      remind: { afterSeconds: 120 }, escalate: { call: { afterSeconds: 300 } },
    })
    expect(askedPerson('ana')).toMatchObject({
      audience: 'end_user', images: [{ id: 'media_1', label: 'The post' }], remind: { afterSeconds: 120 }, escalate: { call: { afterSeconds: 300 } }, wait: false,
    })
  })

  it('opens a new question when the picture changes, and the same one when it does not', async () => {
    const run = await suspendedAgent()
    const open = (id: string) => openPusharyAgentReview(config, { ...run.target, externalId: 'ana', images: [{ id, label: 'The post' }] })
    const first = await open('media_1')
    expect((await open('media_1')).decisionId).toBe(first.decisionId)
    expect((await open('media_2')).decisionId).not.toBe(first.decisionId)
  })
})

describe('coordinating reviews across workers', () => {
  it('waits for a delayed save before applying a yes, then honors the earlier no', async () => {
    const run = await suspendedAgent()
    const save = store.save
    let earlyStatus: string | undefined
    store.save = async review => {
      if (review.externalId === 'ben') {
        answer('ben', 'no')
        answer('ana', 'yes')
        const ana = await store.get(askedPerson('ana').decisionId)
        if (!ana) throw new Error('Expected the first review to have been saved')
        earlyStatus = (await run.resume(ana)).status
      }
      await save(review)
    }
    const { reviews, notAsked } = await run.askAll('ana', 'ben')
    expect(notAsked).toEqual([])
    expect(earlyStatus).toBe('busy')
    expect(await run.resume(reviews[0])).toMatchObject({ status: 'resumed', review: { externalId: 'ben' }, answer: { approved: false } })
    expect(published).toEqual([])
  })

  it('blocks a yes while the first cancellation response is in flight', async () => {
    const run = await suspendedAgent()
    const { reviews } = await run.askAll('ana', 'ben')
    let earlyStatus: string | undefined
    let first = true
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const response = await pusharyServer(url, init)
      if (first && init?.method === 'DELETE') {
        first = false
        answer('ben', 'yes')
        earlyStatus = (await run.resume(reviews[1])).status
      }
      return response
    })
    expect(await run.withdraw(reviews[0])).toMatchObject({ status: 'withdrawn' })
    expect(earlyStatus).toBe('busy')
    expect(published).toEqual([])
  })

  it('reports an open sibling and retries cleanup without running the withdrawn call', async () => {
    const run = await suspendedAgent()
    const { reviews } = await run.askAll('ana', 'ben')
    answerInstead = (method, decisionId) => method === 'DELETE' && decisionId === reviews[1].decisionId
      ? Response.json({ decisionId, cancelled: false, status: 'pending' }) : undefined
    expect(await run.withdraw(reviews[0])).toMatchObject({
      status: 'cleanup_pending', closed: [{ externalId: 'ben', closed: false }],
    })
    expect(await statesOf(reviews)).toEqual(['completed', 'pending'])
    answerInstead = () => undefined
    await run.check()
    expect(askedPerson('ben').status).toBe('cancelled')
    expect(await statesOf(reviews)).toEqual(['completed', 'stale'])
    expect(published).toEqual([])
  })
})
