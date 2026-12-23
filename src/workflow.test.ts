import { afterEach, expect, expectTypeOf, it, vi } from 'vitest'
import type { Agent } from '@mastra/core/agent'
import type { ApprovableAgent, ResumablePusharyAgent } from './index'
import { Mastra } from '@mastra/core'
import { InMemoryStore } from '@mastra/core/storage'
import { noopObserve } from '@mastra/core/tools'
import { createWorkflow } from '@mastra/core/workflows'
import { z } from 'zod'
import { createPusharyAskTool, pusharyApprovalStep, pusharyApprovalStepInputSchema, pusharyAnswerSchema } from './index'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})
it('runs real parallel workflow questions and preserves each response type', async () => {
  const calls: Record<string, unknown>[] = []
  vi.stubGlobal('fetch', async (url: string, opts: RequestInit) => {
    if (opts.method === 'GET') return Response.json({ decisionId: new URL(url).pathname.split('/').at(-1), status: 'answered', value: 'yes' })
    const body = JSON.parse(String(opts.body))
    calls.push(body)
    return Response.json({ decisionId: body.idempotencyKey, status: 'pending', answered: false, type: body.type })
  })
  const step = pusharyApprovalStep({ apiKey: 'pk_test.sk_test', baseUrl: 'https://example.invalid' }, { callbackUrl: 'https://example.invalid/callback' })
  const workflow = createWorkflow({ id: 'customer-questions', inputSchema: z.array(pusharyApprovalStepInputSchema), outputSchema: z.array(pusharyAnswerSchema) }).foreach(step, { concurrency: 3 }).commit()
  const mastra = new Mastra({ workflows: { workflow }, storage: new InMemoryStore(), logger: false })
  const run = await mastra.getWorkflow('workflow').createRun({ runId: 'run_1' })
  const started = await run.start({ inputData: [
    { operationId: 'approve_1', question: 'Approve?', externalId: 'customer_1', type: 'confirm' },
    { operationId: 'choice_1', question: 'Which one?', externalId: 'customer_1', type: 'select', options: ['yes', 'other'] },
    { operationId: 'note_1', question: 'Add note?', externalId: 'customer_1', type: 'input' },
  ] })
  expect(started.status).toBe('suspended')
  expect(new Set(calls.map((call) => call.idempotencyKey)).size).toBe(3)
  for (const call of calls.slice(0, -1)) await run.resume({ label: String(call.idempotencyKey), resumeData: { answer: 'yes' } })
  const completed = await run.resume({ label: String(calls.at(-1)!.idempotencyKey), resumeData: { answer: 'yes' } })
  expect(completed.status).toBe('success')
  if (completed.status === 'success') {
    expect(completed.result.map((answer) => answer.approved)).toEqual([true, false, false])
    expect(completed.result.map((answer) => answer.value)).toEqual(['yes', 'yes', 'yes'])
  }
  expect(calls).toHaveLength(3)
})

const suspendedApproval = async (readDecision: () => Response | Promise<Response>, apiKey = 'pk_test.sk_test') => {
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => init.method === 'GET'
    ? readDecision()
    : Response.json({ decisionId: 'decision_1', status: 'pending', answered: false, type: 'confirm' }))
  const step = pusharyApprovalStep({ ...(apiKey ? { apiKey } : {}), baseUrl: 'https://example.invalid' }, { callbackUrl: 'https://example.invalid/callback' })
  const workflow = createWorkflow({ id: 'one-approval', inputSchema: pusharyApprovalStepInputSchema, outputSchema: pusharyAnswerSchema }).then(step).commit()
  const mastra = new Mastra({ workflows: { workflow }, storage: new InMemoryStore(), logger: false })
  const run = await mastra.getWorkflow('workflow').createRun({ runId: 'run_recorded' })
  await run.start({ inputData: { operationId: 'approve_1', question: 'Approve?', externalId: 'customer_1', type: 'confirm' } })
  return (resumeData: unknown) => run.resume({ label: 'decision_1', resumeData })
}

it('uses the answer Pushary recorded, not the one it was resumed with', async () => {
  const resume = await suspendedApproval(() => Response.json({ decisionId: 'decision_1', status: 'answered', value: 'no' }))
  expect(await resume({ answer: 'yes', status: 'answered' })).toMatchObject({ status: 'success', result: { status: 'answered', value: 'no', approved: false } })
})

