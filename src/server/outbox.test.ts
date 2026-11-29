/* Outbox tests (A2): the one-transaction rule, exact-payload replay,
 * unknown-outcome retention, same-key retry semantics, and the untouched
 * refusal probe. Run: npm run test:outbox */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { ConsoleEngine } from './state'
import { Outbox, mayHaveLeftWire } from './outbox'
import { createChopinOutboxDispatcher } from './chopin-transport'
import { SqliteRunStore } from './store/sqlite-run-store'
import type { OutboxDispatcher, OutboxDispatchOutcome } from './outbox'
import type { OutboxOpRow } from './store/store'

const CHANNEL = { sessionReference: 'op-session-deadbeefdeadbeef', authEventRef: 'op-passcode-login:2026-11-01T00:00:00.000Z' }
const PRINCIPAL = { principal: 'machine:chopin-bridge', credentialRef: 'machine-token-0123456789abcdef' }

function envelope(): Record<string, unknown> {
  return {
    schema: 'who-decides.decision-request.v0',
    sourceSystem: 'chopin',
    question: 'Approve the dependency upgrade implementation graph?',
    options: [{ id: 'approve' }, { id: 'send_back' }],
    coordination: { documentId: 'https://chopin.test/d/abc123', questionId: 'runtime-floor', revision: 7 },
    contextRefs: ['chopin:doc:abc123'],
    digests: [{ algorithm: 'sha256', value: 'a'.repeat(64), of: 'draft-graph' }],
  }
}

function freshEngine(bridgeDispatcher?: OutboxDispatcher): { engine: ConsoleEngine, dir: string } {
  const dir = mkdtempSync(path.join(tmpdir(), 'wd-outbox-test-'))
  process.env.WD_CONSOLE_DIR = dir
  return { engine: new ConsoleEngine('default', { ...(bridgeDispatcher ? { bridgeDispatcher } : {}) }), dir }
}

async function cleanup(dir: string, engine: ConsoleEngine): Promise<void> {
  delete process.env.WD_CONSOLE_DIR
  await engine.close()
  rmSync(dir, { recursive: true, force: true })
}

async function decide(engine: ConsoleEngine): Promise<string> {
  const intake = await engine.startBridgeRun(envelope(), PRINCIPAL)
  if (!intake.ok) throw new Error(`intake failed: ${intake.error}`)
  const result = await engine.submitDecision('approve', 'counters and digest verified', 'key-1', CHANNEL)
  if (!result.ok) throw new Error(`decision failed: ${result.error}`)
  return intake.runId
}

function ops(dir: string): OutboxOpRow[] {
  const db = new Database(path.join(dir, 'state.db'))
  const rows = db.prepare('SELECT * FROM outbox_ops').all() as OutboxOpRow[]
  db.close()
  return rows
}

/** A receiver fake with B4's discipline: an identical retry replays the
 * ORIGINAL result; calls are recorded so tests can assert exact payloads. */
function receiver(originalResult: Record<string, unknown> = { state: 'answered', settled: 'approve' }) {
  const calls: Array<{ opKey: string, payload: unknown }> = []
  let answered = false
  const dispatch: OutboxDispatcher = async op => {
    calls.push({ opKey: op.opKey, payload: op.payload })
    if (!answered) {
      answered = true
      return { kind: 'confirmed', result: originalResult }
    }
    // Same key again: B4 replays the original result.
    return { kind: 'confirmed', result: originalResult }
  }
  return { dispatch, calls }
}

