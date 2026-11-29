/* Chopin transport tests: exact-payload forwarding, the CONFIRMATION
 * CONTRACT (a settle is verified, not taken on faith), the honest outcome
 * mapping (recoverable refusals stay unknown; failed reserves terminal
 * evidence), credential hygiene (a malformed token can neither construct
 * the dispatcher nor leak through a diagnostic), and the env wiring's
 * unset-vs-broken distinction. The receiver is upstream's `answer_decision`;
 * every probe from the review rounds is kept, restated against its result.
 * Run: npm run test:chopin-transport */
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  createChopinOutboxDispatcher, mapChopinOutcome, chopinTransportFromEnv,
  isValidBearerToken, BridgeTransportConfigError,
} from './chopin-transport'
import type { ChopinTransportConfig } from './chopin-transport'
import type { OutboxDispatcher } from './outbox'

const OPTION = 'opt-markdown'
/** 2026-11-11T00:00:00Z — chopin states times in epoch seconds. */
const AT = 1_794_355_200

function config(overrides: Partial<ChopinTransportConfig> = {}): ChopinTransportConfig {
  return { baseUrl: 'http://localhost:8788', token: 'pat-test', ...overrides }
}

type Capture = { url: string, init: RequestInit }
/** A fake chopin: captures every request, replays a scripted response list. */
function fakeChopin(responses: Array<() => Response>): { fetchImpl: typeof fetch, calls: Capture[] } {
  const calls: Capture[] = []
  const fetchImpl = (async (url: unknown, init?: RequestInit) => {
    const step = calls.length
    const respond = responses[Math.min(step, responses.length - 1)]
    calls.push({ url: String(url), init: init ?? {} })
    return respond()
  }) as unknown as typeof fetch
  return { fetchImpl, calls }
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers })

/** The `settled` block of a decision chopin has answered. */
const settled = { by: 'joefeser', at: AT, answers: { 'q-format': 'Markdown' }, optionIds: [OPTION] }

/** A decision as chopin snapshots it once answered. */
function decision(over: Record<string, unknown> = {}) {
  return {
    id: 'card-1', status: 'answered', origin: 'conversation', revision: 2, paused: false, draftInProgress: false,
    questions: [], historyCount: 1, settled, ...over,
  }
}

/** chopin's answered result — the same value goes into structuredContent and the text block. */
function answered(over: Record<string, unknown> = {}) {
  return {
    status: 'answered', replayed: false, decisionId: 'card-1', committedAt: AT, resolver: 'joefeser',
    answers: { 'q-format': 'Markdown' }, decision: decision(), ...over,
  }
}

/** The same settle with fields of its `settled` block replaced. */
function withSettled(patch: Record<string, unknown>, over: Record<string, unknown> = {}) {
  return answered({ decision: decision({ settled: { ...settled, ...patch } }), ...over })
}

/** The settle with a second actor: the resolver is stated twice, so both move together. */
function settledByJoe(patch: Record<string, unknown> = {}) {
  return answered({
    resolver: 'joe',
    decision: decision({ settled: { optionIds: [OPTION], by: 'joe', at: AT, ...patch } }),
  })
}

/** A refusal as chopin sends one: the same value under isError, in both witnesses. */
function refusal(refusal: Record<string, unknown>, isError = true) {
  return { isError, structuredContent: refusal, content: [{ type: 'text', text: JSON.stringify(refusal) }] }
}

/** The persisted answer op. `retried` is what the outbox says about it:
 * false for an op never sent, true once an earlier attempt left. */
function answerOp(retried = false) {
  return {
    opKey: 'wd:run-1:answer',
    kind: 'answer' as const,
    targetSystem: 'chopin',
    retried,
    payload: { tool: 'answer_decision', arguments: { id: 'doc-1', decisionId: 'card-1', revision: 2, optionIds: [OPTION], idempotencyKey: 'wd:run-1:answer' } },
  }
}

function handshaken(...responses: Array<() => Response>) {
  return fakeChopin([
    json({ jsonrpc: '2.0', id: 1, result: {} }, 200, { 'mcp-session-id': 'sess-1' }),
    ...responses,
  ])
}

/** The outcome of sending the answer op to one scripted tool-call result. */
async function outcomeOf(result: unknown, status = 200, op: Parameters<OutboxDispatcher>[0] = answerOp()) {
  const fake = handshaken(json({ jsonrpc: '2.0', id: 2, result }, status))
  return createChopinOutboxDispatcher(config({ fetchImpl: fake.fetchImpl }))(op)
}

/** The outcome of sending the answer op to one scripted raw response —
 * for bodies that are not plain JSON, such as an SSE stream. */
async function rawOutcome(response: () => Response, op: Parameters<OutboxDispatcher>[0] = answerOp()) {
  const fake = handshaken(response)
  return createChopinOutboxDispatcher(config({ fetchImpl: fake.fetchImpl }))(op)
}

/** The outcome of one scripted JSON-RPC envelope, written exactly as sent. */
async function envelopeOutcome(envelope: Record<string, unknown>) {
  const fake = handshaken(json(envelope))
  return createChopinOutboxDispatcher(config({ fetchImpl: fake.fetchImpl }))(answerOp())
}

test('forwards the persisted payload verbatim and confirms a genuine settle', async () => {
  let callBody: unknown
  const { fetchImpl, calls } = handshaken(json({ jsonrpc: '2.0', id: 2, result: { structuredContent: answered() } }))
  const transport = createChopinOutboxDispatcher(config({
    fetchImpl: (url, init) => {
      if ((init?.body as string)?.includes('tools/call')) callBody = init?.body
      return fetchImpl(url, init)
    },
  }))
  const outcome = await transport(answerOp())
  assert.deepEqual(outcome, { kind: 'confirmed', result: answered() })
  assert.equal(calls.length, 3)
  assert.equal(new Headers(calls[1]!.init.headers as HeadersInit).get('mcp-session-id'), 'sess-1')
  const parsed = JSON.parse(callBody as string) as { params: { name: string, arguments: Record<string, unknown> } }
  assert.equal(parsed.params.name, 'answer_decision')
  assert.deepEqual(parsed.params.arguments, answerOp().payload.arguments)
})

test('the contract in force is upstream\'s: its result confirms, the fork\'s earlier shape no longer does', async () => {
  // What this fork's own answer_decision returned before the upstream merge.
  const earlier = await outcomeOf({ structuredContent: { state: 'answered', settled: { choices: [OPTION], by: 'joefeser', at: '2026-11-11T00:00:00.000Z' } } })
  assert.equal(earlier.kind, 'unknown')
  if (earlier.kind === 'unknown') assert.match(earlier.detail ?? '', /neither a settle nor a typed refusal/)

  // A settle with no replay flag is not confirmable either.
  const noFlag = await outcomeOf({ structuredContent: { status: 'answered', decisionId: 'card-1', committedAt: AT, resolver: 'joefeser', decision: decision() } })
  assert.equal(noFlag.kind, 'unknown')
  if (noFlag.kind === 'unknown') assert.match(noFlag.detail ?? '', /no replay flag/)

  // A settle with no chosen options is not confirmable.
  const noOptions = await outcomeOf({ structuredContent: withSettled({ optionIds: undefined }) })
  assert.equal(noOptions.kind, 'unknown')
  if (noOptions.kind === 'unknown') assert.match(noOptions.detail ?? '', /lacks the chosen options/)
})

