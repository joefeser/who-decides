/* Outbox (A2): the bridge run kind's outbound dispatch discipline.
 *
 * THE ONE-TRANSACTION RULE: a bridge decision and its outbound intent
 * commit together, inside the store adapter's acquireDecisionIntent
 * transaction (sqlite: one BEGIN IMMEDIATE block; pg: one real
 * transaction). A recorded decision can never exist without its dispatch
 * intent, and neither can commit alone.
 *
 * EXACT-PAYLOAD REPLAY: the dispatcher receives the payload parsed from the
 * op's persisted payload_json — the bytes captured at enqueue time, built
 * from the PERSISTED intake envelope and the STORED decision. Nothing is
 * ever re-derived from a fresh read of the target system; if the target
 * moved (e.g. the question revision advanced), the receiver's typed
 * refusal is the honest outcome, never a silent refresh.
 *
 * UNKNOWN STAYS UNKNOWN: a lost response (crash after the receiver acted,
 * before the result landed) resolves the op to 'unknown' — not success, not
 * failure. A later resume re-sends the EXACT same payload under the SAME
 * op key; the receiver's idempotency (B4) replays the original result,
 * which is the only way 'unknown' ever becomes 'confirmed'. An explicit
 * receiver refusal on a retry may resolve it 'failed' — evidence, not a
 * guess. */
import { randomUUID } from 'node:crypto'
import type { RunStore, OutboxOpRow, OutboxOpKind, OutboxOpStatus, OutboxAttemptPrior } from './store/store'

export type OutboxDispatchOutcome =
  | { kind: 'confirmed', result: unknown }
  | { kind: 'failed', error: string }
  | { kind: 'unknown', detail?: string, sent?: boolean }

/** Whether an earlier attempt of an op may have put it on the wire, as the
 * op's persisted state records it. An attempt that was claimed and never
 * resolved was abandoned in flight, so nothing is known. An attempt that
 * resolved unknown carries the op's record of whether any attempt of it has
 * sent: `false` only while none has. An outcome that does not say is read as
 * sent — the doubt falls on never calling a retry a first attempt — which is
 * also how rows written before the record existed are read. */
export function mayHaveLeftWire(prior: OutboxAttemptPrior): boolean {
  if (prior.status === 'dispatched') return true
  if (prior.status !== 'unknown') return false
  if (prior.resultJson === null) return true
  try {
    return (JSON.parse(prior.resultJson) as { sent?: unknown }).sent !== false
  } catch {
    return true
  }
}

/** The op's record of whether any attempt of it has sent, after this
 * attempt. It only ever turns true: an attempt that sent cannot be unsent by
 * a later one that failed before the wire. An attempt that does not say
 * leaves the record as it was. */
function sentAfter(prior: OutboxAttemptPrior, outcome: OutboxDispatchOutcome): boolean | undefined {
  if (outcome.kind !== 'unknown') return undefined
  if (outcome.sent === true || mayHaveLeftWire(prior)) return true
  return outcome.sent === false ? false : undefined
}

/** Transport only: receives the exact persisted payload and reports what
 * the receiver said. It must never rebuild, refresh, or re-derive any part
 * of the payload. `retried` says whether an earlier wire attempt of this op
 * already left: a refusal that is also what the op's own committed effect
 * would produce cannot then be read as someone else's. */
export type OutboxDispatcher = (op: {
  opKey: string
  kind: OutboxOpKind
  targetSystem: string
  payload: unknown
  retried: boolean
}) => Promise<OutboxDispatchOutcome>

/** Per-op outcome of a dispatch pass. `replayed: true` means the outcome is
 * the op's persisted state and not this pass's own: an op that had already
 * ended, or one another attempt owns. */
export type OutboxOpOutcome = {
  opKey: string
  kind: OutboxOpKind
  status: OutboxOpStatus | 'in_progress'
  result: unknown
  replayed: boolean
}

export class Outbox {
  /** This instance's identity as an attempt owner, durable in the shared
   * store's claim: engines over the same database admit exactly one live
   * wire attempt per op, across instances. */
  readonly #owner = randomUUID()

  /** Same-instance fast path: a second pass over an op whose attempt this
   * instance still holds waits for it and reports its outcome. The durable
   * claim below is what other instances see. */
  readonly #inflight = new Map<string, Promise<OutboxOpOutcome>>()

  constructor(private readonly runs: RunStore) {}