test('the decision and its outbound intent commit together (one transaction)', async () => {
  const { engine, dir } = freshEngine()
  try {
    const runId = await decide(engine)
    const rows = ops(dir)
    assert.equal(rows.length, 1, 'exactly one outbound op — the answer')
    const op = rows[0]!
    assert.equal(op.kind, 'answer')
    assert.equal(op.target_system, 'chopin')
    assert.equal(op.status, 'pending', 'no transport was wired: intent committed, dispatch not yet attempted')
    assert.equal(op.op_key, `wd:${runId}:answer`)
    // The payload mirrors chopin's answer_decision contract, built ONLY
    // from the persisted intake envelope + recorded choice. chopin refuses
    // unknown arguments, so the intake's questionId ships as decisionId and
    // this exact key set is the contract.
    assert.deepEqual(JSON.parse(op.payload_json), {
      tool: 'answer_decision',
      arguments: {
        id: 'https://chopin.test/d/abc123',
        decisionId: 'runtime-floor',
        revision: 7,
        optionIds: ['approve'],
        idempotencyKey: `wd:${runId}:answer`,
      },
    })
    // And the decision row exists — they committed together.
    const db = new Database(path.join(dir, 'state.db'))
    const run = db.prepare('SELECT decision_json FROM runs WHERE id = ?').get(runId) as { decision_json: string }
    db.close()
    assert.ok(run.decision_json, 'the decision intent is recorded in the same commit')
    // Surface: getState lists the op for the console.
    assert.equal((await engine.getState()).outbox.length, 1)
  } finally {
    await cleanup(dir, engine)
  }
})

test('a decision that fails before the intent commits enqueues NOTHING', async () => {
  const { engine, dir } = freshEngine()
  try {
    const intake = await engine.startBridgeRun(envelope(), PRINCIPAL)
    if (!intake.ok) throw new Error('intake failed')
    const invalid = await engine.submitDecision('create_draft_pr', 'fixture option', 'k', CHANNEL)
    assert.equal(invalid.ok, false)
    assert.equal(ops(dir).length, 0, 'no decision, no dispatch intent — neither can exist alone')
  } finally {
    await cleanup(dir, engine)
  }
})

test('intent-without-dispatch resumes with the exact persisted payload', async () => {
  const { engine, dir } = freshEngine()
  try {
    const runId = await decide(engine)
    const before = ops(dir)[0]!

    const rcv = receiver()
    const result = await engine.dispatchBridgeOps(runId, rcv.dispatch)
    assert.equal(result.ok, true)
    assert.equal(result.outcomes?.[0]?.status, 'confirmed')

    assert.equal(rcv.calls.length, 1)
    assert.deepEqual(rcv.calls[0]!.payload, JSON.parse(before.payload_json), 'the dispatcher received the exact persisted bytes')
    // "The world moved on": a fresh read would now say revision 8. The
    // outbox replays the INTAKE-TIME revision — never a fresh read.
    const args = (rcv.calls[0]!.payload as { arguments: { revision: number } }).arguments
    assert.equal(args.revision, 7, 'the intake-time revision is replayed, not refreshed')

    const after = ops(dir)[0]!
    assert.equal(after.status, 'confirmed')
    assert.deepEqual(JSON.parse(after.result_json!), { outcome: 'confirmed', result: { state: 'answered', settled: 'approve' } })
  } finally {
    await cleanup(dir, engine)
  }
})

test('a lost response resolves unknown — retained, never guessed up or down', async () => {
  const { engine, dir } = freshEngine()
  try {
    const runId = await decide(engine)
    // The transport reports: sent, no response (crash window after the
    // receiver may have acted).
    const lost: OutboxDispatcher = async () => ({ kind: 'unknown', detail: 'no response before disconnect' })
    const first = await engine.dispatchBridgeOps(runId, lost)
    assert.equal(first.outcomes?.[0]?.status, 'unknown')

    const op = ops(dir)[0]!
    assert.equal(op.status, 'unknown')
    assert.deepEqual(JSON.parse(op.result_json!), { outcome: 'unknown', detail: 'no response before disconnect' })
    assert.equal((await engine.getState()).outbox[0]?.status, 'unknown', 'the console shows unknown — not success, not failure')

    // A still-silent retry keeps it unknown.
    const second = await engine.dispatchBridgeOps(runId, lost)
    assert.equal(second.outcomes?.[0]?.status, 'unknown')
    assert.equal(ops(dir)[0]!.status, 'unknown')
  } finally {
    await cleanup(dir, engine)
  }
})

test('the dispatcher learns whether an earlier wire attempt already left', async () => {
  const { engine, dir } = freshEngine()
  try {
    const runId = await decide(engine)
    const retries: boolean[] = []
    const seen: OutboxDispatcher = async op => {
      retries.push(op.retried)
      return { kind: 'unknown', detail: 'no response before disconnect' }
    }
    await engine.dispatchBridgeOps(runId, seen)
    await engine.dispatchBridgeOps(runId, seen)
    assert.deepEqual(retries, [false, true], 'a never-sent op is not a retry; a resumed one is')
  } finally {
    await cleanup(dir, engine)
  }
})

