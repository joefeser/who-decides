/* Adversarial adapter regressions. Every database connection is test-gated. */
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { execFile } from 'node:child_process'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Pool } from 'pg'
import { PostgresRunStore, resolvePostgresConfig } from './pg-run-store'
import { PostgresReceiptStore } from './pg-receipt-store'
import { createPostgresPool, withPostgresTransaction } from './pg-pool'
import { CONSUMPTION_SCHEMA, decisionDigest, type DecisionRecord } from '../../consumption/store'
import { WD_TEST_PG_URL, skipWhenNoPostgres, pgConfig, pgQuery } from '../../pg-test-env'

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const decision = (): DecisionRecord => ({ decisionId: randomUUID(), chosenOption: 'defer', rationale: 'review',
  decidedAt: new Date().toISOString(), decisionRequestId: randomUUID(), permittedAction: 'defer' })
const candidate = (tenantId: string) => ({ id: randomUUID(), tenantId, invocationA: randomUUID(),
  startedAt: new Date().toISOString(), phaseChangedAt: new Date().toISOString(), milestonesJson: '[]' })
function configWithOptions(options: string, name: string = randomUUID()) {
  const url = new URL(WD_TEST_PG_URL!)
  url.searchParams.set('options', options)
  url.searchParams.set('application_name', name)
  return { connectionString: url.toString(), max: 1 }
}
async function waitForLock(classId: number, count = 1) {
  for (let i = 0; i < 200; i++) {
    const result = await pgQuery('SELECT count(*)::int AS n FROM pg_locks WHERE locktype = $1 AND classid = $2 AND NOT granted', ['advisory', classId])
    if (Number(result.rows[0].n) >= count) return
    await delay(10)
  }
  assert.fail(`expected ${count} blocked advisory lock(s) in class ${classId}`)
}

test('discrete WD_PG fields do not require WD_PG_HOST', () => {
  const keys = ['WD_PG_URL', 'DATABASE_URL', 'WD_PG_HOST', 'WD_PG_PORT', 'WD_PG_USER', 'WD_PG_PASSWORD', 'WD_PG_DATABASE']
  const saved = keys.map(key => process.env[key])
  try {
    keys.forEach(key => delete process.env[key])
    Object.assign(process.env, { WD_PG_PORT: '6543', WD_PG_USER: 'wd-user', WD_PG_PASSWORD: 'test-only', WD_PG_DATABASE: 'wd-db' })
    const config = resolvePostgresConfig()
    assert.equal(config.port, 6543)
    assert.equal(config.user, 'wd-user')
    assert.equal(config.password, 'test-only')
    assert.equal(config.database, 'wd-db')
    assert.equal(config.host, undefined)
    process.env.WD_PG_URL = ''
    process.env.DATABASE_URL = 'postgres://fallback/db'
    assert.equal(resolvePostgresConfig().connectionString, 'postgres://fallback/db')
  } finally {
    keys.forEach((key, i) => { if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i] })
  }
})

