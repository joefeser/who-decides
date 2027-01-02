/* Postgres RunStore adapter (hosted demo). Same tables/columns/queries as the
 * SQLite adapter, translated to Postgres DDL and pg.Pool. Composite atomicity
 * lives INSIDE adapters by design (store.ts header): here that means real
 * async transactions with transaction-scoped advisory locks instead of the
 * synchronous BEGIN IMMEDIATE blocks.
 *
 * SEMANTIC CHOICE (conservative, PR-reviewed): ensureActiveRun serializes its
 * check-then-act with pg_advisory_xact_lock keyed on the tenant, mirroring
 * SQLite's BEGIN IMMEDIATE write-slot exactly — the loser waits, then sees
 * the winner's active run and returns it, never inserting a second one.
 * SELECT ... FOR UPDATE alone cannot do this (no row to lock when no active
 * run exists), and SERIALIZABLE would need a retry loop; the advisory lock
 * auto-releases at COMMIT/ROLLBACK so no lock-lizard cleanup is required.
 * acquireDecisionIntent needs no lock at all: a single
 * UPDATE ... WHERE decision_json IS NULL (returning whether it won) is
 * atomic under MVCC, and the loser re-reads the stored intent.
 *
 * The artifacts table adds a seq IDENTITY column: Postgres has no rowid, and
 * listArtifacts must return insertion order (the console renders the
 * timeline in write order, as SQLite's ORDER BY rowid does). */
import type { Pool, PoolClient } from 'pg'
import { createPostgresPool, withPostgresTransaction } from './pg-pool'
import { coordinationKeyFromEnvelopeJson } from './store'
import type { RunStore, RunRow, NewRun, EnqueueBridgeRunResult, ArchiveTenantRunsOptions, StoredArtifact, ArtifactRow, DecisionIntentRow, FullRunRow, NewOutboxOp, OutboxOpRow, OutboxOpStatus, OutboxAttemptPrior } from './store'

/** Connection config: an explicit connectionString wins; otherwise the
 * WD_PG_URL / DATABASE_URL environment is used ONLY when the caller passed
 * no discrete fields (pg would let a connectionString override discrete
 * fields, so honoring the URL first could silently redirect an explicit
 * { host, database } to the ambient database); otherwise discrete fields,
 * then pg's own PG* env defaults. */
export type PostgresStoreConfig = {
  connectionString?: string
  host?: string
  port?: number
  user?: string
  password?: string
  database?: string
  /** Pool size per store instance. The engine holds one run store + one
   * receipt store; two pools of 5 covers the console and its tests. */
  max?: number
}

export function resolvePostgresConfig(overrides: PostgresStoreConfig = {}): PostgresStoreConfig {
  if (overrides.connectionString) {
    return { ...overrides, connectionString: overrides.connectionString }
  }
  const hasDiscrete = overrides.host !== undefined || overrides.port !== undefined
    || overrides.user !== undefined || overrides.password !== undefined || overrides.database !== undefined
  const environmentUrl = process.env.WD_PG_URL || process.env.DATABASE_URL
  if (!hasDiscrete && environmentUrl) {
    return { ...overrides, connectionString: environmentUrl }
  }
  // Each WD_PG_* field is independent; host may legitimately come from
  // pg's PGHOST/default while database, user, or port comes from WD_PG_*.
  return {
    ...overrides,
    host: overrides.host ?? process.env.WD_PG_HOST,
    port: overrides.port ?? (process.env.WD_PG_PORT ? Number(process.env.WD_PG_PORT) : undefined),
    user: overrides.user ?? process.env.WD_PG_USER,
    password: overrides.password ?? process.env.WD_PG_PASSWORD,
    database: overrides.database ?? process.env.WD_PG_DATABASE,
  }
}

/** Advisory-lock class ids namespacing this app's locks so they cannot
 * collide with other advisory users in a shared cluster. LOCK_MIGRATE
 * (plain 0 member) serializes schema DDL; the receipt store shares it. */
const LOCK_ENSURE_ACTIVE = 7001
const LOCK_MIGRATE = 7003

export class PostgresRunStore implements RunStore {
  private readonly pool: Pool
  private closed: Promise<void> | undefined

  constructor(config: PostgresStoreConfig = {}) {
    const resolved = resolvePostgresConfig(config)
    this.pool = createPostgresPool(resolved)
  }