test('a replay with a full settle confirms; the status string alone never does', async () => {
  const replay = await outcomeOf({ structuredContent: answered({ replayed: true }) })
  assert.equal(replay.kind, 'confirmed')
  if (replay.kind === 'confirmed') assert.equal((replay.result as { replayed: boolean }).replayed, true)

  // sol round-1 probe (a): replayed with NO decision — not confirmable.
  const bare = await outcomeOf({ structuredContent: { status: 'answered', replayed: true } })
  assert.equal(bare.kind, 'unknown')

  // sol round-1 probe (b): an error indication carrying a settle.
  const lying = await outcomeOf({ isError: true, structuredContent: answered() })
  assert.equal(lying.kind, 'unknown')

  // A settle whose option ids do not match the persisted answer is not ours.
  const foreign = await outcomeOf({ structuredContent: withSettled({ optionIds: ['opt-json'] }) })
  assert.equal(foreign.kind, 'unknown')
  if (foreign.kind === 'unknown') assert.match(foreign.detail ?? '', /option ids differ/)

  // sol round-2 probes: settle-shaped bodies that fail envelope verification.
  const on300 = await outcomeOf({ structuredContent: answered() }, 300)
  assert.equal(on300.kind, 'unknown')
  if (on300.kind === 'unknown') assert.match(on300.detail ?? '', /non-2xx/)

  const noEnvelope = fakeChopin([json({ id: 2, result: { structuredContent: answered() } })])
  const noEnvelopeOutcome = await createChopinOutboxDispatcher(config({ fetchImpl: noEnvelope.fetchImpl }))(answerOp())
  assert.equal(noEnvelopeOutcome.kind, 'unknown')
  if (noEnvelopeOutcome.kind === 'unknown') assert.match(noEnvelopeOutcome.detail ?? '', /not correlated/)
})

test('a settle\'s second copies must agree with its settle', async () => {
  // Chopin states the resolver and the commit time twice and names the
  // decision twice. Copies that disagree are malformed evidence.
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [answered({ resolver: 'someone-else' }), /two different resolvers/],
    [answered({ committedAt: AT + 1 }), /two different commit times/],
    [answered({ decisionId: 'card-2' }), /two different decisions/],
  ]
  for (const [structured, expected] of cases) {
    const outcome = await outcomeOf({ structuredContent: structured })
    assert.equal(outcome.kind, 'unknown')
    if (outcome.kind === 'unknown') assert.match(outcome.detail ?? '', expected)
  }

  // sol round-5 probe (P2), restated: its calendar-impossible timestamp
  // (Feb 31) cannot exist as a count of seconds, so the hazards are a
  // fraction, a negative, and a count stated as text.
  for (const at of [AT + 0.5, -1, String(AT), null]) {
    const outcome = await outcomeOf({ structuredContent: withSettled({ at }) })
    assert.equal(outcome.kind, 'unknown', `at ${String(at)} must not confirm`)
    if (outcome.kind === 'unknown') assert.match(outcome.detail ?? '', /actor or timestamp/)
  }
})

test('only the tool call response is interpreted — initialize replies never refuse an op', async () => {
  // sol round-2 probe: a body correlated to the WRONG rpc (id 1, the
  // initialize response) carrying a terminal refusal must stay unknown.
  const already = { code: 'already-settled', status: 'answered', resolver: 'joefeser' }
  const wrongId = fakeChopin([
    json({ jsonrpc: '2.0', id: 1, result: {} }, 200, { 'mcp-session-id': 'sess-1' }),
    json({ jsonrpc: '2.0', id: 1, result: { isError: true, content: [{ type: 'text', text: JSON.stringify(already) }] } }),
  ])
  const outcome = await createChopinOutboxDispatcher(config({ fetchImpl: wrongId.fetchImpl }))(answerOp())
  assert.equal(outcome.kind, 'unknown')
  if (outcome.kind === 'unknown') assert.match(outcome.detail ?? '', /not correlated/)

  // A correctly correlated error response still reaches the refusal switch.
  const correlated = await outcomeOf({ isError: true, content: [{ type: 'text', text: JSON.stringify(already) }] })
  assert.equal(correlated.kind, 'failed')
  if (correlated.kind === 'failed') assert.match(correlated.error, /settled by joefeser/)
})

test('round-3 probes: error envelopes, settlement+refusal claims, marker-less codes, bare statuses', async () => {
  // sol round-3 probe (a): error member present (even null) beside a result.
  const errorNullOutcome = await envelopeOutcome({ jsonrpc: '2.0', id: 2, error: null, result: { structuredContent: answered() } })
  assert.equal(errorNullOutcome.kind, 'unknown')
  if (errorNullOutcome.kind === 'unknown') assert.match(errorNullOutcome.detail ?? '', /error envelope/)

  // sol round-3 probe (b): a result claiming settlement AND refusal.
  const both = await outcomeOf({ structuredContent: answered({ code: 'already-settled' }) })
  assert.equal(both.kind, 'unknown')
  if (both.kind === 'unknown') assert.match(both.detail ?? '', /settlement and refusal/)

  // sol round-3 probe (c): a bare structuredContent code WITHOUT isError is
  // unattributed evidence — unknown, never failed.
  const markerless = await outcomeOf(refusal({ code: 'already-settled' }, false))
  assert.equal(markerless.kind, 'unknown')

  // sol round-3 probe (d): bare status without a settle is classified
  // unverifiable, not the generic fallthrough.
  const bare = await outcomeOf({ structuredContent: { status: 'answered' } })
  assert.equal(bare.kind, 'unknown')
  if (bare.kind === 'unknown') assert.match(bare.detail ?? '', /unverifiable answered/)

  // sol round-3 probe (e): isError with non-array content must not crash
  // into "chopin unreachable" — the response arrived; say so.
  const emptyContent = await outcomeOf({ isError: true, content: {} })
  assert.equal(emptyContent.kind, 'unknown')
  if (emptyContent.kind === 'unknown') assert.match(emptyContent.detail ?? '', /no interpretable refusal/)
  assert.notEqual(emptyContent.detail, 'chopin unreachable')

  // Recoverable refusals via structuredContent.code under isError still map.
  const structuredRefusal = await outcomeOf({ isError: true, structuredContent: { code: 'paused' } })
  assert.equal(structuredRefusal.kind, 'unknown')

  // Terminal refusal messages are bounded in persisted diagnostics.
  const bounded = await outcomeOf(refusal({ code: 'invalid-answer', message: 'x'.repeat(500) }))
  assert.equal(bounded.kind, 'failed')
  if (bounded.kind === 'failed') assert.ok(bounded.error.length < 300)
})

test('an arrived-but-unparseable response is unreadable, not unreachable', async () => {
  const garbage = fakeChopin([json('this is not json at all')])
  const outcome = await createChopinOutboxDispatcher(config({ fetchImpl: garbage.fetchImpl }))(answerOp())
  assert.deepEqual(outcome, { kind: 'unknown', detail: 'chopin returned an unreadable response (HTTP 200)', sent: true })
})

test('recoverable refusals stay unknown — a committed answer behind them resumes', async () => {
  for (const code of ['paused', 'implementation-active', 'draft-in-progress', 'state-diverged', 'stale', 'document-unavailable']) {
    const outcome = await outcomeOf(refusal({ code }))
    assert.equal(outcome.kind, 'unknown', `code ${code} must stay resumable`)
  }
})

