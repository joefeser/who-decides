/* Multi-card bridge review session tests: single-server, single-passcode
 * multi-card intake, deduplication, queue bounds, out-of-order per-run
 * decisions, artifact isolation, per-card reopen supersession, reset safety,
 * and Next.js route integration. Run: npm run test:bridge */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import Database from 'better-sqlite3'
import type { NextRequest } from 'next/server'
import type { ConsoleEngine as ConsoleEngineType } from './state'
import { SqliteRunStore } from './store/sqlite-run-store'
import { SqliteReceiptStore } from './store/sqlite-receipt-store'
import type { OutboxDispatcher } from './outbox'
import { canResetResolvedBridgeRun, consolePollIntervalMs, resetExpectedRunIds } from '../../app/console-lifecycle'

// Bind WD_CONSOLE_DIR to a shared scratch directory BEFORE importing the
// engine singleton or Next.js route modules so all HTTP tests use the same
// live backing directory and never touch the repo workspace or an unlinked DB.
const SAVED_CONSOLE_DIR = process.env.WD_CONSOLE_DIR
const SINGLETON_DIR = mkdtempSync(path.join(tmpdir(), 'wd-multi-card-singleton-'))
process.env.WD_CONSOLE_DIR = SINGLETON_DIR

const { ConsoleEngine, default: singletonEngine } = await import('./state')
const { loginOperator, OPERATOR_COOKIE_NAME, resetSessionsForTests, sha256Hex } = await import('./auth')
const { POST: postExternal } = await import('../../app/api/external/decisions/route')
const { GET: getState, DELETE: deleteState } = await import('../../app/api/state/route')
const { GET: getArtifact } = await import('../../app/api/artifacts/[name]/route')
const { POST: postDecision } = await import('../../app/api/decision/route')

after(async () => {
  resetSessionsForTests()
  await singletonEngine.close().catch(() => {})
  if (SAVED_CONSOLE_DIR === undefined) delete process.env.WD_CONSOLE_DIR
  else process.env.WD_CONSOLE_DIR = SAVED_CONSOLE_DIR
  rmSync(SINGLETON_DIR, { recursive: true, force: true })
})

const PRINCIPAL = { principal: 'machine:chopin-bridge', credentialRef: 'machine-token-0123456789abcdef' }
const CHANNEL = { sessionReference: 'op-session-deadbeefdeadbeef', authEventRef: 'op-passcode-login:2026-12-01T00:00:00.000Z' }

function cardEnvelope(index: number, overrides?: Partial<{ documentId: string, questionId: string, revision: number, question: string }>): Record<string, unknown> {
  const documentId = overrides?.documentId ?? 'https://chopin.test/d/app-signoff'
  const questionId = overrides?.questionId ?? `card-${index}`
  const revision = overrides?.revision ?? index
  const question = overrides?.question ?? `Decision card #${index}: approve migration boundary ${index}?`
  return {
    schema: 'who-decides.decision-request.v0',
    sourceSystem: 'chopin',
    question,
    options: [
      { id: 'approve', label: 'Approve' },
      { id: 'send_back', label: 'Send back' },
      { id: 'defer', label: 'Defer' },
    ],
    coordination: { documentId, questionId, revision },
    contextRefs: [`chopin:doc:${documentId}`, `chopin:question:${questionId}`],
    digests: [{ algorithm: 'sha256', value: String(index % 10).repeat(64), of: `card-${index}` }],
  }
}

function confirmingDispatcher(calls?: unknown[]): OutboxDispatcher {
  return async op => {
    calls?.push(op.payload)
    const args = (op.payload as { arguments?: { decisionId?: string, optionIds?: string[] } }).arguments ?? {}
    const decisionId = args.decisionId ?? 'card'
    const optionIds = args.optionIds ?? ['approve']
    const committedAt = Math.floor(Date.parse('2026-12-01T12:00:00.000Z') / 1000)
    return {
      kind: 'confirmed',
      result: {
        status: 'answered',
        replayed: false,
        decisionId,
        resolver: 'bridge',
        committedAt,
        answers: { [decisionId]: optionIds[0] },
        decision: {
          id: decisionId,
          status: 'answered',
          settled: { by: 'bridge', at: committedAt, optionIds, answers: { [decisionId]: optionIds[0] } },
        },
      },
    }
  }
}

function freshEngine(options?: {
  tenant?: string
  multiCardBridge?: boolean
  maxActiveBridgeCards?: number
  bridgeDispatcher?: OutboxDispatcher
  bridgeReader?: (documentId: string) => Promise<unknown>
}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'wd-multi-card-test-'))
  const engine = new ConsoleEngine(options?.tenant ?? 'multi-tenant', {
    runs: new SqliteRunStore(dir),
    receipts: new SqliteReceiptStore(path.join(dir, 'consumption.db')),
    multiCardBridge: options?.multiCardBridge,
    maxActiveBridgeCards: options?.maxActiveBridgeCards,
    bridgeDispatcher: options?.bridgeDispatcher,
    bridgeReader: options?.bridgeReader,
  })
  return { engine, dir }
}

async function cleanup(dir: string, ...engines: ConsoleEngineType[]): Promise<void> {
  for (const engine of engines) {
    await engine.close().catch(() => {})
  }
  rmSync(dir, { recursive: true, force: true })
}

async function resetSingletonState(): Promise<void> {
  const state = await singletonEngine.getState()
  for (const card of state.sessionCards) {
    if (card.runKind === 'bridge' && card.outboxStatus !== 'none' && card.outboxStatus !== 'confirmed' && card.outboxStatus !== 'failed') {
      await singletonEngine.dispatchBridgeOps(card.runId, confirmingDispatcher())
    }
  }
  await singletonEngine.reset()
}

test('single-run default mode still refuses a second distinct bridge card with ACTIVE_RUN_EXISTS', async () => {
  const saved = process.env.WD_BRIDGE_MULTI_CARD
  delete process.env.WD_BRIDGE_MULTI_CARD
  const { engine, dir } = freshEngine()
  try {
    assert.equal(engine.multiCardBridge, false)
    const first = await engine.startBridgeRun(cardEnvelope(1), PRINCIPAL)
    assert.equal(first.ok, true)
    const second = await engine.startBridgeRun(cardEnvelope(2), PRINCIPAL)
    assert.deepEqual(second, { ok: false, error: 'ACTIVE_RUN_EXISTS' })
  } finally {
    if (saved !== undefined) process.env.WD_BRIDGE_MULTI_CARD = saved
    await cleanup(dir, engine)
  }
})