  /** Dispatch every op for a run in enqueue order. Safe to call repeatedly
   * (recovery, retries, overlapping workers):
   *  - terminal ops (confirmed/failed) are never re-dispatched; their
   *    persisted result rows are echoed;
   *  - a pending op is claimed pending -> dispatched by CAS — exactly one
   *    dispatcher owns the wire attempt, a concurrent pass reports
   *    in_progress without touching it;
   *  - dispatched/unknown ops (crash window, lost response) re-send the
   *    exact persisted payload under the same op key. */
  async dispatch(runId: string, dispatcher: OutboxDispatcher, options?: { force?: boolean }): Promise<OutboxOpOutcome[]> {
    const ops = await this.runs.getOutboxOps(runId)
    const outcomes: OutboxOpOutcome[] = []
    for (const op of ops) {
      if (op.status === 'confirmed' || op.status === 'failed') {
        outcomes.push({
          opKey: op.op_key, kind: op.kind, status: op.status, replayed: true,
          result: op.result_json === null ? null : JSON.parse(op.result_json),
        })
        continue
      }
      const inflightKey = `${runId}:${op.op_key}`
      const existing = this.#inflight.get(inflightKey)
      if (existing) {
        outcomes.push(await existing)
        continue
      }
      const attempt = this.#attempt(runId, op, dispatcher, options?.force === true)
      this.#inflight.set(inflightKey, attempt)
      try {
        outcomes.push(await attempt)
      } finally {
        this.#inflight.delete(inflightKey)
      }
    }
    return outcomes
  }

  /** One op's single wire attempt: claim, transport, resolve — and when the
   * resolution CAS loses, report the AUTHORITATIVE persisted outcome rather
   * than this attempt's local result. */
  async #attempt(runId: string, op: OutboxOpRow, dispatcher: OutboxDispatcher, force: boolean): Promise<OutboxOpOutcome> {
    // The durable claim covers every non-terminal state: a live attempt by
    // this or another instance owns the wire, and a crashed one leaves the
    // claim behind for the explicit force recovery — never an instant
    // re-entry that could send beside a live attempt. The claim reports the
    // op's state as it replaced it; whether this is a retry is read from
    // that, never from the row this pass listed earlier, which another
    // instance's whole attempt may already have overtaken.
    const prior = await this.runs.claimOutboxAttempt(
      runId, op.op_key, this.#owner, new Date().toISOString(), force,
    )
    if (!prior) {
      return { opKey: op.op_key, kind: op.kind, status: 'in_progress', replayed: false, result: null }
    }
    const outcome = await dispatcher({
      opKey: op.op_key,
      kind: op.kind,
      targetSystem: op.target_system,
      payload: JSON.parse(op.payload_json),
      retried: mayHaveLeftWire(prior),
    })
    const sent = sentAfter(prior, outcome)
    const resultJson = JSON.stringify(
      outcome.kind === 'confirmed'
        ? { outcome: 'confirmed', result: outcome.result }
        : outcome.kind === 'failed'
          ? { outcome: 'failed', error: outcome.error }
          : {
            outcome: 'unknown', detail: outcome.detail ?? null,
            ...(sent === undefined ? {} : { sent }),
          },
    )
    // Only the attempt holding the claim resolves the op: one that was
    // superseded by a forced claim cannot write over the attempt that took
    // its place.
    const won = await this.runs.resolveOutboxOp(runId, op.op_key, outcome.kind, resultJson, new Date().toISOString(), this.#owner)
    if (!won) {
      // The op was not this attempt's to resolve: it had already ended, or
      // another attempt holds it. What this attempt was told is then not the
      // op's outcome — the row is, whatever the attempt saw. A superseded
      // attempt may even have been shown a settle; reporting it would tell
      // the operator the answer was recorded when nothing was.
      const authoritative = (await this.runs.getOutboxOps(runId)).find(row => row.op_key === op.op_key)
      return {
        opKey: op.op_key, kind: op.kind, replayed: true,
        status: !authoritative || authoritative.status === 'dispatched' ? 'in_progress' : authoritative.status,
        result: !authoritative || authoritative.result_json === null ? null : JSON.parse(authoritative.result_json),
      }
    }
    return {
      opKey: op.op_key, kind: op.kind, status: outcome.kind, replayed: false,
      result: JSON.parse(resultJson),
    }
  }

  /** The persisted op rows, for state surfacing and audit. */
  async ops(runId: string): Promise<OutboxOpRow[]> {
    return this.runs.getOutboxOps(runId)
  }
}

/** Builds the answer op (B2 dispatch) payload from PERSISTED state only:
 * the intake envelope's coordination binding (document/question/revision
 * captured at intake) and the operator's recorded choice. Called ONCE at
 * decision time; the returned bytes are what ships, forever. The shape
 * mirrors chopin's answer_decision input contract (id, decisionId,
 * revision, optionIds, idempotencyKey). That schema refuses unknown
 * arguments, so the intake's `questionId` ships under chopin's name. */
export function buildAnswerOp(
  runId: string,
  coordination: { documentId: string, questionId: string, revision: number },
  choice: string,
  targetSystem: string,
): { runId: string, opKey: string, kind: OutboxOpKind, targetSystem: string, payloadJson: string } {
  const opKey = `wd:${runId}:answer`
  return {
    runId,
    opKey,
    kind: 'answer',
    targetSystem,
    payloadJson: JSON.stringify({
      tool: 'answer_decision',
      arguments: {
        id: coordination.documentId,
        decisionId: coordination.questionId,
        revision: coordination.revision,
        optionIds: [choice],
        idempotencyKey: opKey,
      },
    }),
  }
}