test('terminal refusals resolve failed; ambiguous ones never do', async () => {
  const refused = (refusal: Record<string, unknown>) => outcomeOf({ isError: true, content: [{ type: 'text', text: JSON.stringify(refusal) }] })
  const conflict = await refused({ code: 'idempotency-conflict' })
  assert.equal(conflict.kind, 'failed')
  const settledAlready = await refused({ code: 'already-settled', status: 'answered', resolver: 'joefeser' })
  assert.equal(settledAlready.kind, 'failed')
  if (settledAlready.kind === 'failed') assert.match(settledAlready.error, /settled by joefeser/)
  // Chopin splits its refusals by cause, so an answer it names invalid is
  // terminal — unlike the fork's earlier `invalid`, which also covered
  // commit failures.
  const invalid = await refused({ code: 'invalid-answer', message: 'unknown option id: opt-nope' })
  assert.equal(invalid.kind, 'failed')
  if (invalid.kind === 'failed') assert.match(invalid.error, /unknown option id: opt-nope/)
  for (const code of ['unknown-decision', 'document-archived']) {
    assert.equal((await refused({ code })).kind, 'failed', `code ${code} is terminal`)
  }
  // Unrecognized codes and unparseable text are evidence we cannot interpret.
  assert.equal((await refused({ code: 'some-future-code' })).kind, 'unknown')
  const unparseable = await outcomeOf({ isError: true, content: [{ type: 'text', text: 'the plan moved underneath us' }] })
  assert.equal(unparseable.kind, 'unknown')
  // RPC-level errors are unknown, never failed.
  const rpcOutcome = await envelopeOutcome({ jsonrpc: '2.0', id: 2, error: { code: -32602, message: 'bad params' } })
  assert.equal(rpcOutcome.kind, 'unknown')
  // Receiver-supplied diagnostics stay bounded — even the unknown-code echo.
  const longCode = await refused({ code: 'x'.repeat(500) })
  assert.equal(longCode.kind, 'unknown')
  if (longCode.kind === 'unknown') assert.ok((longCode.detail ?? '').length < 200, 'unknown-code echo must be bounded')
})

test('a refusal may describe the decision as answered without becoming a settle claim', async () => {
  // Chopin's already-settled refusal carries the decision's status — which
  // is "answered" exactly when someone answered it. It is still a refusal:
  // reading the status as a settle would park it unknown forever.
  const already = { code: 'already-settled', status: 'answered', resolver: 'joefeser' }
  const bothWitnesses = await outcomeOf(refusal(already))
  assert.equal(bothWitnesses.kind, 'failed')
  if (bothWitnesses.kind === 'failed') assert.equal(bothWitnesses.error, 'chopin refused: already-settled — the decision is answered, settled by joefeser')

  // Without the error marker the same object is unattributed evidence.
  assert.equal((await outcomeOf(refusal(already, false))).kind, 'unknown')

  // Witnesses need not both carry the description; their codes must agree.
  const describedOnce = await outcomeOf({ isError: true, structuredContent: already, content: [{ type: 'text', text: JSON.stringify({ code: 'already-settled' }) }] })
  assert.equal(describedOnce.kind, 'failed')
  const disagreeing = await outcomeOf({ isError: true, structuredContent: { code: 'already-settled', status: 'answered' }, content: [{ type: 'text', text: JSON.stringify({ code: 'stale', currentRevision: 3 }) }] })
  assert.equal(disagreeing.kind, 'unknown')
  if (disagreeing.kind === 'unknown') assert.match(disagreeing.detail ?? '', /contradictory refusal/)

  // With no description at all the refusal still names what it knows.
  const undescribed = await outcomeOf(refusal({ code: 'already-settled' }))
  if (undescribed.kind !== 'failed') assert.fail('undescribed already-settled must resolve failed')
  assert.equal(undescribed.error, 'chopin refused: already-settled — the decision is no longer open')

  // Chopin's text is bounded on the way into a persisted diagnostic.
  const inflated = await outcomeOf(refusal({ code: 'already-settled', status: 'y'.repeat(400), resolver: 'z'.repeat(400) }))
  if (inflated.kind !== 'failed') assert.fail('inflated already-settled must resolve failed')
  assert.ok(inflated.error.length < 300, 'receiver text must be bounded')
})

test('a stale refusal says whether the revision moved or another submit holds the decision', async () => {
  // Chopin returns `stale` for two conditions it does not separate. This
  // op's answer was made against revision 2.
  const moved = await outcomeOf(refusal({ code: 'stale', currentRevision: 5 }))
  if (moved.kind !== 'unknown') assert.fail('stale stays resumable')
  assert.equal(moved.detail, 'chopin cannot act now: stale (the decision is at revision 5; this answer was made against 2)')

  // The revision it names is the one the answer was made against: nothing
  // moved, something else is mid-submit.
  const held = await outcomeOf(refusal({ code: 'stale', currentRevision: 2 }))
  if (held.kind !== 'unknown') assert.fail('stale stays resumable')
  assert.equal(held.detail, 'chopin cannot act now: stale (another submit holds the decision)')

  const unnamed = await outcomeOf(refusal({ code: 'stale' }))
  if (unnamed.kind !== 'unknown') assert.fail('stale stays resumable')
  assert.equal(unnamed.detail, 'chopin cannot act now: stale')

  const malformed = await outcomeOf(refusal({ code: 'stale', currentRevision: 'five' }))
  if (malformed.kind !== 'unknown') assert.fail('stale stays resumable')
  assert.equal(malformed.detail, 'chopin cannot act now: stale')
})

test('replay flags are compared like settle attribution', async () => {
  // A structured replay beside a text first-time settle: the witnesses
  // disagree about what happened, whatever else they agree on.
  const disagreeing = await outcomeOf({ structuredContent: answered({ replayed: true }), content: [{ type: 'text', text: JSON.stringify(answered()) }] })
  assert.equal(disagreeing.kind, 'unknown')
  if (disagreeing.kind === 'unknown') assert.match(disagreeing.detail ?? '', /contradictory settlement state/)

  // A replay flag that is present but not a flag is malformed evidence.
  const malformed = await outcomeOf({ structuredContent: answered(), content: [{ type: 'text', text: JSON.stringify({ ...answered(), replayed: 'yes' }) }] })
  assert.equal(malformed.kind, 'unknown')
  if (malformed.kind === 'unknown') assert.match(malformed.detail ?? '', /malformed/)

  // A witness that simply does not mention the flag adds no competing claim.
  const unmentioned = await outcomeOf({ structuredContent: answered({ replayed: true }), content: [{ type: 'text', text: JSON.stringify({ status: 'answered' }) }] })
  assert.equal(unmentioned.kind, 'confirmed')
})

test('a retry cannot read its own committed answer as a stranger\'s settle', async () => {
  // Chopin commits an answer and then completes its ledger row. If it dies
  // between the two, the retry is refused exactly as a stranger's settle
  // would be — naming the same login, because the bridge speaks as the
  // operator. On a first attempt the same refusal is certainly someone
  // else's answer.
  const already = { code: 'already-settled', status: 'answered', resolver: 'joefeser' }
  const retried = await outcomeOf(refusal(already), 200, answerOp(true))
  assert.equal(retried.kind, 'unknown')
  if (retried.kind === 'unknown') {
    assert.equal(
      retried.detail,
      'chopin reports the decision is answered, settled by joefeser — an earlier attempt of this answer may be the one that settled it; check the card in chopin before deciding again',
    )
  }
  assert.equal((await outcomeOf(refusal(already))).kind, 'failed')
  // A decision that ended some other way is not an answer of ours.
  assert.equal((await outcomeOf(refusal({ code: 'already-settled', status: 'discarded' }), 200, answerOp(true))).kind, 'failed')
})