test('single-run bridge card replacing an unarchived completed native run stays selected after decision', async () => {
  const saved = process.env.WD_BRIDGE_MULTI_CARD
  delete process.env.WD_BRIDGE_MULTI_CARD
  const { engine, dir } = freshEngine({ bridgeDispatcher: confirmingDispatcher() })
  try {
    // Complete a native run without resetting/archiving it.
    const nativeRun = await engine.startRun()
    const db = new Database(path.join(dir, 'state.db'))
    try {
      db.prepare('UPDATE runs SET phase_changed_at = ? WHERE id = ?').run(new Date(Date.now() - 10_000).toISOString(), nativeRun.runId)
    } finally {
      db.close()
    }
    assert.equal((await engine.submitDecision('defer', 'native complete', 'nat-k1')).ok, true)
    const db2 = new Database(path.join(dir, 'state.db'))
    try {
      db2.prepare('UPDATE runs SET phase_changed_at = ? WHERE id = ?').run(new Date(Date.now() - 10_000).toISOString(), nativeRun.runId)
    } finally {
      db2.close()
    }
    assert.equal((await engine.getState()).state, 'completed')

    // Start a subsequent bridge run in single-run mode (replaces completed native run).
    const bridge = await engine.startBridgeRun(cardEnvelope(1), PRINCIPAL)
    assert.equal(bridge.ok, true)
    if (!bridge.ok) throw new Error('expected bridge intake')
    assert.equal((await engine.getState()).runId, bridge.runId)
    assert.deepEqual((await engine.getState()).sessionCards.map(c => c.runId), [bridge.runId])

    // Decide the bridge card -> unqualified getState() and getArtifact() must stay on the bridge run, never regressing to the completed native run.
    assert.equal((await engine.submitDecision('approve', 'bridge approved', 'br-k1', CHANNEL)).ok, true)
    const after = await engine.getState()
    assert.equal(after.runId, bridge.runId)
    assert.equal(after.runKind, 'bridge')
    assert.equal(after.state, 'resuming')
    assert.equal(after.outbox[0]?.status, 'confirmed')
    assert.deepEqual(after.sessionCards.map(c => c.runId), [bridge.runId])
    assert.equal(await engine.getState(nativeRun.runId), null)

    const bridgeArt = await engine.getArtifact('bridge-decision')
    assert.equal(bridgeArt?.runId, bridge.runId)
    assert.ok(bridgeArt?.json)

    // Requesting an artifact for the superseded native run falls back to the bridge runId so the route returns 409 RUN_CHANGED.
    const staleNativeArt = await engine.getArtifact('human-decision', nativeRun.runId)
    assert.equal(staleNativeArt?.runId, bridge.runId)
    assert.equal(staleNativeArt?.json, undefined)
  } finally {
    if (saved !== undefined) process.env.WD_BRIDGE_MULTI_CARD = saved
    await cleanup(dir, engine)
  }
})

test('multi-card intake queues 5 bridge cards in order, deduplicates coordination keys, and enforces queue bounds & native exclusivity', async () => {
  const { engine, dir } = freshEngine({ multiCardBridge: true, maxActiveBridgeCards: 5 })
  try {
    assert.equal(engine.multiCardBridge, true)
    assert.equal(engine.maxActiveBridgeCards, 5)

    const runIds: string[] = []
    for (let i = 1; i <= 5; i += 1) {
      const intake = await engine.startBridgeRun(cardEnvelope(i), PRINCIPAL)
      assert.equal(intake.ok, true, `card ${i} should enqueue`)
      if (intake.ok) runIds.push(intake.runId)
    }

    // Duplicate (documentId, questionId, revision) is refused cleanly.
    const dup = await engine.startBridgeRun(cardEnvelope(3), PRINCIPAL)
    assert.deepEqual(dup, { ok: false, error: 'DUPLICATE_BRIDGE_CARD' })

    // Queue cap is enforced cleanly (5 active cards already).
    const overflow = await engine.startBridgeRun(cardEnvelope(6), PRINCIPAL)
    assert.deepEqual(overflow, { ok: false, error: 'BRIDGE_QUEUE_FULL' })

    // Native run is still mutually exclusive with active bridge cards.
    await assert.rejects(engine.startRun(), /BRIDGE_RUN_ACTIVE/)

    // Default getState() returns card #1 (first decision_required) with all 5 cards in queue order.
    const state = await engine.getState()
    assert.equal(state.runId, runIds[0])
    assert.equal(state.sessionCards.length, 5)
    assert.deepEqual(state.sessionCards.map(c => c.runId), runIds)
    assert.deepEqual(state.sessionCards.map(c => c.coordination?.questionId), ['card-1', 'card-2', 'card-3', 'card-4', 'card-5'])
    assert.ok(state.sessionCards.every(c => c.state === 'decision_required' && c.outboxStatus === 'none' && c.decisionChoice === null))

    // Targeted getState(runId) selects the exact card, and missing/foreign IDs return null.
    const fourth = await engine.getState(runIds[3])
    assert.ok(fourth)
    assert.equal(fourth.runId, runIds[3])
    assert.equal(fourth.decisionRequest?.question, cardEnvelope(4).question)
    assert.equal(await engine.getState('run-does-not-exist'), null)
  } finally {
    await cleanup(dir, engine)
  }
})

test('multi-card intake refuses bridge cards when a native run is active and clamps WD_BRIDGE_MAX_ACTIVE_CARDS', async () => {
  const savedMulti = process.env.WD_BRIDGE_MULTI_CARD
  const savedMax = process.env.WD_BRIDGE_MAX_ACTIVE_CARDS
  process.env.WD_BRIDGE_MULTI_CARD = 'true'
  process.env.WD_BRIDGE_MAX_ACTIVE_CARDS = '999'
  const { engine, dir } = freshEngine()
  try {
    assert.equal(engine.multiCardBridge, true)
    assert.equal(engine.maxActiveBridgeCards, 200)
    process.env.WD_BRIDGE_MAX_ACTIVE_CARDS = '0'
    assert.equal(engine.maxActiveBridgeCards, 1)
    process.env.WD_BRIDGE_MAX_ACTIVE_CARDS = 'not-a-number'
    assert.equal(engine.maxActiveBridgeCards, 50)

    await engine.startRun()
    const refused = await engine.startBridgeRun(cardEnvelope(1), PRINCIPAL)
    assert.deepEqual(refused, { ok: false, error: 'ACTIVE_RUN_EXISTS' })

    // Once the native run completes (even if unarchived), multi-card bridge intake succeeds cleanly.
    const db = new Database(path.join(dir, 'state.db'))
    try {
      db.prepare('UPDATE runs SET phase_changed_at = ?').run(new Date(Date.now() - 10_000).toISOString())
    } finally {
      db.close()
    }
    assert.equal((await engine.submitDecision('defer', 'complete native run', 'nat-done')).ok, true)
    const db2 = new Database(path.join(dir, 'state.db'))
    try {
      db2.prepare('UPDATE runs SET phase_changed_at = ?').run(new Date(Date.now() - 10_000).toISOString())
    } finally {
      db2.close()
    }
    assert.equal((await engine.getState()).state, 'completed')

    const b1 = await engine.startBridgeRun(cardEnvelope(1), PRINCIPAL)
    const b2 = await engine.startBridgeRun(cardEnvelope(2), PRINCIPAL)
    assert.equal(b1.ok, true)
    assert.equal(b2.ok, true)
    if (b1.ok && b2.ok) {
      assert.deepEqual((await engine.getState()).sessionCards.map(c => c.runId), [b1.runId, b2.runId])
    }
  } finally {
    if (savedMulti === undefined) delete process.env.WD_BRIDGE_MULTI_CARD
    else process.env.WD_BRIDGE_MULTI_CARD = savedMulti
    if (savedMax === undefined) delete process.env.WD_BRIDGE_MAX_ACTIVE_CARDS
    else process.env.WD_BRIDGE_MAX_ACTIVE_CARDS = savedMax
    await cleanup(dir, engine)
  }
})