/** A chopin scripted one response per request, in order; records every method it saw. */
function scriptedChopin(script: Array<() => Response>) {
  const calls: string[] = []
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    calls.push((JSON.parse(String(init?.body)) as { method: string }).method)
    return script.shift()!()
  }) as unknown as typeof fetch
  return { calls, fetchImpl }
}

const ALREADY_ANSWERED = {
  isError: true,
  structuredContent: { code: 'already-settled', status: 'answered', resolver: 'joefeser' },
  content: [{ type: 'text', text: JSON.stringify({ code: 'already-settled', status: 'answered', resolver: 'joefeser' }) }],
}

test('an attempt refused before the wire leaves the op on its first attempt', async () => {
  // A rejected handshake sends nothing. Once the token is fixed, a refusal
  // that names an answered decision is someone else's settle for certain —
  // no answer of this op ever left — and must resolve as it would on any
  // first attempt, not as a retry that may have committed.
  const chopin = scriptedChopin([
    () => new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 }),
    () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }), { status: 200, headers: { 'mcp-session-id': 'sess-1' } }),
    () => new Response(null, { status: 202 }),
    () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 2, result: ALREADY_ANSWERED }), { status: 200 }),
  ])
  const transport = createChopinOutboxDispatcher({ baseUrl: 'http://chopin.test', token: 'pat-test', fetchImpl: chopin.fetchImpl })
  const { engine, dir } = freshEngine(transport)
  try {
    const runId = await decide(engine)
    assert.deepEqual(chopin.calls, ['initialize'], 'the transport saw only the handshake — no tools/call left')
    let op = ops(dir)[0]!
    assert.equal(op.status, 'unknown')
    assert.deepEqual(JSON.parse(op.result_json!), {
      outcome: 'unknown',
      detail: 'chopin rejected the request (HTTP 401 — check the bridge token and the Origin allowlist)',
      sent: false,
    })

    const resumed = await engine.dispatchBridgeOps(runId, transport)
    assert.equal(resumed.outcomes?.[0]?.status, 'failed')
    op = ops(dir)[0]!
    assert.equal(op.status, 'failed')
    assert.equal((JSON.parse(op.result_json!) as { error: string }).error, 'chopin refused: already-settled — the decision is answered, settled by joefeser')
    assert.deepEqual(chopin.calls.slice(1), ['initialize', 'notifications/initialized', 'tools/call'])
  } finally {
    await cleanup(dir, engine)
  }
})

test('a retry that may have committed stays unknown', async () => {
  // The other side of it: an attempt that did send and lost its response
  // makes the next one a retry, and the same refusal then stays unknown —
  // it may be this op's own answer.
  const chopin = scriptedChopin([
    () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }), { status: 200, headers: { 'mcp-session-id': 'sess-1' } }),
    () => new Response(null, { status: 202 }),
    () => new Response('gone', { status: 502 }),
    () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }), { status: 200, headers: { 'mcp-session-id': 'sess-1' } }),
    () => new Response(null, { status: 202 }),
    () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 2, result: ALREADY_ANSWERED }), { status: 200 }),
  ])
  const transport = createChopinOutboxDispatcher({ baseUrl: 'http://chopin.test', token: 'pat-test', fetchImpl: chopin.fetchImpl })
  const { engine, dir } = freshEngine(transport)
  try {
    const runId = await decide(engine)
    let op = ops(dir)[0]!
    assert.equal(op.status, 'unknown')
    assert.equal((JSON.parse(op.result_json!) as { sent: boolean }).sent, true, 'the tools/call left')

    const resumed = await engine.dispatchBridgeOps(runId, transport)
    assert.equal(resumed.outcomes?.[0]?.status, 'unknown')
    op = ops(dir)[0]!
    assert.equal(op.status, 'unknown')
    assert.match((JSON.parse(op.result_json!) as { detail: string }).detail, /an earlier attempt of this answer may be the one that settled it/)
  } finally {
    await cleanup(dir, engine)
  }
})