if (skipWhenNoPostgres('store-review-pg suite')) {
  test('archive serializes against a committed decision op under READ COMMITTED', async () => {
    const tenant = randomUUID()
    const store = new PostgresRunStore(pgConfig())
    await store.initialize()
    const run = await store.ensureActiveRun(tenant, { ...candidate(tenant), runKind: 'bridge' as const })
    const op = { runId: run.id, opKey: `wd:${run.id}:answer`, kind: 'answer' as const, targetSystem: 'chopin', payloadJson: '{"tool":"answer_decision"}' }
    const holder = new Pool(pgConfig())
    const client = await holder.connect()
    try {
      // The decision commits its op first; an external holder then pins the
      // run row so the archive visibly queues on its leading FOR UPDATE
      // instead of slipping a check past the committed op.
      const decided = await store.acquireDecisionIntent(run.id, 'inv-b', '{"choice":"approve"}', op)
      assert.ok(decided.decision_json)
      await client.query('BEGIN')
      await client.query('SELECT id FROM runs WHERE id = $1 FOR UPDATE', [run.id])
      const archiving = store.archiveTenantRuns(tenant)
      await delay(50)
      await client.query('COMMIT')
      await assert.rejects(() => archiving, /BRIDGE_OPS_UNRESOLVED/)
    } finally {
      await client.query('ROLLBACK').catch(() => {})
      client.release()
      await holder.end()
      await store.close()
    }
  })

  test('a claim reports the state it replaced, as the store held it', async () => {
    const tenant = randomUUID()
    const store = new PostgresRunStore(pgConfig())
    await store.initialize()
    try {
      const run = await store.ensureActiveRun(tenant, { ...candidate(tenant), runKind: 'bridge' as const })
      const opKey = `wd:${run.id}:answer`
      await store.acquireDecisionIntent(run.id, 'inv-b', '{"choice":"approve"}', { runId: run.id, opKey, kind: 'answer', targetSystem: 'chopin', payloadJson: '{"tool":"answer_decision"}' })
      assert.deepEqual(await store.claimOutboxAttempt(run.id, opKey, 'owner-a', 't1'), { status: 'pending', resultJson: null })
      // Held by owner-a: another owner is refused and learns nothing.
      assert.equal(await store.claimOutboxAttempt(run.id, opKey, 'owner-b', 't2'), undefined)
      assert.equal(await store.claimOutboxAttempt(run.id, 'missing-op', 'owner-b', 't2'), undefined)
      const resultJson = JSON.stringify({ outcome: 'unknown', detail: 'response lost', sent: true })
      // Only the owner of the live claim resolves it.
      assert.equal(await store.resolveOutboxOp(run.id, opKey, 'unknown', resultJson, 't2a', 'owner-b'), false)
      assert.equal(await store.resolveOutboxOp(run.id, opKey, 'unknown', resultJson, 't2b', 'owner-a'), true)
      assert.deepEqual(await store.claimOutboxAttempt(run.id, opKey, 'owner-b', 't3'), { status: 'unknown', resultJson })
    } finally {
      await store.close()
    }
  })

  test('a waiting claim reads the state the first claimer committed, not one from before (READ COMMITTED)', async () => {
    const tenant = randomUUID()
    const waiter = 'wd-claim-waiter-' + randomUUID().slice(0, 8)
    const store = new PostgresRunStore(configWithOptions('-c default_transaction_isolation=READ\\ committed', waiter))
    await store.initialize()
    const holder = new Pool(pgConfig())
    const client = await holder.connect()
    try {
      const run = await store.ensureActiveRun(tenant, { ...candidate(tenant), runKind: 'bridge' as const })
      const opKey = `wd:${run.id}:answer`
      await store.acquireDecisionIntent(run.id, 'inv-b', '{"choice":"approve"}', { runId: run.id, opKey, kind: 'answer', targetSystem: 'chopin', payloadJson: '{"tool":"answer_decision"}' })

      // A first claimer holds the op row in an open transaction and, inside
      // it, resolves the op unknown — an attempt that sent and lost its
      // response, moments before committing.
      const resultJson = JSON.stringify({ outcome: 'unknown', detail: 'response lost', sent: true })
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED')
      await client.query('SELECT op_key FROM outbox_ops WHERE run_id = $1 AND op_key = $2 FOR UPDATE', [run.id, opKey])
      await client.query("UPDATE outbox_ops SET status = 'unknown', result_json = $3, claim_owner = NULL WHERE run_id = $1 AND op_key = $2", [run.id, opKey, resultJson])

      // The second claimer queues on that row, then reads what was committed.
      // It is this claimer that must be seen waiting — by its own connection
      // name — not merely some lock somewhere in the cluster.
      const queued = store.claimOutboxAttempt(run.id, opKey, 'owner-b', 't2')
      let waiting = false
      for (let i = 0; i < 500 && !waiting; i++) {
        const blocked = await pgQuery(
          'SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE l.locktype = $1 AND NOT l.granted AND a.application_name = $2',
          ['transactionid', waiter])
        waiting = Number(blocked.rows[0].n) > 0
        if (!waiting) await delay(10)
      }
      assert.equal(waiting, true, 'the second claimer waited on the row the first holds')
      await client.query('COMMIT')
      assert.deepEqual(await queued, { status: 'unknown', resultJson }, 'the claim read the committed state, not the pending one it would have seen before')
    } finally {
      await client.query('ROLLBACK').catch(() => {})
      client.release()
      await holder.end()
      await store.close()
    }
  })

  test('a decision racing the archive never strands its op (READ COMMITTED)', async () => {
    const store = new PostgresRunStore(pgConfig())
    await store.initialize()
    try {
      for (let i = 0; i < 20; i++) {
        const tenant = randomUUID()
        const run = await store.ensureActiveRun(tenant, { ...candidate(tenant), runKind: 'bridge' as const })
        const op = { runId: run.id, opKey: `wd:${run.id}:answer`, kind: 'answer' as const, targetSystem: 'chopin', payloadJson: '{"tool":"answer_decision"}' }
        const decision = store.acquireDecisionIntent(run.id, 'inv-b', '{"choice":"approve"}', op)
        const archive = store.archiveTenantRuns(tenant).then(() => 'ok', (err: Error) => err.message)
        const [decided, archived] = await Promise.all([decision, archive])
        if (archived === 'ok') {
          assert.equal(decided.decision_json, null, 'an archive that won must leave the decision refused')
          const stranded = await pgQuery(
            'SELECT count(*)::int AS n FROM outbox_ops o JOIN runs r ON r.id = o.run_id WHERE r.tenant_id = $1 AND r.archived = 0', [tenant])
          assert.equal(Number(stranded.rows[0].n), 0, 'no op is left recorded behind the archive')
        } else {
          assert.match(archived, /BRIDGE_OPS_UNRESOLVED|DECISION_IN_PROGRESS/)
          assert.ok(decided.decision_json, 'a refused archive must mean the decision committed')
        }
      }
    } finally {
      await store.close()
    }
  })

  test('a contended replay rechecks expiry before reading the winner', async () => {
    const store = new PostgresReceiptStore(pgConfig())
    const d = { ...decision(), expiresAt: new Date(Date.now() + 1500).toISOString() }
    await store.getReceipt(d.decisionId)
    const holder = new Pool(pgConfig())
    const client = await holder.connect()
    let pending: ReturnType<PostgresReceiptStore['claim']> | undefined
    try {
      await client.query('BEGIN')
      await client.query('SELECT pg_advisory_xact_lock(7002, hashtext($1))', [d.decisionId])
      pending = store.claim(d, 'same-successor')
      await waitForLock(7002)
      // A winner commits while the loser waits, then the approval expires.
      const receipt = { schema: CONSUMPTION_SCHEMA, receiptId: randomUUID(), decisionId: d.decisionId,
        decisionDigest: decisionDigest(d), decisionRequestId: d.decisionRequestId, permittedAction: d.permittedAction,
        successorInvocationId: 'same-successor', claimedAt: new Date().toISOString(), claimNote: 'fixture' }
      await client.query('INSERT INTO consumption_receipts VALUES ($1, $2, $3, $4, $5)',
        [d.decisionId, JSON.stringify(receipt), 'same-successor', receipt.decisionDigest, receipt.claimedAt])
      await delay(Math.max(0, Date.parse(d.expiresAt) - Date.now() + 25))
      await client.query('COMMIT')
      const result = await pending
      assert.equal(result.status, 'rejected')
      if (result.status === 'rejected') assert.equal(result.reason, 'expired')
      assert.deepEqual(await store.getReceipt(d.decisionId), receipt, 'winner history is untouched')
    } finally {
      await client.query('ROLLBACK')
      client.release()
      await pending?.catch(() => {})
      await holder.end()
      await store.close()
    }
  })

  test('pending claim snapshots the decision before any await', async () => {
    const store = new PostgresReceiptStore(pgConfig())
    const d = decision()
    await store.getReceipt(d.decisionId)
    const original = { ...d }
    const holder = new Pool(pgConfig())
    const client = await holder.connect()
    let pending: ReturnType<PostgresReceiptStore['claim']> | undefined
    try {
      await client.query('BEGIN')
      await client.query('SELECT pg_advisory_xact_lock(7002, hashtext($1))', [d.decisionId])
      pending = store.claim(d, 'successor', decisionDigest(d))
      await waitForLock(7002)
      d.permittedAction = 'different authority'
      d.expiresAt = '2000-01-01T00:00:00Z'
      await client.query('COMMIT')
      const result = await pending
      assert.equal(result.status, 'claimed')
      if (result.status === 'claimed') {
        assert.equal(result.receipt.decisionDigest, decisionDigest(original))
        assert.equal(result.receipt.permittedAction, original.permittedAction)
      }
    } finally {
      await client.query('ROLLBACK')
      client.release()
      await pending?.catch(() => {})
      await holder.end()
      await store.close()
    }
  })

  test('ensureActiveRun sees the winner even with a repeatable-read server default', async () => {
    const tenant = randomUUID()
    const stores = [0, 1].map(() => new PostgresRunStore(configWithOptions('-c default_transaction_isolation=repeatable\\ read')))
    await stores[0].initialize()
    const holder = new Pool(pgConfig())
    const client = await holder.connect()
    let pending: Promise<unknown>[] = []
    try {
      await client.query('BEGIN')
      await client.query('SELECT pg_advisory_xact_lock(7001, hashtext($1))', [tenant])
      pending = stores.map(store => store.ensureActiveRun(tenant, candidate(tenant)))
      await waitForLock(7001, 2)
      await client.query('COMMIT')
      const results = await Promise.all(pending)
      assert.deepEqual(results[0], results[1])
      assert.equal((await pgQuery('SELECT count(*)::int AS n FROM runs WHERE tenant_id = $1', [tenant])).rows[0].n, 1)
    } finally {
      await client.query('ROLLBACK')
      client.release()
      await Promise.allSettled(pending)
      await holder.end()
      await Promise.all(stores.map(store => store.close()))
    }
  })

  test('receipt schema initialization retries after a transient lock timeout', async () => {
    const store = new PostgresReceiptStore(configWithOptions('-c statement_timeout=100'))
    const holder = new Pool(pgConfig())
    const client = await holder.connect()
    try {
      await client.query('BEGIN')
      await client.query('SELECT pg_advisory_xact_lock(7003, 0)')
      await assert.rejects(store.getReceipt('missing'), { code: '57014' })
      await client.query('COMMIT')
      assert.equal(await store.getReceipt('missing'), undefined)
    } finally {
      await client.query('ROLLBACK')
      client.release()
      await holder.end()
      await store.close()
    }
  })

  test('concurrent intent and phase CAS return one winner under repeatable-read defaults', async () => {
    const stores = Array.from({ length: 8 }, () => new PostgresRunStore(configWithOptions('-c default_transaction_isolation=repeatable\\ read')))
    const run = candidate(randomUUID())
    try {
      await stores[0].initialize()
      await stores[0].insertRun(run)
      const intents = await Promise.all(stores.map((store, i) => store.acquireDecisionIntent(run.id, `inv-${i}`, JSON.stringify({ choice: i }))))
      assert.ok(intents.every(intent => JSON.stringify(intent) === JSON.stringify(intents[0])))
      const provisioned = await Promise.all(stores.map(store => store.markProvisioned(run.id)))
      assert.equal(provisioned.filter(Boolean).length, 1)
      const phases = await Promise.all(stores.map(store => store.updateRunPhase(run.id, 'running', 'decision_required', new Date().toISOString())))
      assert.equal(phases.filter(Boolean).length, 1)
      const finalized = await Promise.all(stores.map(store => store.finalizeDecision(run.id, 'decision_required', 'resuming', new Date().toISOString(), '{}', '{}')))
      assert.equal(finalized.filter(Boolean).length, 1)
      assert.equal((await stores[0].getRunRow(run.id))?.state, 'resuming')
    } finally {
      await Promise.all(stores.map(store => store.close()))
    }
  })

  test('failed transactions roll back their writes and release the only pool client', async () => {
    const pool = createPostgresPool(pgConfig(1))
    const store = new PostgresRunStore(pgConfig())
    const tenant = randomUUID()
    const run = candidate(tenant)
    try {
      await store.initialize()
      await store.insertRun(run)
      await assert.rejects(withPostgresTransaction(pool, async client => {
        await client.query('UPDATE runs SET archived = 1 WHERE id = $1', [run.id])
        await client.query('SELECT 1 / 0')
      }), { code: '22012' })
      assert.equal(pool.idleCount, 1)
      assert.equal((await store.getCurrentRun(tenant))?.id, run.id)
      assert.equal(await withPostgresTransaction(pool, async client => (await client.query('SELECT 1 AS n')).rows[0].n), 1)
    } finally {
      await store.close()
      await pool.end()
    }
  })

  test('a failed rollback discards the client instead of returning an open transaction', async () => {
    const pool = createPostgresPool(pgConfig(1))
    const failure = new Error('body failed')
    try {
      await assert.rejects(withPostgresTransaction(pool, async client => {
        const query = client.query.bind(client)
        client.query = ((...args: Parameters<typeof client.query>) => {
          if (String(args[0]) === 'ROLLBACK') return Promise.reject(new Error('rollback failed'))
          return query(...args)
        }) as typeof client.query
        throw failure
      }), error => error === failure)
      assert.equal(pool.totalCount, 0)
      assert.equal((await pool.query('SELECT 1 AS n')).rows[0].n, 1)
    } finally {
      await pool.end()
    }
  })

  test('a checked-out connection terminated between queries rejects and reconnects', async () => {
    const pool = createPostgresPool(pgConfig(1))
    try {
      await assert.rejects(withPostgresTransaction(pool, async client => {
        const pid = (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
        const disconnected = new Promise<void>(resolve => client.once('error', () => resolve()))
        await pgQuery('SELECT pg_terminate_backend($1)', [pid])
        await disconnected
      }), { code: '57P01' })
      assert.equal(pool.totalCount, 0)
      assert.equal((await pool.query('SELECT 1 AS n')).rows[0].n, 1)
    } finally {
      await pool.end()
    }
  })

  for (const kind of ['run', 'receipt']) {
    test(`${kind} pool survives an idle backend termination and reconnects`, async () => {
      const name = `review-idle-${randomUUID()}`
      const source = `
        import { PostgresRunStore } from './src/server/store/pg-run-store.ts';
        import { PostgresReceiptStore } from './src/server/store/pg-receipt-store.ts';
        import { Pool } from 'pg';
        const url = new URL(process.env.WD_TEST_PG_URL);
        url.searchParams.set('application_name', ${JSON.stringify(name)});
        const store = ${kind === 'run' ? 'new PostgresRunStore' : 'new PostgresReceiptStore'}({ connectionString: url.toString(), max: 1 });
        const query = () => ${kind === 'run' ? "store.getCurrentRun('missing')" : "store.getReceipt('missing')"};
        ${kind === 'run' ? 'await store.initialize();' : ''}
        await query();
        const killer = new Pool({ connectionString: process.env.WD_TEST_PG_URL });
        await killer.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1', [${JSON.stringify(name)}]);
        await new Promise(r => setTimeout(r, 100));
        await query();
        await store.close(); await store.close(); await killer.end();
      `
      await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source], { timeout: 10000 })
    })
  }
}