test('legacy unarchived bridge rows with NULL coordination_key are backfilled and deduplicated on upgrade', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'wd-multi-card-legacy-'))
  const legacyEnv = cardEnvelope(1)
  const legacyRunId = 'run-legacy-pre-upgrade'
  const now = new Date().toISOString()

  // Seed a pre-upgrade SQLite database with an unarchived bridge card that has
  // no coordination_key column yet (simulating an upgrade to WD_BRIDGE_MULTI_CARD=1).
  const db = new Database(path.join(dir, 'state.db'))
  try {
    db.exec(`
      CREATE TABLE runs (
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
        archived INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE artifacts (
        run_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL DEFAULT 'default',
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        valid INTEGER NOT NULL,
        json TEXT NOT NULL,
        PRIMARY KEY (run_id, name)
      );
    `)
    db.prepare("INSERT INTO runs (id, state, tenant_id, invocation_a, started_at, phase_changed_at, milestones_json, run_kind, archived) VALUES (?, 'decision_required', 'legacy-tenant', NULL, ?, ?, '[]', 'bridge', 0)")
      .run(legacyRunId, now, now)
    db.prepare("INSERT INTO artifacts (run_id, tenant_id, name, kind, valid, json) VALUES (?, 'legacy-tenant', 'decision-request', 'decision-request', 1, ?)")
      .run(legacyRunId, JSON.stringify(legacyEnv))
  } finally {
    db.close()
  }

  const engine = new ConsoleEngine('legacy-tenant', {
    runs: new SqliteRunStore(dir),
    receipts: new SqliteReceiptStore(path.join(dir, 'consumption.db')),
    multiCardBridge: true,
  })
  try {
    // Resubmitting the same (documentId, questionId, revision) MUST be rejected as DUPLICATE_BRIDGE_CARD.
    const dup = await engine.startBridgeRun(legacyEnv, PRINCIPAL)
    assert.deepEqual(dup, { ok: false, error: 'DUPLICATE_BRIDGE_CARD' })

    // A distinct card queues cleanly alongside the upgraded legacy card.
    const second = await engine.startBridgeRun(cardEnvelope(2), PRINCIPAL)
    assert.equal(second.ok, true)
    assert.equal((await engine.getState()).sessionCards.length, 2)

    // Even if a NULL-key legacy row appears AFTER initialize() (e.g. mixed-version writer),
    // enqueueBridgeRun backfills in-transaction and refuses duplicates.
    const runtimeLegacyId = 'run-legacy-runtime'
    const db2 = new Database(path.join(dir, 'state.db'))
    try {
      db2.prepare("INSERT INTO runs (id, state, tenant_id, invocation_a, started_at, phase_changed_at, milestones_json, run_kind, coordination_key, archived) VALUES (?, 'decision_required', 'legacy-tenant', NULL, ?, ?, '[]', 'bridge', NULL, 0)")
        .run(runtimeLegacyId, now, now)
      db2.prepare("INSERT INTO artifacts (run_id, tenant_id, name, kind, valid, json) VALUES (?, 'legacy-tenant', 'decision-request', 'decision-request', 1, ?)")
        .run(runtimeLegacyId, JSON.stringify(cardEnvelope(3)))
    } finally {
      db2.close()
    }
    assert.deepEqual(await engine.startBridgeRun(cardEnvelope(3), PRINCIPAL), { ok: false, error: 'DUPLICATE_BRIDGE_CARD' })

    // An unkeyed legacy bridge row without a parseable decision-request artifact fails closed.
    const db3 = new Database(path.join(dir, 'state.db'))
    try {
      db3.prepare("INSERT INTO runs (id, state, tenant_id, invocation_a, started_at, phase_changed_at, milestones_json, run_kind, coordination_key, archived) VALUES ('run-unkeyed-corrupt', 'decision_required', 'legacy-tenant', NULL, ?, ?, '[]', 'bridge', NULL, 0)")
        .run(now, now)
    } finally {
      db3.close()
    }
    assert.deepEqual(await engine.startBridgeRun(cardEnvelope(4), PRINCIPAL), { ok: false, error: 'ACTIVE_RUN_EXISTS' })
  } finally {
    await cleanup(dir, engine)
  }
})

test('out-of-order decisions require expectedRunId, keep per-card idempotency/isolation, and advance default selection', async () => {
  const calls: unknown[] = []
  const { engine, dir } = freshEngine({
    multiCardBridge: true,
    bridgeDispatcher: confirmingDispatcher(calls),
  })
  try {
    const ids: string[] = []
    for (let i = 1; i <= 4; i += 1) {
      const r = await engine.startBridgeRun(cardEnvelope(i), PRINCIPAL)
      assert.equal(r.ok, true)
      if (r.ok) ids.push(r.runId)
    }

    // Omitting expectedRunId with >1 active card fails closed — no card is touched.
    const ambiguous = await engine.submitDecision('approve', 'no run id', 'k-ambiguous', CHANNEL)
    assert.deepEqual(ambiguous, { ok: false, error: 'RUN_ID_REQUIRED' })
    assert.equal(calls.length, 0)

    // Decide card 3 first out of order.
    const d3 = await engine.submitDecision('send_back', 'card 3 needs revision', 'k-3', CHANNEL, ids[2])
    assert.equal(d3.ok, true)
    assert.equal(calls.length, 1)

    // Duplicate same-key submission on card 3 is idempotent; conflicting key is refused.
    const d3Dup = await engine.submitDecision('send_back', 'card 3 needs revision', 'k-3', CHANNEL, ids[2])
    assert.deepEqual(d3Dup, { ok: true, duplicate: true })
    const d3Conflict = await engine.submitDecision('approve', 'changed mind', 'k-3b', CHANNEL, ids[2])
    assert.deepEqual(d3Conflict, { ok: false, error: 'DECISION_ALREADY_RECORDED' })

    // Default getState() still picks card 1 (first pending).
    let defaultState = await engine.getState()
    assert.equal(defaultState.runId, ids[0])
    assert.equal(defaultState.sessionCards[2]?.decisionChoice, 'send_back')
    assert.equal(defaultState.sessionCards[2]?.outboxStatus, 'confirmed')
    assert.equal(defaultState.sessionCards[0]?.decisionChoice, null)

    // Decide card 1 -> default selection moves to card 2.
    assert.equal((await engine.submitDecision('approve', 'card 1 ok', 'k-1', CHANNEL, ids[0])).ok, true)
    defaultState = await engine.getState()
    assert.equal(defaultState.runId, ids[1])

    // Decide card 4 and card 2 -> once all 4 are decided, default falls back to card 1.
    assert.equal((await engine.submitDecision('defer', 'card 4 defer', 'k-4', CHANNEL, ids[3])).ok, true)
    assert.equal((await engine.submitDecision('approve', 'card 2 ok', 'k-2', CHANNEL, ids[1])).ok, true)
    defaultState = await engine.getState()
    assert.equal(defaultState.runId, ids[0])
    assert.deepEqual(defaultState.sessionCards.map(c => c.decisionChoice), ['approve', 'approve', 'send_back', 'defer'])
    assert.ok(defaultState.sessionCards.every(c => c.state === 'resuming' && c.outboxStatus === 'confirmed'))
    assert.equal(calls.length, 4)

    // Per-card artifact isolation: each run returns its own decision-request and bridge-decision.
    const art1 = await engine.getArtifact('decision-request', ids[0])
    const art3 = await engine.getArtifact('decision-request', ids[2])
    assert.equal(art1?.runId, ids[0])
    assert.equal(art3?.runId, ids[2])
    assert.equal((JSON.parse(art1!.json!) as { question: string }).question, cardEnvelope(1).question)
    assert.equal((JSON.parse(art3!.json!) as { question: string }).question, cardEnvelope(3).question)

    // Stale/unknown runId falls back to an active runId with undefined json so the route returns 409 RUN_CHANGED.
    const stale = await engine.getArtifact('decision-request', 'run-stale-archived')
    assert.ok(stale)
    assert.notEqual(stale.runId, 'run-stale-archived')
    assert.equal(stale.json, undefined)
  } finally {
    await cleanup(dir, engine)
  }
})

