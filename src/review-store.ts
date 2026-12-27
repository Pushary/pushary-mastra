import { z } from 'zod'
import { mergeApprovers, pusharyAgentReviewSchema, type PusharyAgentReview, type PusharyCompleteReviewStore } from './deferred'
import { fingerprintPusharyAction } from './questions'

type SqlValue = string | number
type RunSql = (sql: string, values: readonly SqlValue[]) => Promise<readonly unknown[]>

/** A `pg` Pool or Client, or anything with the same `query`. */
export interface PusharyPostgresClient {
  query(sql: string, values: SqlValue[]): Promise<{ rows: unknown[] }>
}

/** A client from `@libsql/client`, for a local file or Turso. */
export interface PusharyLibsqlClient {
  execute(statement: { sql: string; args: SqlValue[] }): Promise<{ rows: unknown[] }>
}

/** `DatabaseSync` from `node:sqlite`, or a `better-sqlite3` database. */
export interface PusharySqliteDatabase {
  exec(sql: string): unknown
  prepare(sql: string): { all(...values: SqlValue[]): unknown[] }
}

export interface PusharyReviewStoreOptions {
  /** Default `pushary_reviews`. May name a schema, as in `app.pushary_reviews`. */
  readonly tableName?: string
}

export interface UnresolvedPusharyReview {
  readonly review: PusharyAgentReview
  readonly reason: string | null
  /** When the review last changed, as an ISO 8601 time. */
  readonly updatedAt: string
}

export interface PusharySqlReviewStore extends PusharyCompleteReviewStore {
  /** Create the table if it is missing. Run it when you deploy, not on the first request. */
  setup(): Promise<void>
  /**
   * Reviews whose action may or may not have run: the resume failed, or the server stopped during it.
   * They are never retried for you. A recent `resuming` review can still be in progress.
   */
  listUnresolved(): Promise<readonly UnresolvedPusharyReview[]>
}

const DEFAULT_TABLE_NAME = 'pushary_reviews'
const tableNameSchema = z.string().max(40).regex(
  /^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)?$/,
  'Pushary: tableName may hold lowercase letters, digits and underscores, with an optional schema name.',
)
const storedReviewSchema = z.object({ payload: z.string(), state: pusharyAgentReviewSchema.shape.state })
const storedStateSchema = storedReviewSchema.pick({ state: true })
const storedOutcomeSchema = z.object({ reason: z.string().nullable(), updated_at: z.string() })

const MAX_SAVE_ATTEMPTS = 20
const POSTGRES_UNIQUE_VIOLATION = '23505'
const ACTIVE_STATES = "('resuming', 'uncertain')"

/** The statements `setup()` runs, for a migration file of your own. */
export const pusharyReviewTableSql = (options: PusharyReviewStoreOptions = {}): readonly string[] => {
  const table = tableNameSchema.parse(options.tableName ?? DEFAULT_TABLE_NAME)
  const indexName = table.replace('.', '_')
  return [
    `CREATE TABLE IF NOT EXISTS ${table} (
      decision_id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      tool_call_id TEXT NOT NULL,
      payload TEXT NOT NULL,
      state TEXT NOT NULL,
      reason TEXT,
      updated_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS ${indexName}_call ON ${table} (run_id, tool_call_id)`,
    `CREATE INDEX IF NOT EXISTS ${indexName}_pending ON ${table} (state, decision_id)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS ${indexName}_one_active_per_run ON ${table} (run_id) WHERE state IN ${ACTIVE_STATES}`,
  ]
}

const reviewOf = (row: unknown): PusharyAgentReview => {
  const { payload, state } = storedReviewSchema.parse(row)
  return pusharyAgentReviewSchema.parse({ ...JSON.parse(payload), state })
}

const identityOf = (review: PusharyAgentReview): string =>
  fingerprintPusharyAction({ ...review, state: 'pending', approvers: [] })

const sameReview = (left: PusharyAgentReview, right: PusharyAgentReview): boolean =>
  identityOf(left) === identityOf(right)

const databaseErrorSchema = z.object({ code: z.string().optional(), message: z.string() })

/** Only the index that allows one active review per run can reject a claim. */
const lostToAnotherClaim = (error: unknown): boolean => {
  const parsed = databaseErrorSchema.safeParse(error)
  return parsed.success && (parsed.data.code === POSTGRES_UNIQUE_VIOLATION || /unique constraint/i.test(parsed.data.message))
}