it.each(['expired', 'cancelled'])('does not approve a decision Pushary recorded as %s', async (status) => {
  const resume = await suspendedApproval(() => Response.json({ decisionId: 'decision_1', status, value: null }))
  expect(await resume({ answer: 'yes' })).toMatchObject({ status: 'success', result: { status, value: null, approved: false } })
})

it.each([
  ['nobody has answered', () => Response.json({ decisionId: 'decision_1', status: 'pending', value: null }), 'answer'],
  ['Pushary returns an error', () => Response.json({ error: 'down' }, { status: 503 }), 'pushary'],
  ['the network fails', () => Promise.reject(new TypeError('fetch failed')), 'pushary'],
])('stays suspended when %s, and a later resume still delivers the yes', async (_case, firstRead, waitingFor) => {
  const reads = [firstRead, () => Response.json({ decisionId: 'decision_1', status: 'answered', value: 'yes' })]
  const resume = await suspendedApproval(() => (reads.shift() ?? firstRead)())
  const waiting = await resume({ answer: 'yes' })
  expect(waiting.status).toBe('suspended')
  expect(JSON.stringify(waiting)).toContain(`"waitingFor":"${waitingFor}"`)
  expect(await resume({ answer: 'yes' })).toMatchObject({ status: 'success', result: { status: 'answered', value: 'yes', approved: true } })
})

it('refuses a decision other than the one the step opened', async () => {
  const resume = await suspendedApproval(() => Response.json({ decisionId: 'decision_2', status: 'answered', value: 'yes' }))
  expect((await resume({ answer: 'yes' })).status).toBe('failed')
})

it.each(['expired', 'cancelled'])('keeps waiting when it is resumed as %s while the decision is open, and still delivers a later yes', async (status) => {
  const reads = [{ status: 'pending', value: null }, { status: 'answered', value: 'yes' }]
  const resume = await suspendedApproval(() => Response.json({ decisionId: 'decision_1', ...reads.shift() }))
  expect((await resume({ answer: null, status })).status).toBe('suspended')
  expect(await resume({ answer: 'yes' })).toMatchObject({ status: 'success', result: { status: 'answered', value: 'yes', approved: true } })
})

it.each(['expired', 'cancelled'])('ends unapproved when it is resumed as %s and Pushary recorded the same', async (status) => {
  const resume = await suspendedApproval(() => Response.json({ decisionId: 'decision_1', status, value: null }))
  expect(await resume({ answer: null, status })).toMatchObject({ status: 'success', result: { status, value: null, approved: false } })
})

it.each([
  [401, false],
  [403, false],
  [404, false],
  [408, true],
  [429, true],
  [503, true],
])('reports HTTP %i and whether a retry can help, and still delivers the yes afterwards', async (httpStatus, retryable) => {
  const reads = [
    () => Response.json({ error: 'refused' }, { status: httpStatus }),
    () => Response.json({ decisionId: 'decision_1', status: 'answered', value: 'yes' }),
  ]
  const resume = await suspendedApproval(() => reads.shift()!())
  const waiting = await resume({ answer: 'yes' })
  expect(waiting).toMatchObject({ status: 'suspended', steps: { 'pushary-approval': { suspendPayload: { waitingFor: 'pushary', httpStatus, retryable } } } })
  expect(await resume({ answer: 'yes' })).toMatchObject({ status: 'success', result: { approved: true } })
})

it('says a retry cannot help when the API key is missing, and delivers the yes once it is set', async () => {
  vi.stubEnv('PUSHARY_API_KEY', 'pk_test.sk_test')
  const resume = await suspendedApproval(() => Response.json({ decisionId: 'decision_1', status: 'answered', value: 'yes' }), '')
  vi.stubEnv('PUSHARY_API_KEY', '')
  expect(await resume({ answer: 'yes' })).toMatchObject({ status: 'suspended', steps: { 'pushary-approval': { suspendPayload: { waitingFor: 'pushary', retryable: false } } } })
  vi.stubEnv('PUSHARY_API_KEY', 'pk_test.sk_test')
  expect(await resume({ answer: 'yes' })).toMatchObject({ status: 'success', result: { approved: true } })
})