test('per-card reopen supersedes ONLY that card while preserving sibling active cards', async () => {
  const calls: unknown[] = []
  const committedAtIso = '2026-12-01T12:00:00.000Z'
  const reopenRev = 10
  const reader = async () => ({
    decisions: [{
      id: 'card-2',
      status: 'reopened',
      revision: reopenRev,
      previous: { choices: ['approve'], by: 'bridge', at: committedAtIso },
      questions: [{
        id: 'card-2',
        question: 'Decision card #2 (reopened): approve updated migration boundary?',
        multiple: false,
        options: [
          { id: 'approve', label: 'Approve' },
          { id: 'send_back', label: 'Send back' },
        ],
      }],
    }],
  })
  const { engine, dir } = freshEngine({
    multiCardBridge: true,
    bridgeDispatcher: confirmingDispatcher(calls),
    bridgeReader: reader,
  })
  try {
    const c1 = await engine.startBridgeRun(cardEnvelope(1), PRINCIPAL)
    const c2 = await engine.startBridgeRun(cardEnvelope(2), PRINCIPAL)
    const c3 = await engine.startBridgeRun(cardEnvelope(3), PRINCIPAL)
    assert.ok(c1.ok && c2.ok && c3.ok)

    // Decide card 1 and card 2; leave card 3 pending.
    assert.equal((await engine.submitDecision('approve', 'c1 approved', 'k1', CHANNEL, c1.runId)).ok, true)
    assert.equal((await engine.submitDecision('approve', 'c2 initial approve', 'k2', CHANNEL, c2.runId)).ok, true)

    // Reopen ONLY card 2.
    const reopened = await engine.observeReopenedDecision(c2.runId)
    assert.equal(reopened.ok, true)
    assert.notEqual(reopened.runId, c2.runId)

    // Old card 2 is archived; card 1, card 3, and reopened card 2 are active.
    assert.equal(await engine.getState(c2.runId), null)
    const state1 = await engine.getState(c1.runId)
    const state3 = await engine.getState(c3.runId)
    const state2New = await engine.getState(reopened.runId)
    assert.ok(state1 && state3 && state2New)
    assert.equal(state1.state, 'resuming')
    assert.equal(state1.decision?.choice, 'approve')
    assert.equal(state3.state, 'decision_required')
    assert.equal(state2New.state, 'decision_required')
    assert.equal(state2New.decision, null)
    assert.equal(state2New.sessionCards.length, 3)
    assert.deepEqual(state2New.sessionCards.map(c => c.runId), [c1.runId, c3.runId, reopened.runId])

    // Decide reopened card 2 cleanly without disturbing sibling cards.
    assert.equal((await engine.submitDecision('send_back', 'c2 revised after reopen', 'k2-reopen', CHANNEL, reopened.runId)).ok, true)
    const afterReopenDecision = await engine.getState(reopened.runId)
    assert.equal(afterReopenDecision?.decision?.choice, 'send_back')
    assert.equal(afterReopenDecision?.outbox[0]?.status, 'confirmed')

    // Verify audit history of archived c2 is preserved in SQLite.
    const db = new Database(path.join(dir, 'state.db'), { readonly: true })
    try {
      assert.equal((db.prepare('SELECT archived FROM runs WHERE id = ?').get(c2.runId) as { archived: number }).archived, 1)
      assert.equal((db.prepare('SELECT archived FROM runs WHERE id = ?').get(c1.runId) as { archived: number }).archived, 0)
      assert.equal((db.prepare('SELECT archived FROM runs WHERE id = ?').get(c3.runId) as { archived: number }).archived, 0)
    } finally {
      db.close()
    }
  } finally {
    await cleanup(dir, engine)
  }
})

test('reset fails closed with BRIDGE_OPS_UNRESOLVED if ANY card has unresolved outbox ops, and succeeds once all are confirmed', async () => {
  // No auto-dispatcher: outbox ops stay pending until dispatched explicitly.
  const { engine, dir } = freshEngine({ multiCardBridge: true })
  try {
    const c1 = await engine.startBridgeRun(cardEnvelope(1), PRINCIPAL)
    const c2 = await engine.startBridgeRun(cardEnvelope(2), PRINCIPAL)
    assert.ok(c1.ok && c2.ok)

    assert.equal((await engine.submitDecision('approve', 'c1 ok', 'k1', CHANNEL, c1.runId)).ok, true)
    assert.equal((await engine.submitDecision('defer', 'c2 defer', 'k2', CHANNEL, c2.runId)).ok, true)

    // Confirm only c1; c2 is still pending -> reset MUST fail closed.
    const d1 = await engine.dispatchBridgeOps(c1.runId, confirmingDispatcher())
    assert.equal(d1.ok, true)
    await assert.rejects(engine.reset(), /BRIDGE_OPS_UNRESOLVED/)
    assert.equal((await engine.getState()).sessionCards.length, 2)

    // Confirm c2 -> reset now succeeds and clears the session cleanly.
    const d2 = await engine.dispatchBridgeOps(c2.runId, confirmingDispatcher())
    assert.equal(d2.ok, true)
    await engine.reset()
    const ready = await engine.getState()
    assert.equal(ready.state, 'ready')
    assert.deepEqual(ready.sessionCards, [])
  } finally {
    await cleanup(dir, engine)
  }
})