if (WD_TEST_PG_URL) {
  test('reset and intent acquisition serialize without returning unpersisted approval', async () => {
    const store = new PostgresRunStore(pgConfig())
    const tenant = randomUUID()
    try {
      await store.initialize()
      const archived = candidate(tenant)
      await store.ensureActiveRun(tenant, archived)
      await store.archiveTenantRuns(tenant)
      assert.equal((await store.acquireDecisionIntent(archived.id, 'late', '{}')).decision_json, null)
      const active = candidate(tenant)
      await store.ensureActiveRun(tenant, active)
      await store.markProvisioned(active.id)
      await store.updateRunPhase(active.id, 'running', 'decision_required', new Date().toISOString())
      assert.ok((await store.acquireDecisionIntent(active.id, 'winner', '{}')).decision_json)
      await assert.rejects(store.archiveTenantRuns(tenant), /DECISION_IN_PROGRESS/)
      assert.equal(Number((await store.getRunRow(active.id))!.archived), 0)
    } finally { await store.close() }
  })

  test('multi-card enqueueBridgeRun, listActiveRuns, and supersedeBridgeRun enforce atomicity and sibling isolation', async () => {
    const store = new PostgresRunStore(pgConfig())
    const tenant = randomUUID()
    try {
      await store.initialize()
      const c1 = { ...candidate(tenant), runKind: 'bridge' as const, invocationA: null, coordinationKey: 'key-1' }
      const c2 = { ...candidate(tenant), runKind: 'bridge' as const, invocationA: null, coordinationKey: 'key-2' }
      const c3 = { ...candidate(tenant), runKind: 'bridge' as const, invocationA: null, coordinationKey: 'key-3' }

      assert.equal((await store.enqueueBridgeRun(tenant, c1, 'key-1', 2)).ok, true)
      assert.equal((await store.enqueueBridgeRun(tenant, c2, 'key-2', 2)).ok, true)
      assert.deepEqual(await store.enqueueBridgeRun(tenant, { ...candidate(tenant), runKind: 'bridge' as const, invocationA: null }, 'key-1', 2), { ok: false, error: 'DUPLICATE_BRIDGE_CARD' })
      assert.deepEqual(await store.enqueueBridgeRun(tenant, c3, 'key-3', 2), { ok: false, error: 'BRIDGE_QUEUE_FULL' })

      const active = await store.listActiveRuns(tenant)
      assert.deepEqual(active.map(r => r.id), [c1.id, c2.id])

      // Confirm c1 outbox op and supersede ONLY c1; c2 must stay active.
      const opKey = `wd:${c1.id}:answer`
      await store.acquireDecisionIntent(c1.id, 'inv-b', '{"choice":"approve"}', { runId: c1.id, opKey, kind: 'answer', targetSystem: 'chopin', payloadJson: '{}' })
      await store.claimOutboxAttempt(c1.id, opKey, 'owner-a', new Date().toISOString())
      await store.resolveOutboxOp(c1.id, opKey, 'confirmed', '{"outcome":"confirmed"}', new Date().toISOString(), 'owner-a')

      const reopened = { ...candidate(tenant), id: `run-reopen-${randomUUID()}`, runKind: 'bridge' as const, invocationA: null, coordinationKey: 'key-1-v2' }
      const nextId = await store.supersedeBridgeRun(tenant, c1.id, reopened, [])
      assert.equal(nextId, reopened.id)

      const after = await store.listActiveRuns(tenant)
      assert.deepEqual(after.map(r => r.id).sort(), [c2.id, reopened.id].sort())
      assert.equal(Number((await store.getRunRow(c1.id))?.archived), 1)

      // Snapshot-conditional archive rejects when a newly admitted/reopened bridge card is outside expectedRunIds.
      await assert.rejects(store.archiveTenantRuns(tenant, { expectedRunIds: [c1.id, c2.id] }), /SESSION_CHANGED/)
      assert.deepEqual((await store.listActiveRuns(tenant)).map(r => r.id).sort(), [c2.id, reopened.id].sort())
      await store.archiveTenantRuns(tenant, { expectedRunIds: [c2.id, reopened.id] })
      assert.deepEqual(await store.listActiveRuns(tenant), [])

      // Legacy NULL-key bridge row is backfilled from its persisted decision-request artifact before duplicate check.
      const legacyTenant = randomUUID()
      const legacy = { ...candidate(legacyTenant), runKind: 'bridge' as const, invocationA: null, coordinationKey: null }
      await store.insertRun(legacy)
      const legacyEnv = {
        schema: 'who-decides.decision-request.v0',
        sourceSystem: 'chopin',
        question: 'Legacy?',
        options: [{ id: 'approve' }, { id: 'defer' }],
        coordination: { documentId: 'doc-legacy', questionId: 'q-legacy', revision: 4 },
        contextRefs: ['chopin:doc:doc-legacy'],
        digests: [{ algorithm: 'sha256', value: 'a'.repeat(64) }],
      }
      await store.storeArtifact({ runId: legacy.id, tenantId: legacyTenant, name: 'decision-request', kind: 'decision-request', valid: true, json: JSON.stringify(legacyEnv) })
      const { bridgeCoordinationKey } = await import('./store')
      const legacyKey = bridgeCoordinationKey(legacyEnv.coordination)
      assert.deepEqual(
        await store.enqueueBridgeRun(legacyTenant, { ...candidate(legacyTenant), runKind: 'bridge' as const, invocationA: null }, legacyKey, 5),
        { ok: false, error: 'DUPLICATE_BRIDGE_CARD' },
      )
    } finally {
      await store.close()
    }
  })
}
