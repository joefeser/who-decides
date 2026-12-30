import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { reopenedRequest } from './reopened-decision'
import { ConsoleEngine } from './state'
import { SqliteRunStore } from './store/sqlite-run-store'
import { SqliteReceiptStore } from './store/sqlite-receipt-store'

const env = { schema: 'who-decides.decision-request.v0', sourceSystem: 'chopin', question: 'Continue?', options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }], coordination: { documentId: 'doc', questionId: 'card', revision: 0 }, contextRefs: ['chopin:doc:doc'], digests: [{ algorithm: 'sha256', value: 'a'.repeat(64) }] }
const settled = { choices: ['yes'], by: 'bridge', at: '2026-11-25T15:25:50.000Z' }
const snapshot = () => ({ decisions: [{ id: 'card', status: 'reopened', revision: 2, previous: settled, questions: [{ id: 'inner', question: 'Continue?', multiple: false, options: env.options }] }] })
const result = { status: 'answered', replayed: false, decisionId: 'card', resolver: 'bridge', committedAt: Date.parse(settled.at) / 1000, answers: { inner: 'Yes' }, decision: { id: 'card', status: 'answered', settled: { by: 'bridge', at: Date.parse(settled.at) / 1000, optionIds: ['yes'], answers: { inner: 'Yes' } } } }
const confirmed = { outcome: 'confirmed', result }
const principal = { principal: 'machine:chopin-bridge', credentialRef: 'machine-token-0123456789abcdef' }
const channel = { sessionReference: 'op-session-deadbeefdeadbeef', authEventRef: 'op-passcode-login:2026-11-25T00:00:00.000Z' }

test('upstream reopened cycle requires matching attributed previous settlement', () => {
  const result = reopenedRequest(env, snapshot(), confirmed, 'prior')
  assert.equal(result.envelope.coordination.revision, 2)
  for (const patch of [{ committedAt: 1 }, { resolver: 'other' }, { decisionId: 'other' }, { status: 'reopened' }]) {
    assert.throws(() => reopenedRequest(env, snapshot(), { ...confirmed, result: { ...confirmed.result, ...patch } }, 'prior'), /MISMATCH/)
  }
  assert.throws(() => reopenedRequest(env, snapshot(), { outcome: 'confirmed', result: { settled } }, 'prior'), /MISMATCH/)

  for (const patch of [{ id: 'other' }, { status: 'reopened' }, { settled: { ...confirmed.result.decision.settled, at: confirmed.result.committedAt + 0.25 } }, { settled: { ...confirmed.result.decision.settled, optionIds: ['yes', 'yes'] } }]) {
    assert.throws(() => reopenedRequest(env, snapshot(), { ...confirmed, result: { ...confirmed.result, decision: { ...confirmed.result.decision, ...patch } } }, 'prior'), /MISMATCH/)
  }
  assert.ok(result.envelope.contextRefs.includes('who-decides:prior-run:prior'))
  for (const field of ['by', 'at', 'choices'] as const) {
    const bad = structuredClone(snapshot())
    Object.assign(bad.decisions[0].previous, { [field]: field === 'choices' ? ['no'] : 'different' })
    assert.throws(() => reopenedRequest(env, bad, confirmed, 'prior'), /MISMATCH/)
  }
  const answered = snapshot(); answered.decisions[0].status = 'answered'
  assert.throws(() => reopenedRequest(env, answered, confirmed, 'prior'), /NOT_REOPENED/)
  const missing = snapshot(); missing.decisions = []
  assert.throws(() => reopenedRequest(env, missing, confirmed, 'prior'), /UNAVAILABLE/)
  const duplicate = snapshot(); duplicate.decisions.push(duplicate.decisions[0])
  assert.throws(() => reopenedRequest(env, duplicate, confirmed, 'prior'), /UNAVAILABLE/)
})