test('on a retry an idempotency conflict may be another attempt still executing', async () => {
  const retried = await outcomeOf(refusal({ code: 'idempotency-conflict' }), 200, answerOp(true))
  assert.equal(retried.kind, 'unknown')
  if (retried.kind === 'unknown') assert.match(retried.detail ?? '', /another attempt of this answer may still be executing/)
  // On a first attempt nothing of ours holds this op's key.
  assert.equal((await outcomeOf(refusal({ code: 'idempotency-conflict' }))).kind, 'failed')
})

test('the attribution beside a settle is compared between witnesses like the settle itself', async () => {
  // The reviewer's probe: a text witness naming another resolver,
  // decision, and commit time beside a valid structured settle.
  const probe = await outcomeOf({
    structuredContent: answered(),
    content: [{ type: 'text', text: JSON.stringify({ status: 'answered', replayed: false, decisionId: 'card-9', committedAt: AT + 1, resolver: 'eve', decision: { id: 'card-9' } }) }],
  })
  assert.equal(probe.kind, 'unknown')
  if (probe.kind === 'unknown') assert.match(probe.detail ?? '', /attribution/)

  for (const [patch, field] of [
    [{ resolver: 'eve' }, 'resolver'],
    [{ committedAt: AT + 1 }, 'commit time'],
    [{ decisionId: 'card-9' }, 'decision'],
    [{ decision: decision({ id: 'card-9' }) }, 'decision'],
  ] as Array<[Record<string, unknown>, string]>) {
    const outcome = await outcomeOf({ structuredContent: answered(), content: [{ type: 'text', text: JSON.stringify(answered(patch)) }] })
    assert.equal(outcome.kind, 'unknown', `a text witness naming another ${field} must not confirm`)
    if (outcome.kind === 'unknown') assert.match(outcome.detail ?? '', /attribution/)
  }

  // Agreeing copies confirm, and a witness supplying none of them still agrees.
  const agreeing = await outcomeOf({ structuredContent: answered(), content: [{ type: 'text', text: JSON.stringify(answered()) }] })
  assert.equal(agreeing.kind, 'confirmed')
  const partial = await outcomeOf({ structuredContent: answered(), content: [{ type: 'text', text: JSON.stringify({ status: 'answered', resolver: 'joefeser' }) }] })
  assert.equal(partial.kind, 'confirmed')

  // A copy that is present but not the type chopin emits is malformed evidence.
  for (const patch of [{ resolver: 7 }, { committedAt: 'yesterday' }, { decisionId: [] }, { replayed: false, decision: { id: 9 } }]) {
    const outcome = await outcomeOf({ structuredContent: answered(), content: [{ type: 'text', text: JSON.stringify({ status: 'answered', ...patch }) }] })
    assert.equal(outcome.kind, 'unknown', `${JSON.stringify(patch)} must not confirm`)
  }
})

test('a settle must be an answered snapshot and the one answered', async () => {
  // Chopin builds a settled block only for an answered record.
  const reopened = await outcomeOf({ structuredContent: answered({ decision: decision({ status: 'reopened' }) }) })
  assert.equal(reopened.kind, 'unknown')
  if (reopened.kind === 'unknown') assert.match(reopened.detail ?? '', /two different statuses/)

  // Option ids that match do not make it ours: the settle must name the
  // decision the op answered. This one is internally consistent, carries
  // questions of its own, and names another card.
  const other = await outcomeOf({ structuredContent: answered({ decisionId: 'card-9', decision: decision({ id: 'card-9', questions: [{ id: 'q-other' }] }) }) })
  assert.equal(other.kind, 'unknown')
  if (other.kind === 'unknown') assert.match(other.detail ?? '', /other than the one answered/)

  // Chopin returns the card id even when the caller named a question
  // inside it, so either names the decision.
  const args = answerOp().payload.arguments as Record<string, unknown>
  const byQuestion = {
    ...answerOp(),
    payload: { tool: 'answer_decision', arguments: { ...args, decisionId: 'q-format' } },
  }
  const namedByQuestion = await outcomeOf({
    structuredContent: answered({ decision: decision({ questions: [{ id: 'q-format' }] }) }),
  }, 200, byQuestion)
  assert.equal(namedByQuestion.kind, 'confirmed')
})

test('the tools/call response is read out of a stream even when a notification follows it', async () => {
  const sse = (events: string[]) => () => new Response(
    events.map(event => `event: message\ndata: ${event}\n\n`).join(''),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  )
  const settle = JSON.stringify({ jsonrpc: '2.0', id: 2, result: { structuredContent: answered() } })
  const note = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: 'answer recorded' } })
  assert.equal((await rawOutcome(sse([settle, note]))).kind, 'confirmed')
  assert.equal((await rawOutcome(sse([settle]))).kind, 'confirmed')
  // An event that is not JSON beside the response does not hide it.
  assert.equal((await rawOutcome(sse([settle, 'not json']))).kind, 'confirmed')
  // A stream with no response for this call is still reported uncorrelated.
  const stray = await rawOutcome(sse([note, JSON.stringify({ jsonrpc: '2.0', id: 7, result: { structuredContent: answered() } })]))
  assert.equal(stray.kind, 'unknown')
  if (stray.kind === 'unknown') assert.match(stray.detail ?? '', /not correlated/)

  // A server's own request, numbered in the server's id space, is not a
  // response even when its id is the call's — beside the response, and
  // alone: a stream that carries only that has no response to read, which
  // is what the outcome must say.
  const request = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'sampling/createMessage', params: {} })
  assert.equal((await rawOutcome(sse([request, settle]))).kind, 'confirmed')
  const requestOnly = await rawOutcome(sse([request]))
  assert.equal(requestOnly.kind, 'unknown')
  if (requestOnly.kind === 'unknown') assert.match(requestOnly.detail ?? '', /not correlated/)
  // A response to the call that carries no payload is correlated and
  // empty — not uncorrelated.
  const payloadless = await envelopeOutcome({ jsonrpc: '2.0', id: 2 })
  if (payloadless.kind !== 'unknown') assert.fail('a payload-less response never resolves')
  assert.equal(payloadless.detail, 'chopin response carried neither a settle nor a typed refusal')
  // Two different responses to one call are not a body anyone can choose
  // between; the same response twice is one response.
  const other = JSON.stringify({ jsonrpc: '2.0', id: 2, result: { isError: true, structuredContent: { code: 'paused' } } })
  const ambiguous = await rawOutcome(sse([settle, other]))
  assert.equal(ambiguous.kind, 'unknown')
  if (ambiguous.kind === 'unknown') assert.match(ambiguous.detail ?? '', /unreadable/)
  assert.equal((await rawOutcome(sse([settle, settle]))).kind, 'confirmed')
})