const createSqlReviewStore = (run: RunSql, options: PusharyReviewStoreOptions): PusharySqlReviewStore => {
  const table = tableNameSchema.parse(options.tableName ?? DEFAULT_TABLE_NAME)
  const now = (): string => new Date().toISOString()

  const get = async (decisionId: string): Promise<PusharyAgentReview | null> => {
    const [row] = await run(`SELECT payload, state FROM ${table} WHERE decision_id = ?`, [decisionId])
    return row === undefined ? null : reviewOf(row)
  }

  const saveWithin = async (attempts: number, review: PusharyAgentReview): Promise<void> => {
    if (attempts === 0) throw new Error('Pushary: the review kept changing while it was saved. Save it again.')
    const parsed = pusharyAgentReviewSchema.parse(review)
    await run(
      `INSERT INTO ${table} (decision_id, run_id, tool_call_id, payload, state, updated_at)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (decision_id) DO NOTHING RETURNING decision_id`,
      [parsed.decisionId, parsed.runId, parsed.toolCallId, JSON.stringify(parsed), parsed.state, now()],
    )
    const [row] = await run(`SELECT payload, state FROM ${table} WHERE decision_id = ?`, [parsed.decisionId])
    const saved = row === undefined ? null : reviewOf(row)
    if (!saved || !sameReview(saved, parsed)) throw new Error('Pushary: a different review is already saved for this decision.')
    const savedApprovers = saved.approvers ?? []
    const approvers = mergeApprovers(savedApprovers, parsed.approvers ?? [])
    if (saved.state !== 'pending' || approvers.length === savedApprovers.length) return
    const added = await run(
      `UPDATE ${table} SET payload = ?, updated_at = ? WHERE decision_id = ? AND state = 'pending' AND payload = ? RETURNING decision_id`,
      [JSON.stringify({ ...saved, approvers }), now(), parsed.decisionId, storedReviewSchema.parse(row).payload],
    )
    if (added.length === 0) return saveWithin(attempts - 1, review)
  }

  const save = (review: PusharyAgentReview): Promise<void> => saveWithin(MAX_SAVE_ATTEMPTS, review)

  const claimPending = async (decisionId: string, runId: string): Promise<boolean> => {
    try {
      const claimed = await run(
        `UPDATE ${table} SET state = 'resuming', updated_at = ? WHERE decision_id = ? AND run_id = ? AND state = 'pending'
          AND NOT EXISTS (SELECT 1 FROM ${table} AS active WHERE active.run_id = ? AND active.state IN ${ACTIVE_STATES})
          RETURNING decision_id`,
        [now(), decisionId, runId, runId],
      )
      return claimed.length === 1
    } catch (error) {
      if (lostToAnotherClaim(error)) return false
      throw error
    }
  }

  return {
    async setup() {
      for (const statement of pusharyReviewTableSql(options)) await run(statement, [])
    },
    save,
    get,
    async claim(decisionId, runId) {
      if (await claimPending(decisionId, runId)) return 'claimed'
      const [row] = await run(`SELECT state FROM ${table} WHERE decision_id = ? AND run_id = ?`, [decisionId, runId])
      if (row === undefined) return 'settled'
      const { state } = storedStateSchema.parse(row)
      return state === 'completed' || state === 'stale' ? 'settled' : 'busy'
    },
    async finish(decisionId, state, reason) {
      const finished = await run(
        `UPDATE ${table} SET state = ?, reason = NULLIF(?, ''), updated_at = ? WHERE decision_id = ? AND state = 'resuming' RETURNING decision_id`,
        [state, reason ?? '', now(), decisionId],
      )
      if (finished.length !== 1) throw new Error('Pushary: this review is no longer claimed.')
    },
    async supersede(decisionId, reason) {
      await run(
        `UPDATE ${table} SET state = 'stale', reason = ?, updated_at = ? WHERE decision_id = ? AND state = 'pending' RETURNING decision_id`,
        [reason, now(), decisionId],
      )
    },
    async listForCall(runId, toolCallId) {
      const rows = await run(`SELECT payload, state FROM ${table} WHERE run_id = ? AND tool_call_id = ? ORDER BY decision_id`, [runId, toolCallId])
      return rows.map(reviewOf)
    },
    async listPending({ after, limit }) {
      const rows = await run(
        `SELECT payload, state FROM ${table} WHERE state = 'pending' AND decision_id > ? ORDER BY decision_id LIMIT ?`,
        [after ?? '', limit],
      )
      return rows.map(reviewOf)
    },
    async listUnresolved() {
      const rows = await run(
        `SELECT payload, state, reason, updated_at FROM ${table} WHERE state IN ${ACTIVE_STATES} ORDER BY updated_at`,
        [],
      )
      return rows.map((row) => {
        const { reason, updated_at: updatedAt } = storedOutcomeSchema.parse(row)
        return { review: reviewOf(row), reason, updatedAt }
      })
    },
  }
}

const numberPlaceholders = (sql: string): string => {
  let position = 0
  return sql.replace(/\?/g, () => `$${position += 1}`)
}

/** Reviews in Postgres. Safe with several servers and with a transaction pooler. */
export const createPusharyPostgresStore = (client: PusharyPostgresClient, options: PusharyReviewStoreOptions = {}): PusharySqlReviewStore =>
  createSqlReviewStore(async (sql, values) => (await client.query(numberPlaceholders(sql), [...values])).rows, options)

/** Reviews in libSQL or Turso, the storage most Mastra projects start with. */
export const createPusharyLibsqlStore = (client: PusharyLibsqlClient, options: PusharyReviewStoreOptions = {}): PusharySqlReviewStore =>
  createSqlReviewStore(async (sql, values) => (await client.execute({ sql, args: [...values] })).rows, options)

/** Reviews in a SQLite file. Set a busy timeout when several processes share the file. */
export const createPusharySqliteStore = (database: PusharySqliteDatabase, options: PusharyReviewStoreOptions = {}): PusharySqlReviewStore =>
  createSqlReviewStore(async (sql, values) => {
    if (sql.startsWith('CREATE')) {
      database.exec(sql)
      return []
    }
    return database.prepare(sql).all(...values)
  }, options)