test('HTTP routes support multi-card intake, ?run= selection, artifact isolation, and single-cookie operator decisions', async () => {
  const saved = { ...process.env }
  const bridgeToken = 'multi-card-bridge-token-0123456789abcdef'
  const bridgeHash = createHash('sha256').update(bridgeToken).digest('hex')
  const passcode = 'multi-card-operator-passcode'
  process.env.WD_CONSOLE_DIR = SINGLETON_DIR
  process.env.WD_BRIDGE_MULTI_CARD = '1'
  process.env.WD_BRIDGE_MAX_ACTIVE_CARDS = '4'
  process.env.WD_BRIDGE_TOKEN_HASH = bridgeHash
  process.env.WD_OPERATOR_PASSCODE_HASH = sha256Hex(passcode)
  delete process.env.WD_PROFILE
  resetSessionsForTests()

  const postCard = (body: unknown) => postExternal(new Request('http://localhost:3100/api/external/decisions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${bridgeToken}` },
    body: JSON.stringify(body),
  }) as unknown as NextRequest)

  try {
    // Ensure a clean slate on the singleton engine before testing.
    await resetSingletonState()

    // Enqueue 4 distinct bridge cards through POST /api/external/decisions.
    const runIds: string[] = []
    for (let i = 1; i <= 4; i += 1) {
      const res = await postCard(cardEnvelope(i))
      assert.equal(res.status, 201, `card ${i} intake should return 201`)
      const body = await res.json() as { ok: true, runId: string }
      runIds.push(body.runId)
    }

    // Duplicate card -> 409 DUPLICATE_BRIDGE_CARD.
    const dupRes = await postCard(cardEnvelope(2))
    assert.equal(dupRes.status, 409)
    assert.deepEqual(await dupRes.json(), { ok: false, error: 'DUPLICATE_BRIDGE_CARD' })

    // 5th card exceeds WD_BRIDGE_MAX_ACTIVE_CARDS=4 -> 409 BRIDGE_QUEUE_FULL.
    const fullRes = await postCard(cardEnvelope(5))
    assert.equal(fullRes.status, 409)
    assert.deepEqual(await fullRes.json(), { ok: false, error: 'BRIDGE_QUEUE_FULL' })

    // GET /api/state returns multiCardBridge=true and all 4 sessionCards.
    const defaultRes = await getState(new Request('http://localhost:3100/api/state') as unknown as NextRequest)
    assert.equal(defaultRes.status, 200)
    const defaultBody = await defaultRes.json() as { runId: string, multiCardBridge: boolean, sessionCards: Array<{ runId: string }> }
    assert.equal(defaultBody.multiCardBridge, true)
    assert.equal(defaultBody.runId, runIds[0])
    assert.deepEqual(defaultBody.sessionCards.map(c => c.runId), runIds)

    // GET /api/state?run=<c3> targets card 3; unknown returns 404; empty returns 400.
    const c3Res = await getState(new Request(`http://localhost:3100/api/state?run=${encodeURIComponent(runIds[2])}`) as unknown as NextRequest)
    assert.equal(c3Res.status, 200)
    assert.equal(((await c3Res.json()) as { runId: string }).runId, runIds[2])

    const notFoundRes = await getState(new Request('http://localhost:3100/api/state?run=run-missing') as unknown as NextRequest)
    assert.equal(notFoundRes.status, 404)
    assert.deepEqual(await notFoundRes.json(), { ok: false, error: 'RUN_NOT_FOUND' })

    const emptyRunRes = await getState(new Request('http://localhost:3100/api/state?run=') as unknown as NextRequest)
    assert.equal(emptyRunRes.status, 400)
    assert.deepEqual(await emptyRunRes.json(), { ok: false, error: 'INVALID_RUN_ID' })

    // GET /api/artifacts/decision-request?run=<c4> returns card 4's artifact; stale run returns 409 RUN_CHANGED.
    const artRes = await getArtifact(
      new Request(`http://localhost:3100/api/artifacts/decision-request?run=${encodeURIComponent(runIds[3])}`) as unknown as NextRequest,
      { params: Promise.resolve({ name: 'decision-request' }) },
    )
    assert.equal(artRes.status, 200)
    assert.equal(((await artRes.json()) as { question: string }).question, cardEnvelope(4).question)

    const staleArtRes = await getArtifact(
      new Request('http://localhost:3100/api/artifacts/decision-request?run=run-stale-viewer') as unknown as NextRequest,
      { params: Promise.resolve({ name: 'decision-request' }) },
    )
    assert.equal(staleArtRes.status, 409)
    assert.deepEqual(await staleArtRes.json(), { ok: false, error: 'RUN_CHANGED' })

    // Explicit empty ?run= on artifacts route is rejected (400 INVALID_RUN_ID) rather than serving another card.
    const emptyArtRes = await getArtifact(
      new Request('http://localhost:3100/api/artifacts/decision-request?run=') as unknown as NextRequest,
      { params: Promise.resolve({ name: 'decision-request' }) },
    )
    assert.equal(emptyArtRes.status, 400)
    assert.deepEqual(await emptyArtRes.json(), { ok: false, error: 'INVALID_RUN_ID' })

    // In private-local profile, unauthenticated multi-card state and artifact reads fail closed with 401.
    process.env.WD_PROFILE = 'private-local'
    try {
      const deniedState = await getState(new Request(`http://localhost:3100/api/state?run=${encodeURIComponent(runIds[0])}`) as unknown as NextRequest)
      assert.equal(deniedState.status, 401)
      const deniedArt = await getArtifact(
        new Request(`http://localhost:3100/api/artifacts/decision-request?run=${encodeURIComponent(runIds[0])}`) as unknown as NextRequest,
        { params: Promise.resolve({ name: 'decision-request' }) },
      )
      assert.equal(deniedArt.status, 401)
    } finally {
      delete process.env.WD_PROFILE
    }

    // ONE operator login cookie decides all 4 cards via POST /api/decision.
    const login = await loginOperator(passcode)
    assert.equal(login.ok, true)
    if (!login.ok) throw new Error('login failed')
    const cookie = `${OPERATOR_COOKIE_NAME}=${login.token}`

    for (const [idx, runId] of runIds.entries()) {
      const decideRes = await postDecision(new Request('http://localhost:3100/api/decision', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ runId, choice: 'approve', rationale: `Operator approved card ${idx + 1}`, idempotencyKey: `route-k-${idx + 1}` }),
      }) as unknown as NextRequest)
      assert.equal(decideRes.status, 200, `deciding card ${idx + 1} with single cookie should succeed`)
    }

    // Because no bridge dispatcher is configured on the singleton, outbox ops remain pending -> DELETE /api/state returns 409 BRIDGE_OPS_UNRESOLVED.
    const blockedReset = await deleteState(new Request('http://localhost:3100/api/state', {
      method: 'DELETE',
      headers: { cookie },
    }) as unknown as NextRequest)
    assert.equal(blockedReset.status, 409)
    assert.deepEqual(await blockedReset.json(), { ok: false, error: 'BRIDGE_OPS_UNRESOLVED' })

    // Confirm all 4 ops so reset succeeds cleanly.
    for (const runId of runIds) {
      const dispatched = await singletonEngine.dispatchBridgeOps(runId, confirmingDispatcher())
      assert.equal(dispatched.ok, true)
    }
    const okReset = await deleteState(new Request('http://localhost:3100/api/state', {
      method: 'DELETE',
      headers: { cookie },
    }) as unknown as NextRequest)
    assert.equal(okReset.status, 200)
  } finally {
    await resetSingletonState().catch(() => {})
    resetSessionsForTests()
    process.env = saved
  }
})

