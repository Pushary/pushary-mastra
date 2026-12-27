import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { createClient } from '@libsql/client'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { pusharyAgentReviewSchema, type PusharyAgentReview } from './deferred'
import {
  createPusharyLibsqlStore,
  createPusharyPostgresStore,
  createPusharySqliteStore,
  pusharyReviewTableSql,
  type PusharySqliteDatabase,
  type PusharySqlReviewStore,
} from './review-store'

const directory = mkdtempSync(join(tmpdir(), 'pushary-review-store-'))
const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as { DatabaseSync: new (path: string) => PusharySqliteDatabase & { close(): void } }
const sqlite = new DatabaseSync(join(directory, 'sqlite.db'))
const libsql = createClient({ url: `file:${join(directory, 'libsql.db')}` })
const postgres = new PGlite()
const POSTGRES_START_TIMEOUT_MS = 60_000

beforeAll(async () => { await postgres.waitReady }, POSTGRES_START_TIMEOUT_MS)

afterAll(async () => {
  sqlite.close()
  libsql.close()
  await postgres.close()
  rmSync(directory, { recursive: true, force: true })
})

const reviewNamed = (decisionId: string, changes: Partial<PusharyAgentReview> = {}): PusharyAgentReview => pusharyAgentReviewSchema.parse({
  version: 1, agentId: 'agent_1', runId: 'run_1', toolCallId: 'call_1', toolName: 'refund', externalId: 'customer_1',
  actionVersion: 'draft_1', inputHash: 'input', subjectHash: 'subject', kind: 'approval',
  question: { question: "Refund O'Brien $1?", type: 'confirm' }, decisionId, correlationId: decisionId, state: 'pending', ...changes,
})

it('gives up saving when the database keeps returning an old row', async () => {
  const { state, ...payload } = reviewNamed('decision_1')
  const stale = createPusharyPostgresStore({
    query: async (sql) => ({ rows: sql.startsWith('SELECT') ? [{ payload: JSON.stringify(payload), state }] : [] }),
  })
  await expect(stale.save(reviewNamed('decision_1', { approvers: [{ externalId: 'customer_2', decisionId: 'decision_2' }] }))).rejects.toThrow('kept changing')
})