test('an attempt says whether the tools/call left', async () => {
  // The outbox keeps this with an unknown outcome and reads it back when a
  // later attempt asks whether the op ever left the wire.
  // Refused at the handshake itself: one request, and it was not the call.
  const refusedAtHandshake = fakeChopin([() => new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 })])
  const refused = await createChopinOutboxDispatcher(config({ fetchImpl: refusedAtHandshake.fetchImpl }))(answerOp())
  assert.equal(refused.kind, 'unknown')
  if (refused.kind === 'unknown') {
    assert.equal(refused.sent, false)
    assert.match(refused.detail ?? '', /HTTP 401/)
  }
  assert.equal(refusedAtHandshake.calls.length, 1)

  // Unreachable at the handshake: the call is never issued.
  const unreachableAtHandshake = fakeChopin([() => { throw new TypeError('Failed to parse header value') }])
  const unreachable = await createChopinOutboxDispatcher(config({ fetchImpl: unreachableAtHandshake.fetchImpl }))(answerOp())
  assert.deepEqual(unreachable, { kind: 'unknown', detail: 'chopin unreachable', sent: false })

  const afterTheCall = await outcomeOf(refusal({ code: 'paused' }), 503)
  assert.equal(afterTheCall.kind, 'unknown')
  if (afterTheCall.kind === 'unknown') assert.equal(afterTheCall.sent, true)

  const lostAfterSending = fakeChopin([
    json({ jsonrpc: '2.0', id: 1, result: {} }, 200, { 'mcp-session-id': 'sess-1' }),
    json({ jsonrpc: '2.0' }),
    () => { throw new TypeError('socket hang up') },
  ])
  const lost = await createChopinOutboxDispatcher(config({ fetchImpl: lostAfterSending.fetchImpl }))(answerOp())
  assert.deepEqual(lost, { kind: 'unknown', detail: 'chopin unreachable', sent: true })

  // An outcome that is not unknown carries no such flag.
  assert.deepEqual(await outcomeOf({ structuredContent: answered() }), { kind: 'confirmed', result: answered() })
})

test('a refusal that names a revision keeps it, whichever refusal it is', async () => {
  const draft = await outcomeOf(refusal({ code: 'draft-in-progress', currentRevision: 4 }))
  if (draft.kind !== 'unknown') assert.fail('draft-in-progress stays resumable')
  assert.equal(draft.detail, 'chopin cannot act now: draft-in-progress (the decision is at revision 4)')
  const bare = await outcomeOf(refusal({ code: 'draft-in-progress' }))
  if (bare.kind !== 'unknown') assert.fail('draft-in-progress stays resumable')
  assert.equal(bare.detail, 'chopin cannot act now: draft-in-progress')
})

test('a settle must name its decision, and must be matchable when the answer named a question', async () => {
  // Absent on both sides is not agreement: a settle that names no decision
  // at all is not ours, whatever its questions say.
  const probe = await outcomeOf({
    structuredContent: {
      status: 'answered', replayed: true, resolver: 'joefeser', committedAt: AT,
      decision: { status: 'answered', questions: [{ id: 'card-1' }], settled: { by: 'joefeser', at: AT, optionIds: [OPTION] } },
    },
  })
  assert.equal(probe.kind, 'unknown')
  if (probe.kind === 'unknown') assert.match(probe.detail ?? '', /two different decisions/)

  // A receiver that stopped echoing the card's questions would fail every
  // settle that named a question; the reason must say that, not that the
  // settle named another decision.
  const args = answerOp().payload.arguments as Record<string, unknown>
  const byQuestion = { ...answerOp(), payload: { tool: 'answer_decision', arguments: { ...args, decisionId: 'q-format' } } }
  for (const questions of [undefined, []]) {
    const noQuestions = await outcomeOf({ structuredContent: answered({ decision: decision({ questions }) }) }, 200, byQuestion)
    assert.equal(noQuestions.kind, 'unknown', `questions ${JSON.stringify(questions)} must not confirm`)
    if (noQuestions.kind === 'unknown') assert.match(noQuestions.detail ?? '', /carries no questions/)
  }
})

test('a rejected credential is named even when the body looks like a settle', async () => {
  const outcome = await outcomeOf({ structuredContent: answered() }, 401)
  assert.equal(outcome.kind, 'unknown')
  if (outcome.kind === 'unknown') assert.match(outcome.detail ?? '', /check the bridge token and the Origin allowlist/)
})

test('a settle that arrives only as text names what is missing', async () => {
  // The confirmation reads the structured result; the day a receiver stops
  // sending it, the unknown says why.
  const textOnly = await outcomeOf({ content: [{ type: 'text', text: JSON.stringify(answered()) }] })
  assert.equal(textOnly.kind, 'unknown')
  if (textOnly.kind === 'unknown') assert.equal(textOnly.detail, 'chopin carried the settle only as text; its structured result is missing')
  // An error indication that carries it is still an uninterpretable refusal.
  const errored = await outcomeOf({ isError: true, content: [{ type: 'text', text: JSON.stringify(answered()) }] })
  if (errored.kind !== 'unknown') assert.fail('an error indication never confirms')
  assert.equal(errored.detail, 'chopin error response carried no interpretable refusal')
})

test('round-4 probes: contradictory witnesses and malformed attribution never settle', async () => {
  // sol round-4 probe (a): a valid structured settle paired with a text
  // refusal — chopin serializes the same value into both, so disagreement
  // is malformed evidence, never a confirmation.
  const settlePlusRefusal = await outcomeOf({
    structuredContent: answered(),
    content: [{ type: 'text', text: JSON.stringify({ code: 'paused' }) }],
  })
  assert.equal(settlePlusRefusal.kind, 'unknown')
  if (settlePlusRefusal.kind === 'unknown') assert.match(settlePlusRefusal.detail ?? '', /contradictory/)

  // sol round-4 probe (b): isError with a structured refusal and a text
  // refusal for a different cause — disagreement between the two witnesses
  // must stay resumable, never failed.
  const contradictB = await outcomeOf({
    isError: true,
    structuredContent: { code: 'already-settled' },
    content: [{ type: 'text', text: JSON.stringify({ code: 'paused' }) }],
  })
  assert.equal(contradictB.kind, 'unknown')
  if (contradictB.kind === 'unknown') assert.match(contradictB.detail ?? '', /contradictory/)

  // Witnesses agreeing still map: isError with BOTH witnesses carrying the
  // same recoverable code.
  const agreeing = await outcomeOf(refusal({ code: 'paused' }))
  assert.equal(agreeing.kind, 'unknown')
  if (agreeing.kind === 'unknown') assert.match(agreeing.detail ?? '', /cannot act now: paused/)

  // A genuine settle whose text mirrors it without a refusal still confirms.
  const mirrored = await outcomeOf({
    structuredContent: answered(),
    content: [{ type: 'text', text: JSON.stringify({ status: 'answered' }) }],
  })
  assert.equal(mirrored.kind, 'confirmed')

  // sol round-5 probes: text SETTLEMENT witnesses participate in the
  // comparison — chopin's pinned construction serializes the same value
  // into both fields, so a text settlement that disagrees with the
  // structured one is malformed evidence.
  // (1) isError + a structured refusal + a full text settle:
  // refusal-claims-settlement, never failed.
  const refusalVsSettle = await outcomeOf({
    isError: true,
    structuredContent: { code: 'already-settled' },
    content: [{ type: 'text', text: JSON.stringify(answered()) }],
  })
  assert.equal(refusalVsSettle.kind, 'unknown')
  if (refusalVsSettle.kind === 'unknown') assert.match(refusalVsSettle.detail ?? '', /settlement and refusal/)

  // (2) structured settle for option A + text settle for option B:
  // contradictory attribution, never confirmed.
  const settleVsSettle = await outcomeOf({
    structuredContent: answered(),
    content: [{ type: 'text', text: JSON.stringify(withSettled({ optionIds: ['opt-json'] })) }],
  })
  assert.equal(settleVsSettle.kind, 'unknown')
  if (settleVsSettle.kind === 'unknown') assert.match(settleVsSettle.detail ?? '', /attribution/)

  // (3) a text settlement that AGREES with the structured settle confirms.
  const agreeingText = await outcomeOf({
    structuredContent: answered(),
    content: [{ type: 'text', text: JSON.stringify(answered()) }],
  })
  assert.equal(agreeingText.kind, 'confirmed')

  // sol round-5 ruling: a code-less or status-only text beside a genuine
  // settle adds no competing claim and confirms.
  const stateOnlyText = await outcomeOf({
    structuredContent: answered(),
    content: [{ type: 'text', text: JSON.stringify({ status: 'answered' }) }],
  })
  assert.equal(stateOnlyText.kind, 'confirmed')

  // sol round-11 probe: a text block whose JSON document is `null` carries
  // no claim and must not crash collection — the valid settlement beside it
  // confirms, and nothing reports "unreachable".
  const nullBlock = await outcomeOf({
    structuredContent: answered(),
    content: [
      { type: 'text', text: 'null' },
      { type: 'text', text: JSON.stringify(answered()) },
    ],
  })
  assert.equal(nullBlock.kind, 'confirmed')
  if (nullBlock.kind === 'confirmed') {
    assert.equal((nullBlock.result as { status: string }).status, 'answered')
  }

  // sol round-4 probe: malformed attribution — a blank actor, or a time
  // that is not one — is unverifiable, never confirmed.
  assert.equal((await outcomeOf({ structuredContent: withSettled({ by: ' ' }) })).kind, 'unknown')
  const yesterday = await outcomeOf({ structuredContent: withSettled({ at: 'yesterday' }) })
  assert.equal(yesterday.kind, 'unknown')
  if (yesterday.kind === 'unknown') assert.match(yesterday.detail ?? '', /actor or timestamp/)
})