test('consolePollIntervalMs keeps polling in ready state for external bridge intake and in multi-card sessions', () => {
  // Unauthenticated private-local sign-in screen never polls /api/state.
  assert.equal(consolePollIntervalMs({ signInRequired: true, readOnly: true, state: undefined }), null)
  assert.equal(consolePollIntervalMs({ signInRequired: true, readOnly: false, state: 'ready', multiCardBridge: true }), null)

  // Visitors in watch mode always poll every 2000ms.
  assert.equal(consolePollIntervalMs({ signInRequired: false, readOnly: true, state: 'ready' }), 2000)
  assert.equal(consolePollIntervalMs({ signInRequired: false, readOnly: true, state: 'decision_required' }), 2000)
  assert.equal(consolePollIntervalMs({ signInRequired: false, readOnly: true, state: 'completed' }), 2000)

  // Signed-in operators poll fast during active transitions.
  assert.equal(consolePollIntervalMs({ signInRequired: false, readOnly: false, state: 'running' }), 800)
  assert.equal(consolePollIntervalMs({ signInRequired: false, readOnly: false, state: 'resuming' }), 800)

  // Signed-in operators poll in ready state in BOTH single-run and multi-card modes
  // so arriving /api/external/decisions intakes appear without a manual page reload.
  assert.equal(consolePollIntervalMs({ signInRequired: false, readOnly: false, state: 'ready', multiCardBridge: false }), 2000)
  assert.equal(consolePollIntervalMs({ signInRequired: false, readOnly: false, state: 'ready', multiCardBridge: true }), 2000)

  // decision_required polls only when multi-card intake can enqueue additional cards.
  assert.equal(consolePollIntervalMs({ signInRequired: false, readOnly: false, state: 'decision_required', multiCardBridge: false, sessionCardCount: 1 }), null)
  assert.equal(consolePollIntervalMs({ signInRequired: false, readOnly: false, state: 'decision_required', multiCardBridge: true, sessionCardCount: 1 }), 2000)
  assert.equal(consolePollIntervalMs({ signInRequired: false, readOnly: false, state: 'decision_required', multiCardBridge: false, sessionCardCount: 2 }), 2000)

  // completed polls when multiCardBridge is enabled because enqueueBridgeRun admits bridge cards alongside completed native runs.
  assert.equal(consolePollIntervalMs({ signInRequired: false, readOnly: false, state: 'completed', multiCardBridge: false }), null)
  assert.equal(consolePollIntervalMs({ signInRequired: false, readOnly: false, state: 'completed', multiCardBridge: true }), 2000)
  assert.equal(consolePollIntervalMs({ signInRequired: false, readOnly: false, state: 'blocked', multiCardBridge: true }), null)
})

test('canResetResolvedBridgeRun exposes reset only for authenticated resolved bridge runs and guards unresolved obligations', () => {
  // Visitors, native runs, and non-resuming states never get the bridge-resuming reset control.
  assert.equal(canResetResolvedBridgeRun(null), false)
  assert.equal(canResetResolvedBridgeRun({
    authenticated: false, runKind: 'bridge', state: 'resuming', outbox: [{ status: 'confirmed' }],
  }), false)
  assert.equal(canResetResolvedBridgeRun({
    authenticated: true, runKind: 'native', state: 'resuming', outbox: [{ status: 'confirmed' }],
  }), false)
  assert.equal(canResetResolvedBridgeRun({
    authenticated: true, runKind: 'bridge', state: 'decision_required', outbox: [{ status: 'confirmed' }],
  }), false)

  // Empty or unresolved outbox ops stay blocked.
  assert.equal(canResetResolvedBridgeRun({
    authenticated: true, runKind: 'bridge', state: 'resuming', outbox: [],
  }), false)
  for (const unresolvedStatus of ['pending', 'dispatched', 'unknown'] as const) {
    assert.equal(canResetResolvedBridgeRun({
      authenticated: true, runKind: 'bridge', state: 'resuming', outbox: [{ status: unresolvedStatus }],
    }), false, `${unresolvedStatus} outbox op must not expose reset`)
    assert.equal(canResetResolvedBridgeRun({
      authenticated: true, runKind: 'bridge', state: 'resuming', outbox: [{ status: 'confirmed' }, { status: unresolvedStatus }],
    }), false, `mixed confirmed + ${unresolvedStatus} must not expose reset`)
  }

  // Single-run bridge with confirmed or terminally failed delivery exposes reset.
  assert.equal(canResetResolvedBridgeRun({
    authenticated: true, runKind: 'bridge', state: 'resuming', outbox: [{ status: 'confirmed' }],
  }), true)
  assert.equal(canResetResolvedBridgeRun({
    authenticated: true, runKind: 'bridge', state: 'resuming', outbox: [{ status: 'failed' }],
  }), true)
  assert.equal(canResetResolvedBridgeRun({
    authenticated: true, runKind: 'bridge', state: 'resuming', outbox: [{ status: 'confirmed' }, { status: 'failed' }],
  }), true)

  // Multi-card sessions require EVERY card in the session to be decided and resolved.
  assert.equal(canResetResolvedBridgeRun({
    authenticated: true,
    runKind: 'bridge',
    state: 'resuming',
    outbox: [{ status: 'confirmed' }],
    sessionCards: [
      { runKind: 'bridge', state: 'resuming', outboxStatus: 'confirmed' },
      { runKind: 'bridge', state: 'decision_required', outboxStatus: 'none' },
    ],
  }), false)
  assert.equal(canResetResolvedBridgeRun({
    authenticated: true,
    runKind: 'bridge',
    state: 'resuming',
    outbox: [{ status: 'confirmed' }],
    sessionCards: [
      { runKind: 'bridge', state: 'resuming', outboxStatus: 'confirmed' },
      { runKind: 'bridge', state: 'resuming', outboxStatus: 'unknown' },
    ],
  }), false)
  assert.equal(canResetResolvedBridgeRun({
    authenticated: true,
    runKind: 'bridge',
    state: 'resuming',
    outbox: [{ status: 'confirmed' }],
    sessionCards: [
      { runKind: 'bridge', state: 'resuming', outboxStatus: 'confirmed' },
      { runKind: 'bridge', state: 'resuming', outboxStatus: 'failed' },
    ],
  }), true)
})

test('single-run resolved bridge lifecycle: confirmed and failed deliveries unlock reset while unresolved ops stay guarded', async () => {
  const { engine, dir } = freshEngine({ multiCardBridge: false })
  try {
    // Cycle 1: confirmed delivery -> reset clears the active bridge run -> next intake succeeds.
    const r1 = await engine.startBridgeRun(cardEnvelope(1), PRINCIPAL)
    assert.ok(r1.ok)
    assert.equal((await engine.submitDecision('approve', 'ship it', 'sr-1', CHANNEL, r1.runId)).ok, true)

    const pendingState = await engine.getState()
    assert.equal(pendingState.state, 'resuming')
    assert.equal(canResetResolvedBridgeRun({ ...pendingState, authenticated: true }), false)
    await assert.rejects(engine.reset(), /BRIDGE_OPS_UNRESOLVED/)

    const confirmed = await engine.dispatchBridgeOps(r1.runId, confirmingDispatcher())
    assert.equal(confirmed.ok, true)
    const confirmedState = await engine.getState()
    assert.equal(confirmedState.state, 'resuming')
    assert.equal(canResetResolvedBridgeRun({ ...confirmedState, authenticated: true }), true)

    // Before reset, single-run intake is blocked by ACTIVE_RUN_EXISTS.
    const blockedNext = await engine.startBridgeRun(cardEnvelope(2), PRINCIPAL)
    assert.deepEqual(blockedNext, { ok: false, error: 'ACTIVE_RUN_EXISTS' })

    // After reset, console returns to ready (which keeps polling) and accepts the next bridge request.
    await engine.reset()
    const readyState = await engine.getState()
    assert.equal(readyState.state, 'ready')
    assert.equal(consolePollIntervalMs({ signInRequired: false, readOnly: false, state: readyState.state, multiCardBridge: false }), 2000)

    // Cycle 2: terminally failed delivery also unlocks reset and unblocks subsequent intakes.
    const r2 = await engine.startBridgeRun(cardEnvelope(2), PRINCIPAL)
    assert.ok(r2.ok)
    assert.equal((await engine.submitDecision('defer', 'wait for follow-up', 'sr-2', CHANNEL, r2.runId)).ok, true)
    const failingDispatcher: OutboxDispatcher = async () => ({ kind: 'failed', error: 'UPSTREAM_REJECTED' })
    await engine.dispatchBridgeOps(r2.runId, failingDispatcher)
    const failedState = await engine.getState()
    assert.equal(failedState.state, 'resuming')
    assert.equal(failedState.outbox[0]?.status, 'failed')
    assert.equal(canResetResolvedBridgeRun({ ...failedState, authenticated: true }), true)

    await engine.reset()
    assert.equal((await engine.getState()).state, 'ready')
    const r3 = await engine.startBridgeRun(cardEnvelope(3), PRINCIPAL)
    assert.ok(r3.ok)
  } finally {
    await cleanup(dir, engine)
  }
})

