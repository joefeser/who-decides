import { createHash } from 'node:crypto'
import { parseDecisionRequest } from '../bridge/schemas'

const PRIOR_RUN_PREFIX = 'who-decides:prior-run:'
const MAX_CONTEXT_REFS = 32

function plain(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Reopen is observed, never invoked. Revision alone does not identify a decision cycle. */
export function reopenedRequest(envelope: unknown, snapshot: unknown, confirmed: unknown, priorRunId: string) {
  const parsed = parseDecisionRequest(envelope)
  if (!parsed.valid) throw new Error('ENVELOPE_INVALID')
  const env = parsed.envelope
  const decisions = (snapshot as { decisions?: unknown })?.decisions
  if (!Array.isArray(decisions)) throw new Error('SNAPSHOT_INVALID')
  const targetId = env.coordination.questionId
  const matches = decisions.filter((d): d is Record<string, unknown> =>
    plain(d) && (
      d.id === targetId
      || (Array.isArray(d.questions) && d.questions.some((q: unknown) => plain(q) && q.id === targetId))
    ),
  )
  if (matches.length !== 1) throw new Error('CARD_UNAVAILABLE')
  const card = matches[0]
  if (typeof card.id !== 'string' || !card.id.trim()) throw new Error('CARD_UNAVAILABLE')
  if (card.status !== 'reopened') throw new Error('CARD_NOT_REOPENED')
  const settlement = confirmed as { outcome?: string, result?: { status?: string, decisionId?: string, resolver?: string, committedAt?: number, decision?: { id?: string, status?: string, questions?: unknown, settled?: { optionIds?: unknown, by?: unknown, at?: number } } } }
  const previous = card.previous as { choices?: unknown, by?: unknown, at?: unknown } | undefined
  const result = settlement?.result
  const settled = result?.decision?.settled
  const sameChoices = (a: unknown, b: unknown) => Array.isArray(a) && Array.isArray(b)
    && a.every(x => typeof x === 'string') && b.every(x => typeof x === 'string')
    && new Set(a).size === a.length && new Set(b).size === b.length
    && JSON.stringify([...a].sort()) === JSON.stringify([...b].sort())
  const settledQuestions = result?.decision?.questions
  const settledQuestionMatches = card.id === targetId
    || settledQuestions === undefined
    || (Array.isArray(settledQuestions) && settledQuestions.some((q: unknown) => plain(q) && q.id === targetId))
  if (settlement?.outcome !== 'confirmed' || !plain(previous) || !settled
    || typeof previous.by !== 'string' || !previous.by.trim() || typeof previous.at !== 'string'
    || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(previous.at)
    || !Number.isFinite(Date.parse(previous.at))
    || result?.status !== 'answered' || result.decisionId !== card.id
    || result.decision?.id !== card.id || result.decision?.status !== 'answered'
    || !settledQuestionMatches
    || result.resolver !== settled.by || result.committedAt !== settled.at
    || !Number.isSafeInteger(settled.at) || !Number.isFinite(new Date((settled.at ?? NaN) * 1000).getTime())
    || previous.by !== settled.by || Date.parse(previous.at) !== (settled.at ?? NaN) * 1000
    || !sameChoices(previous.choices, settled.optionIds)) {
    throw new Error('PREVIOUS_SETTLEMENT_MISMATCH')
  }
  const questions = card.questions
  if (!Number.isSafeInteger(card.revision) || (card.revision as number) < 0 || !Array.isArray(questions) || questions.length !== 1) {
    throw new Error('CARD_SHAPE_UNSUPPORTED')
  }
  const question = questions[0]
  if (!plain(question) || question.multiple || typeof question.question !== 'string'
    || !Array.isArray(question.options) || question.options.some((o: unknown) => !plain(o))) {
    throw new Error('CARD_SHAPE_UNSUPPORTED')
  }
  if (typeof priorRunId !== 'string' || !priorRunId.trim()) throw new Error('REOPENED_REQUEST_INVALID')
  const contextRefs = [
    ...env.contextRefs.filter(ref => !ref.startsWith(PRIOR_RUN_PREFIX)).slice(0, MAX_CONTEXT_REFS - 1),
    `${PRIOR_RUN_PREFIX}${priorRunId}`,
  ]
  const input = { priorRunId, cardId: card.id, revision: card.revision, previous, question }
  const digest = createHash('sha256').update(JSON.stringify(input)).digest('hex')
  const request = {
    ...env,
    question: question.question,
    options: (question.options as Array<{ id: string, label?: string }>).map(o => (
      o.label === undefined ? { id: o.id } : { id: o.id, label: o.label }
    )),
    coordination: { ...env.coordination, revision: card.revision as number },
    contextRefs,
    digests: [{ algorithm: 'sha256', value: digest, of: 'observed-reopen-cycle' }],
  }
  const validated = parseDecisionRequest(request)
  if (!validated.valid) throw new Error('REOPENED_REQUEST_INVALID')
  return { envelope: validated.envelope, digest, previous: previous as { choices: string[], by: string, at: string } }
}