test('concurrent reopen observation preserves old receipt, opens one unanswered cycle and survives restart', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'wd-reopen-'))
  const calls: unknown[] = []
  let currentSnapshot = snapshot()
  const create = () => new ConsoleEngine('test', { runs: new SqliteRunStore(dir), receipts: new SqliteReceiptStore(path.join(dir, "consumption.db")), bridgeReader: async () => currentSnapshot, bridgeDispatcher: async op => { calls.push(op.payload); return { kind: 'confirmed', result: { ...result, decision: { ...result.decision, settled: { ...result.decision.settled, optionIds: (op.payload as { arguments: { optionIds: string[] } }).arguments.optionIds } } } } } })
  let engine = create()
  try {
    const first = await engine.startBridgeRun(env, principal); assert.ok(first.ok)
    await assert.rejects(engine.observeReopenedDecision(first.runId), /UNCONFIRMED/)
    assert.ok((await engine.submitDecision('yes', 'first human choice', 'original', channel)).ok)
    const original = await engine.getState()
    const results = await Promise.all([engine.observeReopenedDecision(first.runId), engine.observeReopenedDecision(first.runId)])
    assert.equal(results[0].runId, results[1].runId)
    const next = await engine.getState()
    assert.equal(next.state, 'decision_required'); assert.equal(next.decision, null); assert.equal(next.outbox.length, 0)
    assert.equal(calls.length, 1)
    assert.equal((await engine.resumeBridgeOps(first.runId)).error, 'RUN_CHANGED')
    await engine.close(); engine = create()
    assert.equal((await engine.getState()).runId, next.runId)
    assert.equal((await engine.getState()).decision, null)
    currentSnapshot = snapshot(); currentSnapshot.decisions[0].status = 'answered'
    assert.equal((await engine.submitDecision('no', 'stale view', 'stale-choice', channel)).error, 'REOPENED_CARD_CHANGED_OR_UNAVAILABLE')
    assert.equal((await engine.getState()).outbox.length, 0)
    currentSnapshot = snapshot()
    assert.ok((await engine.submitDecision('no', 'new human choice', 'new-choice', channel)).ok)
    const second = await engine.getState()
    assert.notEqual(second.outbox[0].opKey, original.outbox[0].opKey)
    assert.equal(second.decision?.choice, 'no')
    assert.equal(calls.length, 2)
    const db = new Database(path.join(dir, 'state.db'), { readonly: true })
    try {
      assert.equal((db.prepare('SELECT archived FROM runs WHERE id = ?').get(first.runId) as { archived: number }).archived, 1)
      assert.equal((db.prepare('SELECT status FROM outbox_ops WHERE run_id = ?').get(first.runId) as { status: string }).status, 'confirmed')
      assert.ok(db.prepare("SELECT 1 FROM artifacts WHERE run_id = ? AND name = 'bridge-decision'").get(first.runId))
      assert.equal((db.prepare('SELECT COUNT(*) AS n FROM runs').get() as { n: number }).n, 2)
    } finally { db.close() }

  } finally { await engine.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('local reconcile route denies an anonymous caller before reading Chopin', async () => {
  const previous = process.env.WD_PROFILE
  process.env.WD_PROFILE = 'private-local'
  try {
    const { POST } = await import('../../app/api/bridge/reconcile/route')
    const response = await POST(new Request('http://localhost/api/bridge/reconcile', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ runId: 'run-any' }) }) as import('next/server').NextRequest)
    assert.equal(response.status, 401)
  } finally { if (previous === undefined) delete process.env.WD_PROFILE; else process.env.WD_PROFILE = previous }
})

test('question-targeted bridge requests resolve their unique containing card and preserve settlement checks', () => {
  const questionTargetedEnv = { ...env, coordination: { ...env.coordination, questionId: 'inner' } }
  const confirmedWithQuestions = {
    ...confirmed,
    result: {
      ...confirmed.result,
      decision: { ...confirmed.result.decision, questions: snapshot().decisions[0].questions },
    },
  }
  const resolved = reopenedRequest(questionTargetedEnv, snapshot(), confirmedWithQuestions, 'prior-q')
  assert.equal(resolved.envelope.coordination.questionId, 'inner')
  assert.equal(resolved.envelope.coordination.revision, 2)
  assert.ok(resolved.envelope.contextRefs.includes('who-decides:prior-run:prior-q'))

  // Ambiguous matches fail closed whether colliding across question IDs or card/question IDs.
  const duplicateQuestion = snapshot()
  duplicateQuestion.decisions.push({ ...structuredClone(duplicateQuestion.decisions[0]), id: 'card-2' })
  assert.throws(() => reopenedRequest(questionTargetedEnv, duplicateQuestion, confirmedWithQuestions, 'prior-q'), /CARD_UNAVAILABLE/)

  const cardQuestionCollision = snapshot()
  cardQuestionCollision.decisions.push({ ...structuredClone(cardQuestionCollision.decisions[0]), id: 'inner', questions: [{ id: 'other', question: 'Other?', multiple: false, options: env.options }] })
  assert.throws(() => reopenedRequest(questionTargetedEnv, cardQuestionCollision, confirmedWithQuestions, 'prior-q'), /CARD_UNAVAILABLE/)

  // Missing containing card ID cannot pass settlement correlation via undefined === undefined.
  const missingCardId = snapshot() as { decisions: Array<Record<string, unknown>> }
  delete missingCardId.decisions[0].id
  assert.throws(() => reopenedRequest(questionTargetedEnv, missingCardId, {
    outcome: 'confirmed',
    result: { ...confirmed.result, decisionId: undefined, decision: { ...confirmed.result.decision, id: undefined } },
  }, 'prior-q'), /CARD_UNAVAILABLE/)

  // Settlement echoing a different question ID (or empty questions) fails closed.
  for (const badQuestions of [[], [{ id: 'different-question' }]]) {
    assert.throws(() => reopenedRequest(questionTargetedEnv, snapshot(), {
      ...confirmed,
      result: { ...confirmed.result, decision: { ...confirmed.result.decision, questions: badQuestions } },
    }, 'prior-q'), /PREVIOUS_SETTLEMENT_MISMATCH/)
  }

  // Multi-question containing cards remain unsupported.
  const multiQuestion = snapshot()
  multiQuestion.decisions[0].questions.push({ id: 'second', question: 'Second?', multiple: false, options: env.options })
  assert.throws(() => reopenedRequest(questionTargetedEnv, multiQuestion, confirmedWithQuestions, 'prior-q'), /CARD_SHAPE_UNSUPPORTED/)
})