test('round-6 probes: both-claim objects, malformed text fields, multi-block comparison, bounded echoes', async () => {
  // sol round-6 probe (P1): ONE text object claiming BOTH refusal and
  // settlement — with isError + a structured code matching the code half,
  // the settlement half must still contradict. Was `failed`.
  const bothClaim = await outcomeOf({
    isError: true,
    structuredContent: { code: 'already-settled' },
    content: [{ type: 'text', text: JSON.stringify({ code: 'already-settled', ...answered() }) }],
  })
  assert.equal(bothClaim.kind, 'unknown')
  if (bothClaim.kind === 'unknown') assert.match(bothClaim.detail ?? '', /settlement and refusal/)

  // sol round-6 probe (P2): present-but-malformed text settled fields
  // (option ids not an array, by a number, at null) contradict — the
  // comparator must not skip them for having the wrong type.
  const malformedFields = await outcomeOf({
    structuredContent: answered(),
    content: [{ type: 'text', text: JSON.stringify({ status: 'answered', decision: { settled: { optionIds: 'B', by: 17, at: null } } }) }],
  })
  assert.equal(malformedFields.kind, 'unknown')
  if (malformedFields.kind === 'unknown') assert.match(malformedFields.detail ?? '', /attribution/)

  // sol round-6 probe (P3): the contradictory detail stays bounded even
  // when the structured code is 500 characters.
  const longCode = await outcomeOf({
    isError: true,
    structuredContent: { code: 'x'.repeat(500) },
    content: [{ type: 'text', text: JSON.stringify(answered()) }],
  })
  assert.equal(longCode.kind, 'unknown')
  if (longCode.kind === 'unknown') assert.ok((longCode.detail ?? '').length < 300, 'contradiction detail must be bounded')

  // sol round-6 multi-block ruling: a SECOND text block carrying a
  // different recognized claim (a refusal beside an agreeing settlement)
  // is contradictory evidence.
  const secondBlock = await outcomeOf({
    structuredContent: answered(),
    content: [
      { type: 'text', text: JSON.stringify(answered()) },
      { type: 'text', text: JSON.stringify({ code: 'already-settled' }) },
    ],
  })
  assert.equal(secondBlock.kind, 'unknown')
  if (secondBlock.kind === 'unknown') assert.match(secondBlock.detail ?? '', /settlement and refusal/)

  // Agreeing repeats in a second block leave the outcome unchanged.
  const agreeingRepeat = await outcomeOf({
    structuredContent: answered(),
    content: [
      { type: 'text', text: JSON.stringify(answered()) },
      { type: 'text', text: JSON.stringify(answered()) },
    ],
  })
  assert.equal(agreeingRepeat.kind, 'confirmed')

  // Ordinary prose in a second block adds no claim.
  const proseSecond = await outcomeOf({
    structuredContent: answered(),
    content: [
      { type: 'text', text: JSON.stringify(answered()) },
      { type: 'text', text: 'just prose, not JSON' },
    ],
  })
  assert.equal(proseSecond.kind, 'confirmed')
})

test('round-8 probes: markerless text refusals, partial witnesses, claim ceiling', async () => {
  // sol round-8 probe (P1): a text refusal WITHOUT isError is unattributed
  // evidence — unknown, never failed — whether alone or mirrored in
  // structuredContent.
  const markerlessText = await outcomeOf({
    content: [{ type: 'text', text: JSON.stringify({ code: 'already-settled' }) }],
  })
  assert.equal(markerlessText.kind, 'unknown')
  if (markerlessText.kind === 'unknown') assert.match(markerlessText.detail ?? '', /neither a settle nor a typed refusal/)

  const markerlessMirrored = await outcomeOf({
    isError: false,
    structuredContent: { code: 'already-settled' },
    content: [{ type: 'text', text: JSON.stringify({ code: 'already-settled' }) }],
  })
  assert.equal(markerlessMirrored.kind, 'unknown')

  // sol round-8 probe (P2): PARTIAL text settlements that agree confirm —
  // values compare only where both witnesses supply the field.
  const partialBy = await outcomeOf({
    structuredContent: settledByJoe(),
    content: [{ type: 'text', text: JSON.stringify({ status: 'answered', decision: { settled: { by: 'joe' } } }) }],
  })
  assert.equal(partialBy.kind, 'confirmed')

  const emptySettled = await outcomeOf({
    structuredContent: settledByJoe(),
    content: [{ type: 'text', text: JSON.stringify({ status: 'answered', decision: { settled: {} } }) }],
  })
  assert.equal(emptySettled.kind, 'confirmed')

  const optionsOnly = await outcomeOf({
    structuredContent: settledByJoe(),
    content: [{ type: 'text', text: JSON.stringify({ status: 'answered', decision: { settled: { optionIds: [OPTION] } } }) }],
  })
  assert.equal(optionsOnly.kind, 'confirmed')

  // But a supplied field with the WRONG VALUE still contradicts.
  const differingBy = await outcomeOf({
    structuredContent: settledByJoe(),
    content: [{ type: 'text', text: JSON.stringify({ status: 'answered', decision: { settled: { by: 'someone-else' } } }) }],
  })
  assert.equal(differingBy.kind, 'unknown')
  if (differingBy.kind === 'unknown') assert.match(differingBy.detail ?? '', /attribution/)

  // A `decision` or `settled` that is present but not an object contradicts.
  for (const broken of [null, 'settled', 7, []]) {
    const notObject = await outcomeOf({
      structuredContent: answered(),
      content: [{ type: 'text', text: JSON.stringify({ status: 'answered', replayed: false, decision: { settled: broken } }) }],
    })
    assert.equal(notObject.kind, 'unknown', `settled ${JSON.stringify(broken)} must contradict`)
    const notDecision = await outcomeOf({
      structuredContent: answered(),
      content: [{ type: 'text', text: JSON.stringify({ status: 'answered', replayed: false, decision: broken }) }],
    })
    assert.equal(notDecision.kind, 'unknown', `decision ${JSON.stringify(broken)} must contradict`)
  }

  // sol round-8 probe (P2): an OVERFLOWING response (33 claims) is
  // uncorrelatable — unknown with a bounded detail, never a conclusion
  // that skipped a late contradiction.
  const manyBlocks = Array.from({ length: 33 }, (_, index) => ({
    type: 'text',
    text: JSON.stringify(index % 2 === 0 ? { status: 'answered', decision: { settled } } : { code: 'paused' }),
  }))
  const overflow = fakeChopin([
    json({ jsonrpc: '2.0', id: 1, result: {} }, 200, { 'mcp-session-id': 'sess-1' }),
    json({ jsonrpc: '2.0', id: 2, result: { structuredContent: answered(), content: manyBlocks } }),
  ])
  const overflowOutcome = await createChopinOutboxDispatcher(config({ fetchImpl: overflow.fetchImpl }))(answerOp())
  assert.equal(overflowOutcome.kind, 'unknown')
  if (overflowOutcome.kind === 'unknown') assert.match(overflowOutcome.detail ?? '', /too many claims/)
})