let table = 0
describe.each<[string, (tableName: string) => PusharySqlReviewStore]>([
  ['node:sqlite', (tableName) => createPusharySqliteStore(sqlite, { tableName })],
  ['libSQL', (tableName) => createPusharyLibsqlStore(libsql, { tableName })],
  ['Postgres', (tableName) => createPusharyPostgresStore(postgres, { tableName })],
])('the %s review store', (_name, createStore) => {
  let store: PusharySqlReviewStore
  beforeEach(async () => {
    store = createStore(`reviews_${table += 1}`)
    await store.setup()
  })

  it('keeps its reviews when setup runs again on the next deploy', async () => {
    await store.save(reviewNamed('decision_1'))
    await store.setup()
    expect(await store.get('decision_1')).toEqual(reviewNamed('decision_1'))
    expect(await store.get('missing')).toBeNull()
  })

  it('saves the same review twice without resetting its state, and refuses a different one', async () => {
    await store.save(reviewNamed('decision_1'))
    await store.claim('decision_1', 'run_1')
    await store.save(reviewNamed('decision_1'))
    expect((await store.get('decision_1'))?.state).toBe('resuming')
    await expect(store.save(reviewNamed('decision_1', { externalId: 'someone_else' }))).rejects.toThrow('different review')
    expect((await store.get('decision_1'))?.externalId).toBe('customer_1')
  })

  it('updates who was asked on a waiting review, and changes nothing else', async () => {
    const ana = { externalId: 'customer_1', decisionId: 'decision_1' }
    const ben = { externalId: 'customer_2', decisionId: 'decision_2' }
    await store.save(reviewNamed('decision_1'))
    await store.save(reviewNamed('decision_1', { approvers: [ana] }))
    await store.save(reviewNamed('decision_1', { approvers: [ben] }))
    expect(await store.get('decision_1')).toEqual(reviewNamed('decision_1', { approvers: [ana, ben] }))
    await store.save(reviewNamed('decision_1'))
    expect((await store.get('decision_1'))?.approvers).toEqual([ana, ben])
    await store.claim('decision_1', 'run_1')
    await store.save(reviewNamed('decision_1', { approvers: [ana] }))
    expect(await store.get('decision_1')).toEqual(reviewNamed('decision_1', { approvers: [ana, ben], state: 'resuming' }))
  })

  it('keeps everyone when several workers add people at once', async () => {
    const people = Array.from({ length: 8 }, (_, index) => ({ externalId: `customer_${index}`, decisionId: `decision_${index}` }))
    await Promise.all(people.map((person) => store.save(reviewNamed('decision_1', { approvers: [person] }))))
    const saved = (await store.get('decision_1'))?.approvers ?? []
    expect(saved.map(({ decisionId }) => decisionId).sort()).toEqual(people.map(({ decisionId }) => decisionId))
  })

  it('lets one of many workers claim a decision', async () => {
    await store.save(reviewNamed('decision_1'))
    const claims = await Promise.all(Array.from({ length: 8 }, () => store.claim('decision_1', 'run_1')))
    expect(claims.filter((claim) => claim === 'claimed')).toHaveLength(1)
    expect(claims.filter((claim) => claim === 'busy')).toHaveLength(7)
  })

  it('allows one active resume per run, and frees the run when it completes', async () => {
    await store.save(reviewNamed('decision_1'))
    await store.save(reviewNamed('decision_2', { externalId: 'customer_2' }))
    await store.save(reviewNamed('decision_3', { runId: 'run_2' }))
    expect(await store.claim('decision_1', 'run_1')).toBe('claimed')
    expect(await store.claim('decision_2', 'run_1')).toBe('busy')
    expect(await store.claim('decision_3', 'run_2')).toBe('claimed')
    await store.finish('decision_1', 'completed')
    expect(await store.claim('decision_1', 'run_1')).toBe('settled')
    expect(await store.claim('decision_2', 'run_1')).toBe('claimed')
  })

  it('keeps a run closed after an uncertain resume', async () => {
    await store.save(reviewNamed('decision_1'))
    await store.save(reviewNamed('decision_2', { externalId: 'customer_2' }))
    await store.claim('decision_1', 'run_1')
    await store.finish('decision_1', 'uncertain', 'connection lost')
    expect(await store.claim('decision_1', 'run_1')).toBe('busy')
    expect(await store.claim('decision_2', 'run_1')).toBe('busy')
  })

  it('lists the runs that need a person, with the reason', async () => {
    await store.save(reviewNamed('decision_1'))
    await store.save(reviewNamed('decision_2', { runId: 'run_2' }))
    await store.save(reviewNamed('decision_3', { runId: 'run_3' }))
    expect(await store.listUnresolved()).toEqual([])
    await store.claim('decision_1', 'run_1')
    await store.claim('decision_2', 'run_2')
    await store.finish('decision_2', 'uncertain', 'connection lost')
    const unresolved = await store.listUnresolved()
    expect(unresolved.map(({ review, reason }) => [review.decisionId, review.state, reason]).sort()).toEqual([
      ['decision_1', 'resuming', null], ['decision_2', 'uncertain', 'connection lost'],
    ])
    expect(Date.parse(unresolved[0].updatedAt)).not.toBeNaN()
  })

  it('supersedes only a pending review, without holding up the run', async () => {
    await store.save(reviewNamed('decision_1'))
    await store.save(reviewNamed('decision_2'))
    await store.claim('decision_1', 'run_1')
    await store.supersede('decision_1', 'too late')
    await store.supersede('decision_2', 'Another approver answered first.')
    expect((await store.get('decision_1'))?.state).toBe('resuming')
    expect((await store.get('decision_2'))?.state).toBe('stale')
    expect((await store.listUnresolved()).map(({ review }) => review.decisionId)).toEqual(['decision_1'])
  })

  it('refuses a claim under another run, and a finish nobody claimed', async () => {
    await store.save(reviewNamed('decision_1'))
    expect(await store.claim('decision_1', 'run_other')).toBe('settled')
    await expect(store.finish('decision_1', 'completed')).rejects.toThrow('no longer claimed')
    expect((await store.get('decision_1'))?.state).toBe('pending')
  })

  it('lists one call, and pages through what is still pending', async () => {
    for (const name of ['decision_3', 'decision_1', 'decision_2']) await store.save(reviewNamed(name))
    await store.save(reviewNamed('decision_4', { toolCallId: 'call_2' }))
    expect((await store.listForCall('run_1', 'call_1')).map((review) => review.decisionId)).toEqual(['decision_1', 'decision_2', 'decision_3'])
    await store.claim('decision_1', 'run_1')
    const first = await store.listPending({ limit: 2 })
    expect(first.map((review) => review.decisionId)).toEqual(['decision_2', 'decision_3'])
    expect((await store.listPending({ after: 'decision_3', limit: 2 })).map((review) => review.decisionId)).toEqual(['decision_4'])
  })
})

it('reports a database failure instead of calling the run busy', async () => {
  const store = createPusharyPostgresStore({
    query: async (sql) => {
      if (sql.startsWith('UPDATE')) throw new Error('connection refused')
      return { rows: [] }
    },
  })
  await expect(store.claim('decision_1', 'run_1')).rejects.toThrow('connection refused')
})

it('refuses a table name that could change the statement', () => {
  expect(() => pusharyReviewTableSql({ tableName: 'reviews; DROP TABLE users' })).toThrow('tableName')
  expect(() => createPusharySqliteStore(sqlite, { tableName: 'a"b' })).toThrow('tableName')
  expect(pusharyReviewTableSql({ tableName: 'app.reviews' })[1]).toContain('app_reviews_call ON app.reviews')
})