test('once an answer has left the wire, the op is a retry from then on', async () => {
  // An attempt sends and loses the response. The next cannot even reach
  // chopin — the receiver that lost the response is the one most likely to
  // refuse the handshake. The one after that finds chopin back, reporting
  // an answered decision it cannot tell from this op's own answer. An
  // attempt that sent nothing does not unsend the one before it.
  const handshake = [
    () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }), { status: 200, headers: { 'mcp-session-id': 'sess-1' } }),
    () => new Response(null, { status: 202 }),
  ]
  const chopin = scriptedChopin([
    ...handshake,
    () => { throw new TypeError('socket hang up') },
    () => { throw new TypeError('fetch failed') },
    ...handshake,
    () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 2, result: ALREADY_ANSWERED }), { status: 200 }),
  ])
  const transport = createChopinOutboxDispatcher({ baseUrl: 'http://chopin.test', token: 'pat-test', fetchImpl: chopin.fetchImpl })
  const { engine, dir } = freshEngine(transport)
  try {
    const runId = await decide(engine)
    assert.deepEqual(JSON.parse(ops(dir)[0]!.result_json!), { outcome: 'unknown', detail: 'chopin unreachable', sent: true })

    const before = chopin.calls.length
    await engine.dispatchBridgeOps(runId, transport)
    assert.equal(chopin.calls.length - before, 1, 'the refused handshake: one request, and it was not the call')
    assert.deepEqual(JSON.parse(ops(dir)[0]!.result_json!), { outcome: 'unknown', detail: 'chopin unreachable', sent: true })

    const third = await engine.dispatchBridgeOps(runId, transport)
    assert.equal(third.outcomes?.[0]?.status, 'unknown')
    assert.match((JSON.parse(ops(dir)[0]!.result_json!) as { detail: string }).detail, /an earlier attempt of this answer may be the one that settled it/)
  } finally {
    await cleanup(dir, engine)
  }
})

test('an attempt superseded by a forced claim cannot write over the one that took its place', async () => {
  // The first attempt hangs after claiming. The operator forces a second,
  // which sends and loses the response. When the first finally gives up —
  // having sent nothing — its result must not land on the op, or the op
  // would be remembered as never sent.
  const { engine, dir } = freshEngine()
  const firstStore = new SqliteRunStore(dir)
  const secondStore = new SqliteRunStore(dir)
  try {
    const runId = await decide(engine)
    let release: (outcome: OutboxDispatchOutcome) => void = () => {}
    const held = new Promise<OutboxDispatchOutcome>(resolve => { release = resolve })
    const first = new Outbox(firstStore).dispatch(runId, () => held)
    for (let i = 0; i < 200 && (await secondStore.getOutboxOps(runId))[0]!.status !== 'dispatched'; i++) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    assert.equal((await secondStore.getOutboxOps(runId))[0]!.status, 'dispatched', 'the first attempt claimed and is in flight')

    await new Outbox(secondStore).dispatch(runId, async op => {
      assert.equal(op.retried, true, 'an attempt abandoned in flight makes the forced one a retry')
      return { kind: 'unknown', detail: 'response lost', sent: true }
    }, { force: true })

    release({ kind: 'unknown', detail: 'chopin unreachable', sent: false })
    await first
    const op = (await secondStore.getOutboxOps(runId))[0]!
    assert.equal(op.status, 'unknown')
    assert.deepEqual(JSON.parse(op.result_json!), { outcome: 'unknown', detail: 'response lost', sent: true }, 'the forced attempt\'s result stands')
  } finally {
    await firstStore.close()
    await secondStore.close()
    await cleanup(dir, engine)
  }
})