test('a malformed credential cannot construct the dispatcher nor leak through a diagnostic', async () => {
  assert.equal(isValidBearerToken(''), false)
  assert.equal(isValidBearerToken('  '), false)
  assert.equal(isValidBearerToken('pat\nwith-newline'), false)
  assert.equal(isValidBearerToken('pat\twith-tab'), false)
  assert.equal(isValidBearerToken('github_pat_valid'), true)
  assert.throws(() => createChopinOutboxDispatcher(config({ token: 'bad\ntoken' })), BridgeTransportConfigError)
  // Transport loss carries a FIXED diagnostic — the exception text (which
  // once contained the bearer) never reaches persisted state.
  const lost = fakeChopin([() => { throw new TypeError('Failed to parse header value') }])
  const outcome = await createChopinOutboxDispatcher(config({ fetchImpl: lost.fetchImpl }))(answerOp())
  assert.deepEqual(outcome, { kind: 'unknown', detail: 'chopin unreachable', sent: false })
})

test('a rejected credential or origin is named and stays resumable; no other status is evidence', async () => {
  // Nothing was settled, and the operator clears it by fixing
  // configuration. A failed op is terminal and could never be resent, so
  // these stay unknown.
  const rejected = await rawOutcome(() => new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 }))
  assert.equal(rejected.kind, 'unknown')

  const forbidden = await rawOutcome(() => new Response('origin not allowed', { status: 403 }))
  assert.equal(forbidden.kind, 'unknown')
  if (forbidden.kind === 'unknown') assert.match(forbidden.detail ?? '', /token and the Origin/)

  // The receiver's contract describes no other non-2xx status, so none of
  // them carries a refusal — however well-formed the body looks. A terminal
  // refusal on a 409 is the asymmetry: settle evidence on the same status
  // is already refused.
  const already = { code: 'already-settled', status: 'answered', resolver: 'joefeser' }
  for (const status of [500, 503, 429, 409, 404, 302]) {
    const outcome = await outcomeOf(refusal(already), status)
    assert.equal(outcome.kind, 'unknown', `HTTP ${status} must not resolve a refusal`)
    if (outcome.kind === 'unknown') assert.equal(outcome.detail, `chopin HTTP ${status}`)
    const settleOnStatus = await outcomeOf({ structuredContent: answered() }, status)
    assert.equal(settleOnStatus.kind, 'unknown', `HTTP ${status} must not confirm a settle`)
  }
  // A bridge chopin will not act for is the same class: configuration. On
  // the fork that includes its coordination approvers.
  const notAllowed = await outcomeOf(refusal({ code: 'repository-forbidden' }))
  assert.equal(notAllowed.kind, 'unknown')
  if (notAllowed.kind === 'unknown') {
    assert.match(notAllowed.detail ?? '', /repository-forbidden/)
    assert.match(notAllowed.detail ?? '', /coordination approvers/)
  }
})

test('non-answer kinds, foreign targets, and unexpected tools refuse without touching the wire', async () => {
  const { fetchImpl, calls } = fakeChopin([])
  const transport = createChopinOutboxDispatcher(config({ fetchImpl }))
  const approve = await transport({ opKey: 'k', kind: 'approve', targetSystem: 'chopin', retried: false, payload: {} })
  assert.equal(approve.kind, 'failed')
  const foreign = await transport({ opKey: 'k', kind: 'answer', targetSystem: 'github', retried: false, payload: {} })
  assert.equal(foreign.kind, 'failed')
  const wrongTool = await transport({ opKey: 'k', kind: 'answer', targetSystem: 'chopin', retried: false, payload: { tool: 'start_implementation', arguments: {} } })
  assert.equal(wrongTool.kind, 'failed')
  if (wrongTool.kind === 'failed') assert.match(wrongTool.error, /unexpected tool/)
  assert.equal(calls.length, 0)
})

test('an answer that could never be confirmed is refused before it leaves', async () => {
  // No option ids means no settle can match the persisted answer, so the
  // op would take its effect and stay unknown for good. It must not reach
  // the receiver — not as a text answer, not as an empty list, not as a
  // list of something else.
  const { fetchImpl, calls } = fakeChopin([])
  const transport = createChopinOutboxDispatcher(config({ fetchImpl }))
  const opWith = (optionIds: unknown) => ({
    opKey: 'wd:run-1:answer', kind: 'answer' as const, targetSystem: 'chopin', retried: false,
    payload: { tool: 'answer_decision', arguments: { id: 'doc-1', decisionId: 'card-1', revision: 2, optionIds, idempotencyKey: 'wd:run-1:answer' } },
  })
  for (const optionIds of [undefined, [], ['opt-markdown', 7], 'opt-markdown']) {
    const outcome = await transport(opWith(optionIds))
    assert.equal(outcome.kind, 'failed', `optionIds ${JSON.stringify(optionIds)} must not leave`)
    if (outcome.kind === 'failed') assert.match(outcome.error, /no option ids/)
  }
  assert.equal(calls.length, 0, 'nothing reached the wire')
})

test('malformed or non-settle responses never fabricate success', async () => {
  assert.equal(mapChopinOutcome(200, undefined).kind, 'unknown')
  assert.equal(mapChopinOutcome(200, { id: 2, error: { code: -32602, message: 'bad' } }).kind, 'unknown')
  assert.equal(mapChopinOutcome(200, { id: 2, result: { structuredContent: { something: 'else' } } }).kind, 'unknown')
})