test('resetExpectedRunIds captures displayed session cards or single active run ID', () => {
  assert.equal(resetExpectedRunIds(null), undefined)
  assert.equal(resetExpectedRunIds(undefined), undefined)
  assert.deepEqual(resetExpectedRunIds({ runId: '', sessionCards: [] }), [])
  assert.deepEqual(resetExpectedRunIds({ runId: 'run-1', sessionCards: [] }), ['run-1'])
  assert.deepEqual(resetExpectedRunIds({
    runId: 'run-1',
    sessionCards: [{ runId: 'run-1' }, { runId: 'run-2' }],
  }), ['run-1', 'run-2'])
})

test('snapshot-conditional archive rejects newly admitted or reopened undecided bridge cards and tolerates historical completed native runs', async () => {
  const committedAtIso = '2026-12-01T12:00:00.000Z'
  const reopenRev = 10
  let reopenActive = false
  const reader = async () => ({
    decisions: [{
      id: 'card-2',
      status: reopenActive ? 'reopened' : 'answered',
      revision: reopenRev,
      previous: { choices: ['approve'], by: 'bridge', at: committedAtIso },
      questions: [{ id: 'card-2', question: 'Card #2 reopened?', multiple: false, options: [{ id: 'approve', label: 'Approve' }, { id: 'defer', label: 'Defer' }] }],
    }],
  })
  const { engine, dir } = freshEngine({ multiCardBridge: true, bridgeReader: reader })
  try {
    // 1. Multi-card session: decide & confirm c1 and c2, snapshot their runIds.
    const c1 = await engine.startBridgeRun(cardEnvelope(1), PRINCIPAL)
    const c2 = await engine.startBridgeRun(cardEnvelope(2), PRINCIPAL)
    assert.ok(c1.ok && c2.ok)
    assert.equal((await engine.submitDecision('approve', 'c1 ok', 'snap-k1', CHANNEL, c1.runId)).ok, true)
    assert.equal((await engine.submitDecision('approve', 'c2 ok', 'snap-k2', CHANNEL, c2.runId)).ok, true)
    assert.equal((await engine.dispatchBridgeOps(c1.runId, confirmingDispatcher())).ok, true)
    assert.equal((await engine.dispatchBridgeOps(c2.runId, confirmingDispatcher())).ok, true)

    const snapshotBeforeC3 = await engine.getState()
    const expectedBeforeC3 = resetExpectedRunIds(snapshotBeforeC3)
    assert.deepEqual(expectedBeforeC3, [c1.runId, c2.runId])

    // 2. A new external request (c3) arrives after the browser snapshot -> archive MUST fail closed.
    const c3 = await engine.startBridgeRun(cardEnvelope(3), PRINCIPAL)
    assert.ok(c3.ok)
    await assert.rejects(engine.reset({ expectedRunIds: expectedBeforeC3 }), /SESSION_CHANGED/)

    // Undecided c3 and sibling cards must all remain unarchived in the review queue.
    const afterRejected = await engine.getState()
    assert.deepEqual(afterRejected.sessionCards.map(c => c.runId), [c1.runId, c2.runId, c3.runId])
    assert.equal(afterRejected.sessionCards.find(c => c.runId === c3.runId)?.state, 'decision_required')

    // 3. Decide & confirm c3, then reopen c2 after taking the 3-card snapshot -> stale snapshot MUST fail closed.
    assert.equal((await engine.submitDecision('defer', 'c3 defer', 'snap-k3', CHANNEL, c3.runId)).ok, true)
    assert.equal((await engine.dispatchBridgeOps(c3.runId, confirmingDispatcher())).ok, true)
    const snapshotBeforeReopen = resetExpectedRunIds(await engine.getState())
    assert.deepEqual(snapshotBeforeReopen, [c1.runId, c2.runId, c3.runId])

    reopenActive = true
    const reopened = await engine.observeReopenedDecision(c2.runId)
    assert.ok(reopened.ok)
    await assert.rejects(engine.reset({ expectedRunIds: snapshotBeforeReopen }), /SESSION_CHANGED/)

    // Decide & confirm the reopened card, then archive with the fresh snapshot.
    assert.equal((await engine.submitDecision('approve', 'reopened ok', 'snap-k2-r', CHANNEL, reopened.runId)).ok, true)
    assert.equal((await engine.dispatchBridgeOps(reopened.runId, confirmingDispatcher())).ok, true)
    const freshSnapshot = resetExpectedRunIds(await engine.getState())
    assert.deepEqual(freshSnapshot, [c1.runId, c3.runId, reopened.runId])
    await engine.reset({ expectedRunIds: freshSnapshot })
    assert.equal((await engine.getState()).state, 'ready')

    // 4. Historical completed native run alongside a resolved bridge card must not trigger a false SESSION_CHANGED.
    const nativeRun = await engine.startRun()
    const nativeState = await engine.getState()
    if (nativeState.state === 'running') {
      // Directly mark native run completed in SQLite for deterministic test setup without waiting on timers.
      const db = new Database(path.join(dir, 'state.db'))
      db.prepare("UPDATE runs SET state = 'completed' WHERE id = ?").run(nativeRun.runId)
      db.close()
    }
    const b1 = await engine.startBridgeRun(cardEnvelope(4), PRINCIPAL)
    assert.ok(b1.ok)
    assert.equal((await engine.submitDecision('approve', 'b1 ok', 'snap-b1', CHANNEL, b1.runId)).ok, true)
    assert.equal((await engine.dispatchBridgeOps(b1.runId, confirmingDispatcher())).ok, true)

    const bridgeState = await engine.getState()
    assert.deepEqual(resetExpectedRunIds(bridgeState), [b1.runId])
    await engine.reset({ expectedRunIds: resetExpectedRunIds(bridgeState) })
    assert.equal((await engine.getState()).state, 'ready')

    // 5. Disabling multiCardBridge while >1 unarchived bridge runs exist keeps all cards
    // visible, decidable, and archivable via expectedRunIds (never wedging with SESSION_CHANGED)
    // while still refusing new intakes with ACTIVE_RUN_EXISTS.
    const m1 = await engine.startBridgeRun(cardEnvelope(5), PRINCIPAL)
    const m2 = await engine.startBridgeRun(cardEnvelope(6), PRINCIPAL)
    assert.ok(m1.ok && m2.ok)

    const singleModeEngine = new ConsoleEngine('multi-tenant', {
      runs: new SqliteRunStore(dir),
      receipts: new SqliteReceiptStore(path.join(dir, 'consumption.db')),
      multiCardBridge: false,
    })
    try {
      assert.deepEqual(await singleModeEngine.startBridgeRun(cardEnvelope(7), PRINCIPAL), { ok: false, error: 'ACTIVE_RUN_EXISTS' })
      const downgradedState = await singleModeEngine.getState()
      assert.deepEqual(downgradedState.sessionCards.map(c => c.runId), [m1.runId, m2.runId])
      assert.equal((await singleModeEngine.submitDecision('approve', 'm1 ok', 'snap-m1', CHANNEL, m1.runId)).ok, true)
      assert.equal((await singleModeEngine.submitDecision('defer', 'm2 defer', 'snap-m2', CHANNEL, m2.runId)).ok, true)
      assert.equal((await singleModeEngine.dispatchBridgeOps(m1.runId, confirmingDispatcher())).ok, true)
      assert.equal((await singleModeEngine.dispatchBridgeOps(m2.runId, confirmingDispatcher())).ok, true)
      const resolvedDowngraded = await singleModeEngine.getState()
      assert.deepEqual(resetExpectedRunIds(resolvedDowngraded), [m1.runId, m2.runId])
      await singleModeEngine.reset({ expectedRunIds: resetExpectedRunIds(resolvedDowngraded) })
      assert.equal((await singleModeEngine.getState()).state, 'ready')
    } finally {
      await singleModeEngine.close().catch(() => {})
    }
  } finally {
    await cleanup(dir, engine)
  }
})