test('a superseded attempt reports the op as the store holds it, never what it was shown', async () => {
  // The same forced recovery, with one difference: when the superseded
  // attempt is released, the receiver hands it a genuine settle. Nothing of
  // that lands — the op is the forced attempt's now — so it must not be
  // reported as the op's outcome either, or the operator is told an answer
  // was recorded that was not.
  const { engine, dir } = freshEngine()
  const firstStore = new SqliteRunStore(dir)
  const secondStore = new SqliteRunStore(dir)
  try {
    const runId = await decide(engine)
    let release: (outcome: OutboxDispatchOutcome) => void = () => {}
    const held = new Promise<OutboxDispatchOutcome>(resolve => { release = resolve })
    const first = new Outbox(firstStore).dispatch(runId, () => held)
    for (let i = 0; i < 200 && (await secondStore.getOutboxOps(runId))[0]!.status !== 'dispatched'; i++) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    await new Outbox(secondStore).dispatch(runId, async () => ({ kind: 'unknown', detail: 'response lost', sent: true }), { force: true })

    release({ kind: 'confirmed', result: { status: 'answered' } })
    const reported = (await first)[0]!
    assert.deepEqual(reported, {
      opKey: `wd:${runId}:answer`, kind: 'answer', status: 'unknown', replayed: true,
      result: { outcome: 'unknown', detail: 'response lost', sent: true },
    }, 'the superseded attempt reports the op, not the settle it was shown')
    const op = (await secondStore.getOutboxOps(runId))[0]!
    assert.equal(op.status, 'unknown')
    assert.deepEqual(JSON.parse(op.result_json!), { outcome: 'unknown', detail: 'response lost', sent: true })
  } finally {
    await firstStore.close()
    await secondStore.close()
    await cleanup(dir, engine)
  }
})

test('a claim reports the state it replaced, as the store held it', async () => {
  const { engine, dir } = freshEngine()
  let store: SqliteRunStore | undefined
  try {
    const runId = await decide(engine)
    store = new SqliteRunStore(dir)
    const opKey = `wd:${runId}:answer`
    assert.deepEqual(await store.claimOutboxAttempt(runId, opKey, 'owner-a', 't1'), { status: 'pending', resultJson: null })
    // Held by owner-a: another owner is refused and learns nothing.
    assert.equal(await store.claimOutboxAttempt(runId, opKey, 'owner-b', 't2'), undefined)
    assert.equal(await store.claimOutboxAttempt(runId, 'missing-op', 'owner-b', 't2'), undefined)
    const resultJson = JSON.stringify({ outcome: 'unknown', detail: 'response lost', sent: true })
    // Only the owner of the live claim resolves it.
    assert.equal(await store.resolveOutboxOp(runId, opKey, 'unknown', resultJson, 't2a', 'owner-b'), false)
    assert.equal(await store.resolveOutboxOp(runId, opKey, 'unknown', resultJson, 't2b', 'owner-a'), true)
    assert.deepEqual(await store.claimOutboxAttempt(runId, opKey, 'owner-b', 't3'), { status: 'unknown', resultJson })
  } finally {
    await store?.close()
    await cleanup(dir, engine)
  }
})

test('a stale snapshot cannot make a retry look like a first attempt', async () => {
  // A second instance lists a run's ops and its pass is delayed. In that
  // time the first instance sends the answer and loses the response. The
  // second instance's claim then succeeds — the row is unknown with no
  // owner — and what it must be told is what the store held at the claim,
  // not what that instance listed before.
  const { engine, dir } = freshEngine()
  const first = new SqliteRunStore(dir)
  const second = new SqliteRunStore(dir)
  try {
    const runId = await decide(engine)
    const listed = await second.getOutboxOps(runId)
    assert.equal(listed[0]!.status, 'pending', 'as the second instance listed it')

    await new Outbox(first).dispatch(runId, async () => ({ kind: 'unknown', detail: 'response lost', sent: true }))
    assert.equal((await second.getOutboxOps(runId))[0]!.status, 'unknown')

    const stillHoldingTheOldList = Object.create(second) as SqliteRunStore
    stillHoldingTheOldList.getOutboxOps = async () => listed
    const seen: boolean[] = []
    await new Outbox(stillHoldingTheOldList).dispatch(runId, async op => {
      seen.push(op.retried)
      return { kind: 'unknown', detail: 'response lost again', sent: true }
    })
    assert.deepEqual(seen, [true], 'the claim said the op was unknown, so this is a retry')
  } finally {
    await first.close()
    await second.close()
    await cleanup(dir, engine)
  }
})