  async initialize(): Promise<void> {
    // Same tables/columns as sqlite-run-store's initialize(), Postgres DDL.
    // Additive in place: pre-column databases gain the columns without a
    // rewrite (Postgres supports ADD COLUMN IF NOT EXISTS). All DDL runs
    // under the shared database-wide migration lock (LOCK_MIGRATE): CREATE
    // TABLE IF NOT EXISTS is not race-free across concurrent first-starts,
    // and a lost catalog race would reject an engine's ready promise.
    await this.withTx(async client => {
      await client.query('SELECT pg_advisory_xact_lock($1, 0)', [LOCK_MIGRATE])
      await client.query(`
        CREATE TABLE IF NOT EXISTS runs (
          id TEXT PRIMARY KEY,
          state TEXT NOT NULL,
          tenant_id TEXT NOT NULL DEFAULT 'default',
          invocation_a TEXT,
          invocation_b TEXT,
          started_at TEXT,
          completed_at TEXT,
          phase_changed_at TEXT NOT NULL,
          decision_json TEXT,
          receipt_json TEXT,
          effect_json TEXT,
          replay_json TEXT,
          milestones_json TEXT,
          run_kind TEXT NOT NULL DEFAULT 'native',
          coordination_key TEXT,
          archived INTEGER NOT NULL DEFAULT 0,
          seq BIGINT GENERATED ALWAYS AS IDENTITY
        );
        CREATE TABLE IF NOT EXISTS artifacts (
          run_id TEXT NOT NULL,
          tenant_id TEXT NOT NULL DEFAULT 'default',
          name TEXT NOT NULL,
          kind TEXT NOT NULL,
          valid INTEGER NOT NULL,
          json TEXT NOT NULL,
          seq BIGINT GENERATED ALWAYS AS IDENTITY,
          PRIMARY KEY (run_id, name)
        );
        CREATE TABLE IF NOT EXISTS outbox_ops (
          run_id TEXT NOT NULL,
          op_key TEXT NOT NULL,
          kind TEXT NOT NULL,
          target_system TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          result_json TEXT,
          created_at TEXT NOT NULL,
          dispatched_at TEXT,
          resolved_at TEXT,
          claim_owner TEXT,
          claimed_at TEXT,
          seq BIGINT GENERATED ALWAYS AS IDENTITY,
          PRIMARY KEY (run_id, op_key)
        );
        ALTER TABLE runs ADD COLUMN IF NOT EXISTS execution_mode TEXT NOT NULL DEFAULT 'deterministic';
        ALTER TABLE runs ADD COLUMN IF NOT EXISTS run_kind TEXT NOT NULL DEFAULT 'native';
        ALTER TABLE runs ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'default';
        ALTER TABLE outbox_ops ADD COLUMN IF NOT EXISTS claim_owner TEXT;
        ALTER TABLE outbox_ops ADD COLUMN IF NOT EXISTS claimed_at TEXT;
        ALTER TABLE runs ADD COLUMN IF NOT EXISTS archived INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE runs ADD COLUMN IF NOT EXISTS coordination_key TEXT;
        ALTER TABLE runs ADD COLUMN IF NOT EXISTS seq BIGINT GENERATED ALWAYS AS IDENTITY;
        ALTER TABLE artifacts ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'default';
        -- Insertion order for pre-identity tables: backfills existing rows.
        ALTER TABLE artifacts ADD COLUMN IF NOT EXISTS seq BIGINT GENERATED ALWAYS AS IDENTITY;
      `)
      await this.backfillLegacyBridgeCoordinationKeys(client)
    })
  }