test('predecessor context references stay bounded across full 32-ref envelopes and repeated reopen cycles', async () => {
  const maxRefs = Array.from({ length: 32 }, (_, index) => `chopin:ref:${index}`)
  let rolling = { ...env, coordination: { ...env.coordination, questionId: 'inner' }, contextRefs: maxRefs }
  const confirmedWithQuestions = {
    ...confirmed,
    result: {
      ...confirmed.result,
      decision: { ...confirmed.result.decision, questions: snapshot().decisions[0].questions },
    },
  }
  const firstReopen = reopenedRequest(rolling, snapshot(), confirmedWithQuestions, 'run-initial')
  assert.equal(firstReopen.envelope.contextRefs.length, 32)
  assert.deepEqual(firstReopen.envelope.contextRefs.slice(0, 31), maxRefs.slice(0, 31))
  assert.equal(firstReopen.envelope.contextRefs[31], 'who-decides:prior-run:run-initial')

  // Repeated reconsiderations on a 1-reference walkthrough never accumulate predecessor ancestry.
  let walkthrough: unknown = env
  for (let cycle = 1; cycle <= 40; cycle += 1) {
    const reopened = reopenedRequest(walkthrough, snapshot(), confirmed, `run-cycle-${cycle}`)
    assert.deepEqual(reopened.envelope.contextRefs, ['chopin:doc:doc', `who-decides:prior-run:run-cycle-${cycle}`])
    walkthrough = reopened.envelope
  }

  // End-to-end ConsoleEngine verification across multiple question-targeted, 32-ref reopen cycles.
  const dir = mkdtempSync(path.join(tmpdir(), 'wd-reopen-bounded-'))
  let currentRevision = 0
  let currentChoice = 'yes'
  let currentAt = '2026-11-25T15:25:50.000Z'
  const liveSnapshot = () => ({
    decisions: [{
      id: 'card',
      status: 'reopened',
      revision: currentRevision,
      previous: { choices: [currentChoice], by: 'bridge', at: currentAt },
      questions: [{ id: 'inner', question: 'Continue?', multiple: false, options: env.options }],
    }],
  })
  let settleTick = 0
  const engine = new ConsoleEngine('test', {
    runs: new SqliteRunStore(dir),
    receipts: new SqliteReceiptStore(path.join(dir, 'consumption.db')),
    bridgeReader: async () => liveSnapshot(),
    bridgeDispatcher: async op => {
      const optionIds = (op.payload as { arguments: { optionIds: string[] } }).arguments.optionIds
      currentChoice = optionIds[0]!
      currentAt = `2026-11-25T15:25:5${settleTick}.000Z`
      settleTick += 1
      const epochSeconds = Date.parse(currentAt) / 1000
      return {
        kind: 'confirmed',
        result: {
          status: 'answered',
          replayed: false,
          decisionId: 'card',
          resolver: 'bridge',
          committedAt: epochSeconds,
          answers: { inner: currentChoice === 'yes' ? 'Yes' : 'No' },
          decision: {
            id: 'card',
            status: 'answered',
            questions: [{ id: 'inner', question: 'Continue?', multiple: false, options: env.options }],
            settled: { by: 'bridge', at: epochSeconds, optionIds, answers: { inner: currentChoice === 'yes' ? 'Yes' : 'No' } },
          },
        },
      }
    },
  })
  try {
    const start = await engine.startBridgeRun(rolling, principal)
    assert.ok(start.ok)
    let activeRunId = start.runId
    for (const [index, choice] of (['yes', 'no', 'yes'] as const).entries()) {
      assert.deepEqual(await engine.submitDecision(choice, `choice-${index}`, `idem-${index}`, channel), { ok: true })
      currentRevision += 2
      const reopened = await engine.observeReopenedDecision(activeRunId)
      assert.ok(reopened.ok)
      const state = await engine.getState()
      assert.equal(state.runId, reopened.runId)
      assert.equal(state.decisionRequest?.contextRefs?.length, 32)
      assert.deepEqual(
        state.decisionRequest?.contextRefs?.filter(ref => ref.startsWith('who-decides:prior-run:')),
        [`who-decides:prior-run:${activeRunId}`],
      )
      activeRunId = reopened.runId
    }
    assert.deepEqual(await engine.submitDecision('no', 'final-choice', 'idem-final', channel), { ok: true })
  } finally {
    await engine.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