test('env wiring: unset is silent, broken is a fixed configError, custody via file', async () => {
  assert.deepEqual(chopinTransportFromEnv({ NODE_ENV: 'test' } as NodeJS.ProcessEnv), {})
  // URL without a token: broken configuration, distinguishable from unset.
  const noToken = chopinTransportFromEnv({ NODE_ENV: 'test', WD_CHOPIN_URL: 'http://localhost:8788' } as NodeJS.ProcessEnv)
  assert.equal(noToken.dispatcher, undefined)
  assert.match(noToken.configError ?? '', /without a bridge token/)

  // A real 0600 file wires the dispatcher.
  const dir = mkdtempSync(path.join(tmpdir(), 'wd-transport-env-'))
  const file = path.join(dir, 'bridge-token')
  writeFileSync(file, 'github_pat_file_token\n', { mode: 0o600 })
  const wired = chopinTransportFromEnv({ NODE_ENV: 'test', WD_CHOPIN_URL: 'http://localhost:8788', WD_CHOPIN_TOKEN_FILE: file } as NodeJS.ProcessEnv)
  assert.equal(wired.configError, undefined)
  assert.notEqual(wired.dispatcher, undefined)

  // A whitespace-only file is broken configuration, not an empty bearer.
  writeFileSync(file, '   \n', { mode: 0o600 })
  const empty = chopinTransportFromEnv({ NODE_ENV: 'test', WD_CHOPIN_URL: 'http://localhost:8788', WD_CHOPIN_TOKEN_FILE: file } as NodeJS.ProcessEnv)
  assert.equal(empty.dispatcher, undefined)
  assert.match(empty.configError ?? '', /empty/)

  // An unreadable file is broken configuration with the reason.
  writeFileSync(file, 'github_pat_file_token\n', { mode: 0o600 })
  chmodSync(file, 0o000)
  try {
    const unreadable = chopinTransportFromEnv({ NODE_ENV: 'test', WD_CHOPIN_URL: 'http://localhost:8788', WD_CHOPIN_TOKEN_FILE: file } as NodeJS.ProcessEnv)
    assert.equal(unreadable.dispatcher, undefined)
    assert.match(unreadable.configError ?? '', /unreadable/)
  } finally {
    chmodSync(file, 0o600)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('round-9 probes: duplicate options never stand in for a missing one; cap stops collection', async () => {
  // sol round-9 probe (P1): persisted and structured option ids ["A","B"],
  // text option ids ["A","A"] — equal lengths, one-way membership — must
  // not confirm. The second A stands in for the missing B only if
  // comparison is directional; exact set membership catches it.
  const optionB = 'opt-second'
  const twoOptionOp = {
    opKey: 'wd:run-9:answer',
    kind: 'answer' as const,
    targetSystem: 'chopin',
    retried: false,
    payload: { tool: 'answer_decision', arguments: { id: 'doc-1', decisionId: 'card-1', revision: 2, optionIds: [OPTION, optionB], idempotencyKey: 'wd:run-9:answer' } },
  }
  const both = { optionIds: [OPTION, optionB], by: 'joe', at: AT }
  // The text duplicate pairs with a VERIFIED STRUCTURED SETTLE
  // (settle-vs-settle) so the comparator itself fires.
  const duplicateText = await outcomeOf({
    structuredContent: settledByJoe(both),
    content: [{ type: 'text', text: JSON.stringify({ status: 'answered', decision: { settled: { ...both, optionIds: [OPTION, OPTION] } } }) }],
  }, 200, twoOptionOp)
  assert.equal(duplicateText.kind, 'unknown')
  if (duplicateText.kind === 'unknown') assert.match(duplicateText.detail ?? '', /attribution|settlement/)

  // The same hole in the STRUCTURED side: a settle whose option ids
  // duplicate one option against a two-option persisted answer.
  const structuredDuplicate = await outcomeOf({ structuredContent: settledByJoe({ ...both, optionIds: [OPTION, OPTION] }) }, 200, twoOptionOp)
  assert.equal(structuredDuplicate.kind, 'unknown')

  // Order-insensitive agreement is preserved: ["B","A"] matches ["A","B"].
  const reordered = await outcomeOf({ structuredContent: settledByJoe({ ...both, optionIds: [optionB, OPTION] }) }, 200, twoOptionOp)
  assert.equal(reordered.kind, 'confirmed')

  // sol round-10 probe (P1): the PERSISTED optionIds themselves duplicated
  // (["A","A"]) — a malformed request the current builder cannot emit, but
  // the dispatcher accepts. Deduping expectedSet must not let a single-A
  // settle confirm against it.
  const duplicatedPersistedOp = {
    opKey: 'wd:run-10:answer',
    kind: 'answer' as const,
    targetSystem: 'chopin',
    retried: false,
    payload: { tool: 'answer_decision', arguments: { id: 'doc-1', decisionId: 'card-1', revision: 2, optionIds: [OPTION, OPTION], idempotencyKey: 'wd:run-10:answer' } },
  }
  const singleA = await outcomeOf({ structuredContent: settledByJoe() }, 200, duplicatedPersistedOp)
  assert.equal(singleA.kind, 'unknown')

  // sol round-10 probe (P2): overflow fires only when ADMITTING a claim
  // would exceed the ceiling — 32 agreeing claims plus trailing prose
  // stays confirmed.
  const proseTail = await outcomeOf({
    structuredContent: answered(),
    content: [
      ...Array.from({ length: 31 }, () => ({ type: 'text', text: JSON.stringify(answered()) })),
      { type: 'text', text: 'ordinary prose, consumes no budget' },
    ],
  })
  assert.equal(proseTail.kind, 'confirmed')

  // A 33rd CLAIM (not a 33rd block) is overflow: a two-claim block pushes
  // admission past the cap.
  const twoClaimBlockOverflow = await outcomeOf({
    structuredContent: answered(),
    content: [
      ...Array.from({ length: 31 }, () => ({ type: 'text', text: JSON.stringify(answered()) })),
      { type: 'text', text: JSON.stringify({ code: 'paused', ...answered() }) },
    ],
  })
  assert.equal(twoClaimBlockOverflow.kind, 'unknown')
  if (twoClaimBlockOverflow.kind === 'unknown') assert.match(twoClaimBlockOverflow.detail ?? '', /too many claims/)

  // sol round-9 probe (P2): collection stops AT the ceiling — the 33rd
  // claim lands unknown immediately, and a huge response cannot defer the
  // verdict past an unbounded walk.
  const blocks = Array.from({ length: 40 }, (_, index) => ({
    type: 'text',
    text: JSON.stringify(index % 2 === 0 ? { status: 'answered', decision: { settled } } : { code: 'paused' }),
  }))
  const overflow = fakeChopin([
    json({ jsonrpc: '2.0', id: 1, result: {} }, 200, { 'mcp-session-id': 'sess-1' }),
    json({ jsonrpc: '2.0', id: 2, result: { structuredContent: answered(), content: blocks } }),
  ])
  const overflowOutcome = await createChopinOutboxDispatcher(config({ fetchImpl: overflow.fetchImpl }))(answerOp())
  assert.equal(overflowOutcome.kind, 'unknown')
  if (overflowOutcome.kind === 'unknown') assert.match(overflowOutcome.detail ?? '', /too many claims/)
})

// Offline transport cannot redirect a machine credential to another host.
test('private-local transport only accepts literal loopback receivers', async () => {
  const { validateLocalReceiver } = await import('./chopin-transport')
  assert.doesNotThrow(() => validateLocalReceiver('http://127.0.0.1:8788'))
  for (const url of ['https://example.com', 'http://localhost:8788', 'http://127.0.0.1:8788/path', 'http://user:secret@127.0.0.1']) {
    assert.throws(() => validateLocalReceiver(url))
  }
  assert.throws(() => validateLocalReceiver('http://127.0.0.1:8788', 'http://127.0.0.1:9999'))
})