  /** Backfills coordination_key for unarchived bridge rows whose key is NULL
   * (pre-upgrade rows or rows written by an older process). Returns the number
   * of unarchived bridge rows in scope whose key could not be derived. */
  private async backfillLegacyBridgeCoordinationKeys(client: PoolClient, tenantId?: string, excludeRunId?: string): Promise<number> {
    const result = tenantId === undefined
      ? await client.query(`
          SELECT r.id, a.json
          FROM runs r
          LEFT JOIN artifacts a ON a.run_id = r.id AND a.tenant_id = r.tenant_id AND a.name = 'decision-request'
          WHERE r.archived = 0 AND r.run_kind = 'bridge' AND r.coordination_key IS NULL
        `)
      : excludeRunId === undefined
        ? await client.query(`
            SELECT r.id, a.json
            FROM runs r
            LEFT JOIN artifacts a ON a.run_id = r.id AND a.tenant_id = r.tenant_id AND a.name = 'decision-request'
            WHERE r.archived = 0 AND r.tenant_id = $1 AND r.run_kind = 'bridge' AND r.coordination_key IS NULL
          `, [tenantId])
        : await client.query(`
            SELECT r.id, a.json
            FROM runs r
            LEFT JOIN artifacts a ON a.run_id = r.id AND a.tenant_id = r.tenant_id AND a.name = 'decision-request'
            WHERE r.archived = 0 AND r.tenant_id = $1 AND r.run_kind = 'bridge' AND r.id != $2 AND r.coordination_key IS NULL
          `, [tenantId, excludeRunId])

    let unkeyedCount = 0
    for (const row of result.rows as Array<{ id: string, json: string | null }>) {
      const key = coordinationKeyFromEnvelopeJson(row.json)
      if (key) {
        await client.query(
          'UPDATE runs SET coordination_key = $1 WHERE id = $2 AND coordination_key IS NULL',
          [key, row.id],
        )
      } else {
        unkeyedCount += 1
      }
    }
    return unkeyedCount
  }

  /** Run `body` on one client inside a real transaction, rolling back on
   * any throw. This is the Postgres counterpart of the SQLite adapter's
   * synchronous BEGIN IMMEDIATE..COMMIT blocks — the only place composite
   * atomicity can be guaranteed for a network database (store.ts header). */
  private async withTx<T>(body: (client: PoolClient) => Promise<T>): Promise<T> {
    return withPostgresTransaction(this.pool, body)
  }