test('HTTP DELETE /api/state validates expectedRunIds and rejects stale snapshots when a new undecided card arrives', async () => {
  const saved = { ...process.env }
  const bridgeToken = 'delete-snapshot-bridge-token-0123456789abcdef'
  const bridgeHash = createHash('sha256').update(bridgeToken).digest('hex')
  const passcode = 'delete-snapshot-operator-passcode'
  process.env.WD_CONSOLE_DIR = SINGLETON_DIR
  process.env.WD_BRIDGE_MULTI_CARD = '1'
  process.env.WD_BRIDGE_MAX_ACTIVE_CARDS = '4'
  process.env.WD_BRIDGE_TOKEN_HASH = bridgeHash
  process.env.WD_OPERATOR_PASSCODE_HASH = sha256Hex(passcode)
  delete process.env.WD_PROFILE
  resetSessionsForTests()

  try {
    await resetSingletonState()
    const login = await loginOperator(passcode)
    assert.equal(login.ok, true)
    if (!login.ok) throw new Error('login failed')
    const cookie = `${OPERATOR_COOKIE_NAME}=${login.token}`

    // Malformed payloads, unrecognized keys, and unreadable request bodies fail closed with 400.
    const badJson = await deleteState(new Request('http://localhost:3100/api/state', {
      method: 'DELETE',
      headers: { cookie, 'content-type': 'application/json' },
      body: '{not-json',
    }) as unknown as NextRequest)
    assert.equal(badJson.status, 400)
    assert.deepEqual(await badJson.json(), { ok: false, error: 'INVALID_RESET_REQUEST' })

    for (const invalidBody of [{}, { expectedRunId: ['run-1'] }, { expectedRunIds: ['run-1'], extra: true }]) {
      const unknownKeys = await deleteState(new Request('http://localhost:3100/api/state', {
        method: 'DELETE',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify(invalidBody),
      }) as unknown as NextRequest)
      assert.equal(unknownKeys.status, 400)
      assert.deepEqual(await unknownKeys.json(), { ok: false, error: 'INVALID_RESET_REQUEST' })
    }

    const unreadableReq = {
      headers: new Headers({ cookie, 'content-type': 'application/json' }),
      text: () => Promise.reject(new Error('stream aborted')),
    } as unknown as NextRequest
    const unreadableRes = await deleteState(unreadableReq)
    assert.equal(unreadableRes.status, 400)
    assert.deepEqual(await unreadableRes.json(), { ok: false, error: 'INVALID_RESET_REQUEST' })

    const badIds = await deleteState(new Request('http://localhost:3100/api/state', {
      method: 'DELETE',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ expectedRunIds: [''] }),
    }) as unknown as NextRequest)
    assert.equal(badIds.status, 400)
    assert.deepEqual(await badIds.json(), { ok: false, error: 'INVALID_EXPECTED_RUN_IDS' })

    // Admit card 1, decide & confirm it, capture browser snapshot.
    const r1Res = await postExternal(new Request('http://localhost:3100/api/external/decisions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${bridgeToken}` },
      body: JSON.stringify(cardEnvelope(101)),
    }) as unknown as NextRequest)
    assert.equal(r1Res.status, 201)
    const { runId: runId1 } = await r1Res.json() as { runId: string }

    const d1Res = await postDecision(new Request('http://localhost:3100/api/decision', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ runId: runId1, choice: 'approve', rationale: 'ok 1', idempotencyKey: 'http-snap-1' }),
    }) as unknown as NextRequest)
    assert.equal(d1Res.status, 200)
    assert.equal((await singletonEngine.dispatchBridgeOps(runId1, confirmingDispatcher())).ok, true)

    const snapshot1Res = await getState(new Request('http://localhost:3100/api/state', { headers: { cookie } }) as unknown as NextRequest)
    const snapshot1 = await snapshot1Res.json() as { runId: string, sessionCards: Array<{ runId: string }> }
    const expected1 = resetExpectedRunIds(snapshot1)
    assert.deepEqual(expected1, [runId1])

    // Card 2 arrives AFTER the browser snapshot and BEFORE the operator clicks archive.
    const r2Res = await postExternal(new Request('http://localhost:3100/api/external/decisions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${bridgeToken}` },
      body: JSON.stringify(cardEnvelope(102)),
    }) as unknown as NextRequest)
    assert.equal(r2Res.status, 201)
    const { runId: runId2 } = await r2Res.json() as { runId: string }

    // Stale snapshot DELETE MUST be rejected with 409 SESSION_CHANGED, leaving card 2 unarchived.
    const staleDelete = await deleteState(new Request('http://localhost:3100/api/state', {
      method: 'DELETE',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ expectedRunIds: expected1 }),
    }) as unknown as NextRequest)
    assert.equal(staleDelete.status, 409)
    assert.deepEqual(await staleDelete.json(), { ok: false, error: 'SESSION_CHANGED' })

    // Verify card 2 is still awaiting a human decision in GET /api/state.
    const afterStaleRes = await getState(new Request('http://localhost:3100/api/state', { headers: { cookie } }) as unknown as NextRequest)
    const afterStale = await afterStaleRes.json() as { sessionCards: Array<{ runId: string, state: string }> }
    assert.deepEqual(afterStale.sessionCards.map(c => c.runId), [runId1, runId2])
    assert.equal(afterStale.sessionCards.find(c => c.runId === runId2)?.state, 'decision_required')

    // Decide & confirm card 2, then archive with the updated snapshot.
    const d2Res = await postDecision(new Request('http://localhost:3100/api/decision', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ runId: runId2, choice: 'defer', rationale: 'defer 2', idempotencyKey: 'http-snap-2' }),
    }) as unknown as NextRequest)
    assert.equal(d2Res.status, 200)
    assert.equal((await singletonEngine.dispatchBridgeOps(runId2, confirmingDispatcher())).ok, true)

    const freshDelete = await deleteState(new Request('http://localhost:3100/api/state', {
      method: 'DELETE',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ expectedRunIds: [runId1, runId2] }),
    }) as unknown as NextRequest)
    assert.equal(freshDelete.status, 200)
    assert.deepEqual(await freshDelete.json(), { ok: true })
  } finally {
    await resetSingletonState().catch(() => {})
    resetSessionsForTests()
    process.env = saved
  }
})