it.each([
  ['an unknown status', { decisionId: 'decision_1', status: 'archived', value: null }],
  ['missing fields', {}],
])('stays suspended on a reply with %s', async (_case, reply) => {
  const reads: unknown[] = [reply, { decisionId: 'decision_1', status: 'answered', value: 'yes' }]
  const resume = await suspendedApproval(() => Response.json(reads.shift()))
  expect(await resume({ answer: 'yes' })).toMatchObject({ status: 'suspended', steps: { 'pushary-approval': { suspendPayload: { waitingFor: 'pushary', retryable: true } } } })
  expect(await resume({ answer: 'yes' })).toMatchObject({ status: 'success', result: { approved: true } })
})

it('finishes a foreach over a nested workflow that runs one item at a time', async () => {
  const answers: Record<string, string> = { first: 'yes', second: 'no' }
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (init.method === 'GET') {
      const decisionId = new URL(url).pathname.split('/').at(-1)!
      return Response.json({ decisionId, status: 'answered', value: answers[decisionId] })
    }
    return Response.json({ decisionId: JSON.parse(String(init.body)).question, status: 'pending', answered: false, type: 'confirm' })
  })
  const step = pusharyApprovalStep({ apiKey: 'pk_test.sk_test', baseUrl: 'https://example.invalid' }, { callbackUrl: 'https://example.invalid/callback' })
  const review = createWorkflow({ id: 'review', inputSchema: pusharyApprovalStepInputSchema, outputSchema: pusharyAnswerSchema }).then(step).commit()
  const workflow = createWorkflow({ id: 'reviews', inputSchema: z.array(pusharyApprovalStepInputSchema), outputSchema: z.array(pusharyAnswerSchema) }).foreach(review, { concurrency: 1 }).commit()
  const mastra = new Mastra({ workflows: { workflow }, storage: new InMemoryStore(), logger: false })
  const run = await mastra.getWorkflow('workflow').createRun({ runId: 'run_nested' })
  await run.start({ inputData: ['first', 'second'].map((question) => ({ operationId: question, question, externalId: 'customer_1', type: 'confirm' as const })) })
  expect((await run.resume({ label: 'first', resumeData: { answer: 'yes' } })).status).toBe('suspended')
  const completed = await run.resume({ label: 'second', resumeData: { answer: 'yes' } })
  expect(completed).toMatchObject({ status: 'success', result: [{ approved: true }, { approved: false }] })
})

it('finishes unapproved instead of suspending on a decision a stopped agent never opened', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ decisionId: 'never-stored', status: 'stopped', answered: false, type: 'confirm', handoffAction: 'stop' }))
  const step = pusharyApprovalStep({ apiKey: 'pk_test.sk_test', baseUrl: 'https://example.invalid' }, { callbackUrl: 'https://example.invalid/callback' })
  const workflow = createWorkflow({ id: 'stopped-approval', inputSchema: pusharyApprovalStepInputSchema, outputSchema: pusharyAnswerSchema }).then(step).commit()
  const mastra = new Mastra({ workflows: { workflow }, storage: new InMemoryStore(), logger: false })
  const run = await mastra.getWorkflow('workflow').createRun({ runId: 'run_stopped' })
  const finished = await run.start({ inputData: { operationId: 'approve_1', question: 'Approve?', externalId: 'customer_1', type: 'confirm' } })
  expect(finished).toMatchObject({ status: 'success', result: { status: 'stopped', value: null, approved: false } })
})

it('tells the model it was stopped when the ask tool is refused', async () => {
  const methods: unknown[] = []
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    methods.push(init.method)
    return Response.json({ decisionId: 'never-stored', status: 'stopped', answered: false, type: 'confirm' })
  })
  const tool = createPusharyAskTool({ apiKey: 'pk_test.sk_test', baseUrl: 'https://example.invalid', timeoutMs: 5_000 }, { externalId: 'customer_1' })
  const told = await tool.execute?.({ question: 'Approve?', type: 'confirm' }, { observe: noopObserve })
  expect(told).toMatchObject({ approved: false, value: null, status: 'stopped', message: expect.stringContaining('stopped in Pushary') })
  expect(methods).toEqual(['POST'])
})

it('accepts the native agent in both approval APIs without a cast', () => {
  expectTypeOf<Agent>().toMatchTypeOf<ApprovableAgent>()
  expectTypeOf<Agent>().toMatchTypeOf<ResumablePusharyAgent>()
})