  async supersedeBridgeRun(tenantId: string, priorId: string, candidate: NewRun, artifacts: StoredArtifact[]): Promise<string> {
    return this.withTx(async client => {
      await client.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [LOCK_ENSURE_ACTIVE, tenantId])
      const existing = await client.query('SELECT id FROM runs WHERE id = $1 AND tenant_id = $2', [candidate.id, tenantId])
      if (existing.rows[0]) return (existing.rows[0] as { id: string }).id
      const priorRes = await client.query(
        'SELECT id, run_kind FROM runs WHERE id = $1 AND archived = 0 AND tenant_id = $2',
        [priorId, tenantId],
      )
      const prior = priorRes.rows[0] as { id: string, run_kind: string } | undefined
      if (!prior || prior.run_kind !== 'bridge') throw new Error('RUN_CHANGED')
      const opsRes = await client.query('SELECT status FROM outbox_ops WHERE run_id = $1', [priorId])
      const ops = opsRes.rows as { status: string }[]
      if (ops.length !== 1 || ops[0].status !== 'confirmed') throw new Error('PRIOR_DELIVERY_UNCONFIRMED')
      if (candidate.tenantId !== tenantId || artifacts.some(a => a.tenantId !== tenantId || a.runId !== candidate.id)) {
        throw new Error('CYCLE_SCOPE_MISMATCH')
      }
      if (candidate.coordinationKey) {
        const unkeyed = await this.backfillLegacyBridgeCoordinationKeys(client, tenantId, priorId)
        if (unkeyed > 0) throw new Error('ACTIVE_RUN_EXISTS')
        const duplicate = await client.query(
          "SELECT 1 FROM runs WHERE archived = 0 AND tenant_id = $1 AND run_kind = 'bridge' AND id != $2 AND coordination_key = $3 LIMIT 1",
          [tenantId, priorId, candidate.coordinationKey],
        )
        if (duplicate.rowCount) throw new Error('DUPLICATE_BRIDGE_CARD')
      }
      await client.query('UPDATE runs SET archived = 1 WHERE id = $1 AND tenant_id = $2', [priorId, tenantId])
      await client.query(
        "INSERT INTO runs (id, state, tenant_id, invocation_a, started_at, phase_changed_at, milestones_json, run_kind, coordination_key) VALUES ($1, 'decision_required', $2, NULL, $3, $4, $5, 'bridge', $6)",
        [candidate.id, tenantId, candidate.startedAt, candidate.phaseChangedAt, candidate.milestonesJson, candidate.coordinationKey ?? null],
      )
      for (const a of artifacts) {
        await client.query(
          'INSERT INTO artifacts (run_id, tenant_id, name, kind, valid, json) VALUES ($1, $2, $3, $4, $5, $6)',
          [a.runId, a.tenantId, a.name, a.kind, a.valid ? 1 : 0, a.json],
        )
      }
      return candidate.id
    })
  }

  async ensureActiveRun(tenantId: string, candidate: NewRun): Promise<RunRow> {
    return this.withTx(async client => {
      // One-active-run enforced inside the transaction: the tenant-scoped
      // advisory lock blocks a concurrent caller between check and insert
      // (equivalent of BEGIN IMMEDIATE; see file header for the choice).
      await client.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [LOCK_ENSURE_ACTIVE, tenantId])
      const existing = await client.query(
        'SELECT id, state, phase_changed_at, execution_mode, run_kind FROM runs WHERE archived = 0 AND tenant_id = $1 ORDER BY started_at DESC LIMIT 1',
        [tenantId],
      )
      const active = existing.rows[0] as RunRow | undefined
      if (active && active.state !== 'completed') return active
      await client.query(
        'INSERT INTO runs (id, state, tenant_id, invocation_a, started_at, phase_changed_at, milestones_json, execution_mode, run_kind, coordination_key) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
        [candidate.id, 'provisioning', candidate.tenantId, candidate.invocationA, candidate.startedAt, candidate.phaseChangedAt, candidate.milestonesJson, candidate.executionMode ?? 'deterministic', candidate.runKind ?? 'native', candidate.coordinationKey ?? null],
      )
      return { id: candidate.id, state: 'provisioning', phase_changed_at: candidate.phaseChangedAt, execution_mode: candidate.executionMode ?? 'deterministic', run_kind: candidate.runKind ?? 'native' }
    })
  }

  async enqueueBridgeRun(tenantId: string, candidate: NewRun, coordinationKey: string, maxActive: number): Promise<EnqueueBridgeRunResult> {
    if (candidate.tenantId !== tenantId) throw new Error('TENANT_SCOPE_MISMATCH')
    const cap = Number.isFinite(maxActive) ? Math.max(0, Math.trunc(maxActive)) : 0
    return this.withTx(async client => {
      await client.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [LOCK_ENSURE_ACTIVE, tenantId])
      const nativeActive = await client.query(
        "SELECT 1 FROM runs WHERE archived = 0 AND tenant_id = $1 AND run_kind != 'bridge' AND state != 'completed' LIMIT 1",
        [tenantId],
      )
      if (nativeActive.rowCount) return { ok: false, error: 'ACTIVE_RUN_EXISTS' }
      const unkeyedLegacy = await this.backfillLegacyBridgeCoordinationKeys(client, tenantId)
      if (unkeyedLegacy > 0) return { ok: false, error: 'ACTIVE_RUN_EXISTS' }
      const duplicate = await client.query(
        "SELECT 1 FROM runs WHERE archived = 0 AND tenant_id = $1 AND run_kind = 'bridge' AND coordination_key = $2 LIMIT 1",
        [tenantId, coordinationKey],
      )
      if (duplicate.rowCount) return { ok: false, error: 'DUPLICATE_BRIDGE_CARD' }
      const countRes = await client.query(
        "SELECT COUNT(*)::int AS n FROM runs WHERE archived = 0 AND tenant_id = $1 AND run_kind = 'bridge'",
        [tenantId],
      )
      if (Number((countRes.rows[0] as { n: number } | undefined)?.n ?? 0) >= cap) {
        return { ok: false, error: 'BRIDGE_QUEUE_FULL' }
      }
      await client.query(
        "INSERT INTO runs (id, state, tenant_id, invocation_a, started_at, phase_changed_at, milestones_json, execution_mode, run_kind, coordination_key) VALUES ($1, 'provisioning', $2, NULL, $3, $4, $5, $6, 'bridge', $7)",
        [candidate.id, tenantId, candidate.startedAt, candidate.phaseChangedAt, candidate.milestonesJson, candidate.executionMode ?? 'deterministic', coordinationKey],
      )
      return {
        ok: true,
        run: {
          id: candidate.id,
          state: 'provisioning',
          phase_changed_at: candidate.phaseChangedAt,
          execution_mode: candidate.executionMode ?? 'deterministic',
          run_kind: 'bridge',
        },
      }
    })
  }

  async listActiveRuns(tenantId: string): Promise<RunRow[]> {
    const result = await this.pool.query(
      'SELECT id, state, phase_changed_at, execution_mode, run_kind FROM runs WHERE archived = 0 AND tenant_id = $1 ORDER BY seq ASC',
      [tenantId],
    )
    return result.rows as RunRow[]
  }

  async acquireDecisionIntent(runId: string, invocationB: string, decisionJson: string, outboxOp?: NewOutboxOp): Promise<DecisionIntentRow> {
    // Atomic first-writer-wins: the winner's UPDATE matches decision_json IS
    // NULL; every loser's matches nothing and re-reads the STORED intent.
    // Live rows only (invariant: archived rows are never mutated) — a reset
    // that archives between the caller's read and this write must not
    // persist an intent onto an archived audit row.
    //
    // A2's one-transaction rule: the outbox op commits in the SAME
    // transaction as the winning intent — real transaction here, the
    // counterpart of SQLite's synchronous BEGIN IMMEDIATE block.
    return this.withTx(async client => {
      const won = await client.query(
        'UPDATE runs SET invocation_b = $2, decision_json = $3 WHERE id = $1 AND decision_json IS NULL AND archived = 0',
        [runId, invocationB, decisionJson],
      )
      if ((won.rowCount ?? 0) > 0) {
        if (outboxOp) {
          // Same-key conflict is a no-op (deterministic op keys; only the
          // intent winner reaches the insert).
          await client.query(
            "INSERT INTO outbox_ops (run_id, op_key, kind, target_system, payload_json, status, created_at) VALUES ($1, $2, $3, $4, $5, 'pending', $6) ON CONFLICT (run_id, op_key) DO NOTHING",
            [outboxOp.runId, outboxOp.opKey, outboxOp.kind, outboxOp.targetSystem, outboxOp.payloadJson, new Date().toISOString()],
          )
        }
        return { decision_json: decisionJson, invocation_b: invocationB }
      }
      const stored = await client.query('SELECT decision_json, invocation_b FROM runs WHERE id = $1 AND archived = 0', [runId])
      const row = stored.rows[0] as DecisionIntentRow | undefined
      if (row?.decision_json) return row
      // A reset won; never report an unpersisted intent as accepted.
      return { decision_json: null, invocation_b: null }
    })
  }

  async getOutboxOps(runId: string): Promise<OutboxOpRow[]> {
    // ORDER BY seq = SQLite's ORDER BY rowid (enqueue order).
    const result = await this.pool.query(
      'SELECT run_id, op_key, kind, target_system, payload_json, status, result_json, created_at, dispatched_at, resolved_at, claim_owner FROM outbox_ops WHERE run_id = $1 ORDER BY seq',
      [runId],
    )
    return result.rows as OutboxOpRow[]
  }

  async claimOutboxAttempt(runId: string, opKey: string, owner: string, claimedAt: string, force = false): Promise<OutboxAttemptPrior | undefined> {
    // The claim is durable in the shared store: a second instance sharing
    // this database cannot enter the transport beside a live attempt. Force
    // takes an abandoned claim — the explicit crash-recovery verb.
    return this.withTx(async client => {
      // Under the row lock, in the claim's own transaction: a second claimer
      // waits for the first to commit, then reads what the first wrote —
      // never the snapshot its caller took before that.
      const prior = await client.query(
        'SELECT status, result_json FROM outbox_ops WHERE run_id = $1 AND op_key = $2 FOR UPDATE',
        [runId, opKey],
      )
      const result = await client.query(
        `UPDATE outbox_ops
         SET status = 'dispatched', dispatched_at = COALESCE(dispatched_at, $1), claim_owner = $2, claimed_at = $3
         WHERE run_id = $4 AND op_key = $5 AND status IN ('pending', 'dispatched', 'unknown')
           AND (claim_owner IS NULL OR claim_owner = $2${force ? ' OR TRUE' : ''})`,
        [claimedAt, owner, claimedAt, runId, opKey],
      )
      if ((result.rowCount ?? 0) === 0) return undefined
      if (!prior.rowCount) {
        // No row was there to lock, and yet the claim matched: the op was
        // inserted between the two statements. That is not a claim this
        // caller can be told about — undo it rather than commit a claim
        // reported as refused.
        throw new Error('OUTBOX_CLAIM_RACED_AN_INSERT')
      }
      const row = prior.rows[0] as { status: OutboxOpStatus, result_json: string | null }
      return { status: row.status, resultJson: row.result_json }
    })
  }

  async resolveOutboxOp(runId: string, opKey: string, status: 'confirmed' | 'unknown' | 'failed', resultJson: string, resolvedAt: string, owner: string): Promise<boolean> {
    // Unknown -> terminal is legal (a retry's explicit receiver response is
    // evidence); pending never resolves; terminal rows are immutable. The
    // claim's owner is part of the predicate: an attempt superseded by a
    // forced claim finds the row held by another and writes nothing.
    const result = await this.pool.query(
      "UPDATE outbox_ops SET status = $1, result_json = $2, resolved_at = $3, claim_owner = NULL, claimed_at = NULL WHERE run_id = $4 AND op_key = $5 AND status IN ('dispatched', 'unknown') AND claim_owner = $6",
      [status, resultJson, resolvedAt, runId, opKey, owner],
    )
    return (result.rowCount ?? 0) > 0
  }

  async getCurrentRun(tenantId: string): Promise<RunRow | undefined> {
    const result = await this.pool.query(
      'SELECT id, state, phase_changed_at, execution_mode, run_kind FROM runs WHERE archived = 0 AND tenant_id = $1 ORDER BY started_at DESC LIMIT 1',
      [tenantId],
    )
    return result.rows[0] as RunRow | undefined
  }

  async insertRun(run: NewRun): Promise<void> {
    await this.pool.query(
      'INSERT INTO runs (id, state, tenant_id, invocation_a, started_at, phase_changed_at, milestones_json, execution_mode, run_kind, coordination_key) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
      [run.id, 'provisioning', run.tenantId, run.invocationA, run.startedAt, run.phaseChangedAt, run.milestonesJson, run.executionMode ?? 'deterministic', run.runKind ?? 'native', run.coordinationKey ?? null],
    )
  }

  async markProvisioned(runId: string): Promise<boolean> {
    // Phase clock restarts on provisioning completion (see SQLite adapter).
    const result = await this.pool.query(
      "UPDATE runs SET state = 'running', phase_changed_at = $1 WHERE id = $2 AND state = 'provisioning' AND archived = 0",
      [new Date().toISOString(), runId],
    )
    return (result.rowCount ?? 0) > 0
  }

  async updateRunPhase(runId: string, expectedState: string, state: string, phaseChangedAt: string, completedAt?: string): Promise<boolean> {
    // CAS on the expected state, live rows only — a stale poller can never
    // overwrite a newer phase, and archived rows are never mutated.
    const result = completedAt !== undefined
      ? await this.pool.query(
          'UPDATE runs SET state = $1, phase_changed_at = $2, completed_at = $3 WHERE id = $4 AND state = $5 AND archived = 0',
          [state, phaseChangedAt, completedAt, runId, expectedState],
        )
      : await this.pool.query(
          'UPDATE runs SET state = $1, phase_changed_at = $2 WHERE id = $3 AND state = $4 AND archived = 0',
          [state, phaseChangedAt, runId, expectedState],
        )
    return (result.rowCount ?? 0) > 0
  }

  async getDecisionIntent(runId: string): Promise<DecisionIntentRow | undefined> {
    const result = await this.pool.query('SELECT decision_json, invocation_b FROM runs WHERE id = $1', [runId])
    return result.rows[0] as DecisionIntentRow | undefined
  }

  async finalizeDecision(runId: string, expectedState: string, state: string, phaseChangedAt: string, receiptJson: string, effectJson: string): Promise<boolean> {
    const result = await this.pool.query(
      "UPDATE runs SET state = $1, phase_changed_at = $2, receipt_json = $3, effect_json = $4, completed_at = CASE WHEN $1 = 'completed' THEN $2 ELSE completed_at END WHERE id = $5 AND state = $6 AND archived = 0",
      [state, phaseChangedAt, receiptJson, effectJson, runId, expectedState],
    )
    return (result.rowCount ?? 0) > 0
  }

  async storeArtifact(artifact: StoredArtifact): Promise<void> {
    // First-writer-wins: committed audit artifacts are immutable.
    await this.pool.query(
      'INSERT INTO artifacts (run_id, tenant_id, name, kind, valid, json) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (run_id, name) DO NOTHING',
      [artifact.runId, artifact.tenantId, artifact.name, artifact.kind, artifact.valid ? 1 : 0, artifact.json],
    )
  }

  async listArtifacts(runId: string, tenantId: string): Promise<ArtifactRow[]> {
    // ORDER BY seq = SQLite's ORDER BY rowid (insertion order).
    const result = await this.pool.query(
      'SELECT name, kind, valid FROM artifacts WHERE run_id = $1 AND tenant_id = $2 ORDER BY seq',
      [runId, tenantId],
    )
    return result.rows as ArtifactRow[]
  }

  async getRunRow(runId: string): Promise<FullRunRow | undefined> {
    const result = await this.pool.query('SELECT * FROM runs WHERE id = $1', [runId])
    return result.rows[0] as FullRunRow | undefined
  }

  async getArtifactJson(runId: string, name: string): Promise<string | undefined> {
    const result = await this.pool.query('SELECT json FROM artifacts WHERE run_id = $1 AND name = $2', [runId, name])
    return (result.rows[0] as { json: string } | undefined)?.json
  }

  async persistReplayProbe(runId: string, replayJson: string): Promise<void> {
    await this.pool.query('UPDATE runs SET replay_json = $1 WHERE id = $2 AND archived = 0', [replayJson, runId])
  }

  async archiveTenantRuns(tenantId: string, options?: ArchiveTenantRunsOptions): Promise<void> {
    await this.withTx(async client => {
      // Mirrors the SQLite rule: a resuming AgentCore run blocks reset only
      // while its agent-resume confirmation artifact exists — a stuck run
      // with no confirmation has no repair evidence, so reset is its only
      // recovery and must stay available.
      // Serialize against intake/reopen AND decision acquisition BEFORE any
      // check: acquiring LOCK_ENSURE_ACTIVE prevents a concurrent bridge
      // intake or reopen from inserting a new card after our snapshot, and
      // locking live rows forces any in-flight decision transaction to finish
      // (or wait) before this archive checks outbox obligations.
      await client.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [LOCK_ENSURE_ACTIVE, tenantId])
      const activeRows = await client.query<{ id: string, run_kind: string, state: string }>(
        'SELECT id, run_kind, state FROM runs WHERE tenant_id = $1 AND archived = 0 FOR UPDATE',
        [tenantId],
      )
      if (options?.expectedRunIds !== undefined) {
        const expected = new Set(options.expectedRunIds)
        const unexpected = activeRows.rows.some(
          row => (row.run_kind === 'bridge' || row.state !== 'completed') && !expected.has(row.id),
        )
        if (unexpected) throw new Error('SESSION_CHANGED')
      }
      const pending = await client.query(
        `SELECT 1 FROM runs r WHERE r.tenant_id = $1 AND r.archived = 0 AND r.decision_json IS NOT NULL
         AND (r.state = 'decision_required' OR (r.state = 'resuming' AND r.execution_mode = 'agentcore'
         AND EXISTS (SELECT 1 FROM artifacts a WHERE a.run_id = r.id AND a.name = 'agent-resume'))) LIMIT 1`,
        [tenantId])
      if (pending.rowCount) throw new Error('DECISION_IN_PROGRESS')
      // The bridge guard rides the SAME transaction as the archive: a
      // decision committing between a separate check and this update would
      // strand its outbound obligation behind RUN_CHANGED.
      const unresolved = await client.query(
        `SELECT 1 FROM outbox_ops o JOIN runs r ON r.id = o.run_id
         WHERE r.tenant_id = $1 AND r.archived = 0 AND r.run_kind = 'bridge'
           AND o.status IN ('pending', 'dispatched', 'unknown') LIMIT 1`,
        [tenantId])
      if (unresolved.rowCount) throw new Error('BRIDGE_OPS_UNRESOLVED')
      await client.query('UPDATE runs SET archived = 1 WHERE tenant_id = $1', [tenantId])
    })
  }

  async retractProvisioningRun(runId: string): Promise<boolean> {
    const result = await this.pool.query(
      "UPDATE runs SET archived = 1 WHERE id = $1 AND state = 'provisioning' AND archived = 0",
      [runId],
    )
    return (result.rowCount ?? 0) > 0
  }

  async close(): Promise<void> {
    // Idempotent: shutdown paths can close the same store twice (two engine
    // instances sharing one store, engine close + process exit), and pg-pool
    // throws on a second end().
    this.closed ??= this.pool.end()
    await this.closed
  }
}