test('whether an earlier attempt may have left is read from its outcome', () => {
  assert.equal(mayHaveLeftWire({ status: 'pending', resultJson: null }), false)
  // Claimed and never resolved: abandoned in flight, nothing is known.
  assert.equal(mayHaveLeftWire({ status: 'dispatched', resultJson: null }), true)
  assert.equal(mayHaveLeftWire({ status: 'unknown', resultJson: '{"outcome":"unknown","detail":"handshake rejected","sent":false}' }), false)
  assert.equal(mayHaveLeftWire({ status: 'unknown', resultJson: '{"outcome":"unknown","detail":"response lost","sent":true}' }), true)
  // An outcome that does not say, or cannot be read, counts as sent: the
  // doubt falls on never calling a retry a first attempt.
  assert.equal(mayHaveLeftWire({ status: 'unknown', resultJson: '{"outcome":"unknown","detail":"no response before disconnect"}' }), true)
  assert.equal(mayHaveLeftWire({ status: 'unknown', resultJson: null }), true)
  assert.equal(mayHaveLeftWire({ status: 'unknown', resultJson: 'not json' }), true)
})

test('same-key retry returns the original result when the receiver confirms', async () => {
  const { engine, dir } = freshEngine()
  try {
    const runId = await decide(engine)
    const original = { state: 'answered', settled: 'approve', revision: 7 }
    // First attempt: the receiver acted, but the response was lost.
    let call = 0
    const flaky: OutboxDispatcher = async () => {
      call += 1
      return call === 1 ? { kind: 'unknown', detail: 'response lost' } : { kind: 'confirmed', result: original }
    }
    await engine.dispatchBridgeOps(runId, flaky)
    assert.equal(ops(dir)[0]!.status, 'unknown')

    // Retry with a working transport: the receiver's idempotency replays
    // the ORIGINAL result under the same key.
    const retry = await engine.dispatchBridgeOps(runId, flaky)
    assert.equal(retry.outcomes?.[0]?.status, 'confirmed')
    const op = ops(dir)[0]!
    assert.equal(op.status, 'confirmed')
    assert.deepEqual(JSON.parse(op.result_json!).result, original, 'the ORIGINAL result is what lands, not a fresh one')
    assert.equal(call, 2)
  } finally {
    await cleanup(dir, engine)
  }
})

test('terminal ops are never re-dispatched; their persisted results are echoed', async () => {
  const { engine, dir } = freshEngine()
  try {
    const runId = await decide(engine)
    const rcv = receiver()
    await engine.dispatchBridgeOps(runId, rcv.dispatch)
    assert.equal(rcv.calls.length, 1)

    const again = await engine.dispatchBridgeOps(runId, rcv.dispatch)
    assert.equal(again.outcomes?.[0]?.status, 'confirmed')
    assert.equal(again.outcomes?.[0]?.replayed, true)
    assert.equal(rcv.calls.length, 1, 'a confirmed op never touches the wire again')
    assert.equal(ops(dir)[0]!.status, 'confirmed')
  } finally {
    await cleanup(dir, engine)
  }
})

test('a typed receiver refusal resolves failed with the typed error retained', async () => {
  const { engine, dir } = freshEngine()
  try {
    const runId = await decide(engine)
    const refusing: OutboxDispatcher = async () => ({ kind: 'failed', error: 'stale-revision (current 8)' })
    const result = await engine.dispatchBridgeOps(runId, refusing)
    assert.equal(result.outcomes?.[0]?.status, 'failed')
    const op = ops(dir)[0]!
    assert.equal(op.status, 'failed')
    assert.deepEqual(JSON.parse(op.result_json!), { outcome: 'failed', error: 'stale-revision (current 8)' })
    // Failed is terminal too.
    const rcv = receiver()
    const echo = await engine.dispatchBridgeOps(runId, rcv.dispatch)
    assert.equal(echo.outcomes?.[0]?.status, 'failed')
    assert.equal(rcv.calls.length, 0)
  } finally {
    await cleanup(dir, engine)
  }
})

test('a wired bridge dispatcher runs inline at decision time', async () => {
  const rcv = receiver()
  const { engine, dir } = freshEngine(rcv.dispatch)
  try {
    const runId = await decide(engine)
    assert.equal(rcv.calls.length, 1, 'the decision path dispatched inline')
    assert.equal(ops(dir)[0]!.status, 'confirmed')
    assert.equal((await engine.getState()).outbox[0]?.status, 'confirmed')
    assert.equal(rcv.calls[0]!.opKey, `wd:${runId}:answer`)
  } finally {
    await cleanup(dir, engine)
  }
})

test('a retrying decision never double-enqueues: the deterministic op key collapses it', async () => {
  const { engine, dir } = freshEngine()
  try {
    await decide(engine)
    // Crash window: phase write lost — the run looks decision_required again.
    const db = new Database(path.join(dir, 'state.db'))
    db.prepare("UPDATE runs SET state = 'decision_required'").run()
    db.close()
    const repair = await engine.submitDecision('approve', 'counters and digest verified', 'key-1', CHANNEL)
    assert.equal(repair.ok, true)
    assert.equal(ops(dir).length, 1, 'the repair reuses the persisted op — one row, same key, same payload')
  } finally {
    await cleanup(dir, engine)
  }
})

test('dispatchBridgeOps refuses non-bridge and missing runs typed', async () => {
  const { engine, dir } = freshEngine()
  try {
    const rcv = receiver()
    const none = await engine.dispatchBridgeOps('run-does-not-exist', rcv.dispatch)
    assert.equal(none.ok, false)
    assert.equal(none.error, 'RUN_CHANGED')

    await engine.startRun()
    const native = await engine.dispatchBridgeOps((await engine.getState()).runId, rcv.dispatch)
    assert.equal(native.ok, false)
    assert.equal(native.error, 'NOT_A_BRIDGE_RUN')
  } finally {
    await cleanup(dir, engine)
  }
})

test('/api/replay stays a refusal probe: it never dispatches outbox ops', async () => {
  const { engine, dir } = freshEngine()
  try {
    const runId = await decide(engine)
    const rcv = receiver()
    // The probe on a bridge run: no consumption receipt exists to attack,
    // and crucially it never touches the outbox.
    await assert.rejects(engine.attemptDuplicateReplay(), /NOT_RESUMED_YET/)
    assert.equal(rcv.calls.length, 0)
    assert.equal(ops(dir)[0]!.status, 'pending', 'the op is untouched by the probe')
    // And the replay route file is byte-identical to dev (untouched slice).
    const { execFileSync } = await import('node:child_process')
    const diff = execFileSync('git', ['diff', '--name-only', 'dev...HEAD', '--', 'app/api/replay/route.ts'], { cwd: process.cwd() }).toString()
    assert.equal(diff.trim(), '', 'app/api/replay/route.ts is not modified by this slice')
  } finally {
    await cleanup(dir, engine)
  }
})

test('a live dispatch is not mistaken for a crashed attempt: overlapping passes share one wire attempt', async () => {
  let release!: () => void
  const held = new Promise<void>(resolve => (release = resolve))
  let transports = 0
  const { engine, dir } = freshEngine()
  try {
    const runId = await decide(engine)
    const first = engine.dispatchBridgeOps(runId, async () => {
      transports += 1
      await held
      return { kind: 'confirmed', result: { state: 'answered' } }
    })
    const second = engine.dispatchBridgeOps(runId, async () => {
      transports += 1
      await held
      return { kind: 'confirmed', result: { state: 'answered' } }
    })
    release()
    const [a, b] = await Promise.all([first, second])
    assert.equal(transports, 1, 'exactly one wire attempt serves both passes')
    assert.ok(a.ok && b.ok)
    assert.equal(a.outcomes?.[0]?.status, 'confirmed')
    assert.equal(b.outcomes?.[0]?.status, 'confirmed')
    assert.deepEqual(b.outcomes?.[0]?.result, a.outcomes?.[0]?.result, 'both passes report the same attempt outcome')
    const rows = ops(dir)
    assert.equal(rows.filter(r => r.status === 'confirmed').length, 1)
  } finally {
    await cleanup(dir, engine)
  }
})

test('reset refuses to archive unresolved bridge operations, and proceeds once they resolve', async () => {
  const { engine, dir } = freshEngine()
  try {
    const runId = await decide(engine)
    // A pending op (no dispatcher wired, nothing dispatched yet).
    await assert.rejects(() => engine.reset(), /BRIDGE_OPS_UNRESOLVED/,
      'ordinary reset refuses while an outbound obligation is unresolved')
    // The recoverable disposition: dispatch to confirmation, then reset.
    const dispatched = await engine.dispatchBridgeOps(runId, async () => ({
      kind: 'confirmed' as const,
      result: { state: 'answered' },
    }))
    assert.ok(dispatched.ok)
    await engine.reset()
    const after = ops(dir).filter(r => r.status === 'pending' || r.status === 'dispatched' || r.status === 'unknown')
    assert.equal(after.length, 0, 'nothing unresolved remains archived-out-of-reach')
  } finally {
    await cleanup(dir, engine)
  }
})

test('the wire-attempt claim is durable: two engines over one store admit one attempt', async () => {
  let release!: () => void
  const held = new Promise<void>(resolve => (release = resolve))
  let transports = 0
  const { engine: first, dir } = freshEngine()
  // A SECOND engine over the same database — sol's reproduction shape.
  const second = new ConsoleEngine('default', {})
  try {
    const runId = await decide(first)
    const a = first.dispatchBridgeOps(runId, async () => {
      transports += 1
      await held
      return { kind: 'confirmed', result: { state: 'answered' } }
    })
    const b = second.dispatchBridgeOps(runId, async () => {
      transports += 1
      await held
      return { kind: 'confirmed', result: { state: 'answered' } }
    })
    release()
    const [fromFirst, fromSecond] = await Promise.all([a, b])
    assert.equal(transports, 1, 'exactly one wire attempt across engines')
    assert.ok(fromFirst.ok && fromSecond.ok)
    assert.equal(fromFirst.outcomes?.[0]?.status, 'confirmed')
    assert.equal(fromSecond.outcomes?.[0]?.status, 'in_progress',
      'the second engine respects the first engine’s live claim')
    const rows = ops(dir)
    assert.equal(rows.filter(r => r.status === 'confirmed').length, 1)
    assert.equal(rows[0]!.claim_owner, null, 'resolution releases the claim')
  } finally {
    await cleanup(dir, first)
    await second.close()
  }
})

test('an abandoned claim refuses ordinary dispatch and yields to the explicit force recovery', async () => {
  const { engine, dir } = freshEngine()
  try {
    const runId = await decide(engine)
    // Simulate a crashed attempt: a foreign owner holds the claim.
    const db = new Database(path.join(dir, 'state.db'))
    db.prepare("UPDATE outbox_ops SET status = 'dispatched', claim_owner = 'dead-instance', claimed_at = ? WHERE run_id = ?").run(new Date().toISOString(), runId)
    db.close()

    const refused = await engine.dispatchBridgeOps(runId, async () => ({ kind: 'confirmed' as const, result: {} }))
    assert.ok(refused.ok)
    assert.equal(refused.outcomes?.[0]?.status, 'in_progress', 'a held claim is not guessed about')

    let payload: unknown = null
    const recovered = await engine.dispatchBridgeOps(runId, async op => {
      payload = op.payload
      return { kind: 'confirmed' as const, result: { state: 'answered' } }
    }, { force: true })
    assert.ok(recovered.ok)
    assert.equal(recovered.outcomes?.[0]?.status, 'confirmed', 'force takes the abandoned claim')
    const persisted = JSON.parse(ops(dir).find(r => r.op_key.endsWith('answer'))!.payload_json)
    assert.deepEqual(payload, persisted, 'recovery re-sends the EXACT persisted payload')
    assert.equal(ops(dir).find(r => r.op_key.endsWith('answer'))!.claim_owner, null)
  } finally {
    await cleanup(dir, engine)
  }
})

test('reset and a committing decision never both win: the guard rides the archive transaction', async () => {
  const { engine, dir } = freshEngine()
  try {
    const intake = await engine.startBridgeRun(envelope(), PRINCIPAL)
    if (!intake.ok) throw new Error('intake failed')
    const decision = engine.submitDecision('approve', 'counters and digest verified', 'race-key', CHANNEL)
    const reset = engine.reset()
    const [, resetResult] = await Promise.all([decision, reset.then(() => 'ok', (err: Error) => err.message)])
    const unresolved = ops(dir).filter(r => r.status === 'pending' || r.status === 'dispatched' || r.status === 'unknown')
    if (resetResult === 'ok') {
      // The archive won the race: the decision must NOT have recorded an
      // obligation behind it.
      assert.equal(unresolved.length, 0, 'an archived run never leaves a reachable unresolved op')
    } else {
      // The decision won the race: reset must have refused it.
      assert.match(resetResult, /BRIDGE_OPS_UNRESOLVED/)
    }
  } finally {
    await cleanup(dir, engine)
  }
})
