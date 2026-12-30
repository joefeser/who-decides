/* Chopin outbox transport: the A2 dispatcher interface over chopin's MCP
 * surface — upstream's `answer_decision`.
 *
 * EXACT-PAYLOAD RULE (outbox.ts): the op's persisted payload is sent verbatim
 * — `payload.tool` names the MCP tool, `payload.arguments` is forwarded
 * untouched. Nothing is re-derived from a fresh read; if the target moved,
 * the receiver's typed refusal is the honest outcome.
 *
 * CONFIRMATION CONTRACT (review round 1, P1-3; restated for upstream's
 * result): a settle is confirmed only on a 2xx response whose JSON-RPC
 * result matches the call id, carries no error indication, and carries
 * chopin's settled result: `status: "answered"`, a `replayed` flag, and a
 * `decision` whose `settled` block names who settled (`by`), when (`at`,
 * epoch seconds), and exactly the persisted option ids. Chopin states the
 * resolver and the commit time twice — beside the result and inside the
 * settle — and names the decision twice; both copies must agree, in the
 * structured result and in every text witness. A `status` string alone
 * never confirms.
 *
 * OUTCOME MAPPING (unknown stays unknown; review round 1, P1-2):
 *  - recoverable conditions (paused, implementation-active,
 *    draft-in-progress, state-diverged, stale, document-unavailable) →
 *    unknown. Chopin answers an exact retry from its invocation ledger
 *    before any of these checks, and none of them is evidence that the
 *    answer can never land.
 *  - a bridge chopin will not act for (HTTP 401/403, repository-forbidden)
 *    → unknown. Nothing was settled, and the operator clears it by fixing
 *    configuration; a failed op is terminal and could never be resent. An
 *    attempt refused before the tools/call left says so (`sent: false`),
 *    so the outbox does not remember it as one that might have.
 *  - refusals a retry cannot tell from its own committed answer
 *    (already-settled for an answered decision, idempotency-conflict) →
 *    unknown on a retry, failed on a first attempt. Whether it is a retry
 *    is the outbox's to say, from the claim that admitted the attempt.
 *  - unrepairable, explicit terminal evidence (unknown-decision,
 *    invalid-answer, document-archived) → failed
 *  - uninterpreted receiver responses (unrecognized codes, unparseable
 *    text, RPC errors, any non-2xx, malformed bodies) → unknown, never
 *    fabricated
 *  - transport loss → unknown with a FIXED diagnostic (never the exception
 *    text: a malformed bearer once leaked through Headers' error message
 *    into the persisted result)
 */
import { readFileSync } from 'node:fs'
import type { OutboxDispatcher, OutboxDispatchOutcome } from './outbox'

export type ChopinTransportConfig = {
  /** Chopin's base URL, e.g. http://localhost:8788. */
  baseUrl: string
  /** Bearer credential: GitHub in hosted mode, a local machine token in private-local. */
  token: string
  /** Restrict the receiver to a literal loopback address, with no redirects. */
  localOnly?: boolean
  /** Origin header chopin requires; defaults to `baseUrl`. */
  origin?: string
  /** Call timeout in ms. A hung receiver resolves the op unknown. */
  timeoutMs?: number
  /** Injectable for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch
}

const DEFAULT_TIMEOUT_MS = 10_000
/** Claim ceiling for the agreement scan (review round 8, P2). Chopin's
 * pinned construction yields at most a handful; anything beyond this
 * refuses to conclude rather than skipping a late contradiction. */
const MAX_CLAIMS = 32
const CALL_ID = 2

/** A transport configuration a caller can fix; never carries token material. */
export class BridgeTransportConfigError extends Error {}

/** Whether the value can serve as a Bearer credential: non-empty, free of
 * control characters, and accepted by Node's Headers. The explicit control-
 * character check comes first — Headers alone tolerates some line breaks
 * (sol round-1 probe: a multiline token constructed fine and its exception
 * text later carried the value). */
export function isValidBearerToken(value: string): boolean {
  if (value.length === 0 || value.trim() !== value) return false
  if (/[\x00-\x1F\x7F]/.test(value)) return false
  try {
    new Headers({ authorization: `Bearer ${value}` })
    return true
  } catch {
    return false
  }
}

type McpCallResult = {
  /** Presence-checked: a JSON-RPC error member at all — even explicit
   * `null` beside a result — makes the envelope malformed. */
  error?: unknown
  result?: {
    isError?: unknown
    structuredContent?: unknown
    content?: unknown
  }
}

/** The `settled` block of a decision, as one witness states it. */
type SettledBlock = { optionIds?: unknown, by?: unknown, at?: unknown }

type RefusalClaim = {
  source: 'structured' | 'text'
  kind: 'refusal'
  code: string
  message?: string
  /** What chopin reports beside a refusal of an open decision: the status
   * it is in, and once settled, who settled it. Bounded on the way in. */
  status?: string
  resolver?: string
  /** The revision a `stale` refusal names. */
  currentRevision?: number
}

/** What the op persisted beyond the bytes on the wire: what a settle must
 * name and match, and whether this is a retry. */
export type ChopinExpectation = {
  /** The decision the op named — a card id, or a question id inside it. */
  decisionId?: string
  /** The open revision the answer was decided against. */
  revision?: number
  /** Whether an earlier wire attempt of this op already left. */
  retried?: boolean
}

type SettleClaim = {
  source: 'structured' | 'text'
  kind: 'settle'
  /** Chopin's `replayed` flag; absent when a witness does not supply it. */
  replayed?: boolean
  /** The attribution stated beside the settle, each stated once more
   * inside it; absent when a witness does not supply it. */
  resolver?: unknown
  committedAt?: unknown
  decisionId?: unknown
  /** The decision as its own snapshot names it. */
  snapshotId?: unknown
  settled?: SettledBlock
  /** A settle field that is present on this witness but malformed. */
  malformed?: true
}

type Claim = RefusalClaim | SettleClaim

function plain(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Whether an object is a settle CLAIM at all. Chopin marks a settle with
 * `status: "answered"`, never beside a `code`. A refusal may describe the
 * decision's status (`{ code: "already-settled", status: "answered" }`) but
 * never carries the result's `replayed` flag or `decision`, so a status
 * beside a code counts as a settle only when those fields are there too. A
 * bare status is a settle claim without evidence: it is classified
 * unverifiable rather than ignored. */
function isSettleClaim(value: Record<string, unknown>): boolean {
  if (value.status !== 'answered') return false
  if (typeof value.code === 'string') return 'replayed' in value || 'decision' in value
  return true
}

/** A refusal as one witness states it. Receiver-supplied text is bounded on
 * the way in — it is persisted inside diagnostics. */
function refusalOf(source: RefusalClaim['source'], value: Record<string, unknown>): RefusalClaim {
  const words = (field: unknown, max: number): string | undefined =>
    typeof field === 'string' && field.length > 0 ? field.slice(0, max) : undefined
  const message = words(value.message, 200)
  const status = words(value.status, 64)
  const resolver = words(value.resolver, 128)
  const currentRevision = value.currentRevision
  return {
    source,
    kind: 'refusal',
    code: value.code as string,
    ...(message !== undefined ? { message } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(resolver !== undefined ? { resolver } : {}),
    ...(Number.isSafeInteger(currentRevision) && (currentRevision as number) >= 0
      ? { currentRevision: currentRevision as number }
      : {}),
  }
}

/** One MCP round trip: initialize → initialized → tools/call, SSE framing
 * stripped. Session binding follows chopin's initialize response header.
 * `wire.sent` turns true the moment the tools/call request is issued, so a
 * caller that loses the outcome can say whether the op left at all. */
async function chopinToolCall(
  config: ChopinTransportConfig,
  tool: string,
  args: unknown,
  wire: { sent: boolean },
): Promise<{ http: number, body: (McpCallResult & { id?: unknown }) | undefined }> {
  const fetchImpl = config.fetchImpl ?? fetch
  const base = config.baseUrl.replace(/\/$/, '')
  const origin = config.origin ?? config.baseUrl
  const headers = {
    'authorization': `Bearer ${config.token}`,
    'content-type': 'application/json',
    'accept': 'application/json, text/event-stream',
    'origin': origin,
  }
  const init = await fetchImpl(`${base}/mcp`, {
    method: 'POST',
    redirect: 'error',
    headers: new Headers(headers),
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'who-decides-bridge', version: '1.0' } },
    }),
    signal: AbortSignal.timeout(config.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  })
  if (!init.ok) return { http: init.status, body: undefined }
  const session = init.headers.get('mcp-session-id')
  if (session) {
    await fetchImpl(`${base}/mcp`, {
      method: 'POST',
    redirect: 'error',
      headers: { ...headers, 'mcp-session-id': session },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      signal: AbortSignal.timeout(config.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    }).catch(() => {})
  }
  wire.sent = true
  const call = await fetchImpl(`${base}/mcp`, {
    method: 'POST',
    redirect: 'error',
    headers: session ? { ...headers, 'mcp-session-id': session } : headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: CALL_ID, method: 'tools/call', params: { name: tool, arguments: args } }),
    signal: AbortSignal.timeout(config.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  })
  const text = await call.text()
  // A response that arrived but cannot be parsed is "unreadable", not
  // "unreachable" (review round 2, P3) — and its text never enters a
  // persisted diagnostic.
  let body: (McpCallResult & { id?: unknown, jsonrpc?: unknown }) | undefined
  try {
    const dataLines = text.split('\n').filter(line => line.startsWith('data:'))
    // An SSE stream can carry notifications beside the response, and a
    // server's own request numbered in the server's id space. The body read
    // is a RESPONSE correlated to this call — one carrying a result or an
    // error — never a request; two different responses to one call are not
    // a body anyone can choose between. A stream without a correlated
    // response keeps its last event, so the correlation check still
    // reports it.
    const parsed = dataLines.map(line => {
      try {
        return JSON.parse(line.slice(5).trim()) as McpCallResult & { id?: unknown }
      } catch {
        return undefined
      }
    })
    const isResponse = (value: unknown) => plain(value) && ('result' in value || 'error' in value)
    const responses = dataLines
      .map((line, index) => ({ line, value: parsed[index] }))
      .filter(entry => entry.value?.id === CALL_ID && isResponse(entry.value))
    if (new Set(responses.map(entry => entry.line)).size > 1) {
      return { http: call.status, body: undefined }
    }
    body = responses.at(-1)?.value
      ?? (dataLines.length > 0 ? parsed.at(-1) : text.trim().startsWith('{') ? JSON.parse(text) as McpCallResult : undefined)
  } catch {
    return { http: call.status, body: undefined }
  }
  return { http: call.status, body }
}

/** Whether the response carries a genuine settle: JSON-RPC 2.0 success for
 * the tools/call id on a 2xx response, an absent error member (even
 * explicit `null` — review round 3, P1), no error indication, no refusal
 * claim beside the settle (a settlement and a refusal in one object
 * contradict), and a settle whose every field is present, well-typed, and
 * agreeing with its own second copy (round 4, P2: a nonblank actor and a
 * count of seconds chopin actually emits — `by: " "` / `at: "yesterday"`
 * are not evidence; resolver, commit time and decision each stated twice)
 * with `optionIds` equal to the persisted answer, and naming the decision
 * the op answered. Any recognized settle claim is verified even when
 * incomplete, so its failure mode gets the precise unverifiable-settle
 * detail instead of the generic fallthrough. Bodies with no settle claim
 * return undefined and fall through to the refusal mapping. */
function genuineSettle(
  http: number,
  body: (McpCallResult & { id?: unknown, jsonrpc?: unknown }) | undefined,
  expectedOptionIds: readonly string[],
  expected: ChopinExpectation,
): { confirmed: true, result: Record<string, unknown> } | { rejected: string } | undefined {
  const raw = body?.result?.structuredContent
  const structured = plain(raw) ? raw : undefined
  if (!structured || !isSettleClaim(structured)) return undefined
  const rejected = (detail: string) => ({ rejected: `unverifiable answered — ${detail}` })
  if (http < 200 || http >= 300) {
    return rejected(`settle evidence arrived on a non-2xx response (HTTP ${http})`)
  }
  if (body!.id !== CALL_ID || body!.jsonrpc !== '2.0') {
    return rejected('settle evidence is not correlated to the tool call')
  }
  if ('error' in body!) {
    return rejected('settle evidence arrived inside a JSON-RPC error envelope')
  }
  if (body!.result?.isError !== undefined && body!.result.isError !== false) {
    return rejected('settle evidence arrived inside an error indication')
  }
  if (typeof structured.code === 'string') {
    return rejected('settle evidence claims both settlement and refusal')
  }
  if (typeof structured.replayed !== 'boolean') {
    return rejected('settle evidence carries no replay flag')
  }
  const decision = plain(structured.decision) ? structured.decision : undefined
  const settled = decision !== undefined && plain(decision.settled) ? decision.settled : undefined
  if (!decision || !plain(settled)) {
    return rejected('settle evidence lacks a verifiable actor or timestamp')
  }
  const { by, at } = settled
  // A count of epoch seconds (review round 5, P2 asked for a timestamp that
  // round-trips; a count cannot be calendar-impossible, so it is verified as
  // an integer — a fraction, zero, or a count stated as text is not a time
  // chopin emits).
  if (typeof by !== 'string' || by.trim().length === 0 || typeof at !== 'number' || !Number.isSafeInteger(at) || at <= 0) {
    return rejected('settle evidence lacks a verifiable actor or timestamp')
  }
  // The decision is named twice. Both names must be there: absent on both
  // sides is not agreement.
  if (typeof structured.decisionId !== 'string' || structured.decisionId.length === 0 || structured.decisionId !== decision.id) {
    return rejected('settle evidence names two different decisions')
  }
  if (structured.resolver !== by) {
    return rejected('settle evidence names two different resolvers')
  }
  if (structured.committedAt !== at) {
    return rejected('settle evidence carries two different commit times')
  }
  // The snapshot's own status is the last copy: chopin builds a `settled`
  // block only for an answered record, so one beside another status is not
  // a result it emits.
  if (decision.status !== 'answered') {
    return rejected('settle evidence names two different statuses')
  }
  // The settle must be the one asked for. Chopin returns the CARD id even
  // when the caller named a question inside it, so the persisted decision
  // counts as named by either.
  if (expected.decisionId !== undefined) {
    const questions = Array.isArray(decision.questions) ? decision.questions : []
    const named = structured.decisionId === expected.decisionId
      || questions.some(question => plain(question) && question.id === expected.decisionId)
    if (!named) {
      // A receiver that stopped echoing the card's questions would fail every
      // settle that named a question; say that, not that it named another
      // decision.
      const noQuestions = !Array.isArray(decision.questions) || decision.questions.length === 0
      return rejected(noQuestions
        ? 'settle evidence carries no questions, so it cannot be matched to the answered question'
        : 'settle evidence names a decision other than the one answered')
    }
  }
  const optionIds = settled.optionIds
  if (!Array.isArray(optionIds) || optionIds.length === 0) {
    return rejected('settle evidence lacks the chosen options')
  }
  // EXACT SET MEMBERSHIP (review round 9, P1): option ids must be unique
  // and match the persisted answer as a set — one-way membership let
  // `["A","A"]` stand in for `["A","B"]` (equal lengths, both expected ids
  // present).
  const optionSet = new Set(optionIds)
  const expectedSet = new Set(expectedOptionIds)
  // The PERSISTED ids must be unique too (review round 10, P1): a malformed
  // request like optionIds ["A","A"] loses its duplicate to the Set —
  // requiring expectedSet.size to match the array length keeps a deduped
  // `["A"]` from confirming against it.
  const matches = optionSet.size === optionIds.length
    && expectedSet.size === expectedOptionIds.length
    && optionSet.size === expectedSet.size
    && [...optionSet].every(id => typeof id === 'string' && expectedSet.has(id))
  if (!matches) return rejected('settle option ids differ from the persisted answer')
  return { confirmed: true, result: structured }
}

/** Every recognized claim across ALL text blocks (review rounds 6–7):
 * chopin serializes the same evidence into structuredContent AND the text
 * result (pinned one-block construction), so the text is the second,
 * independent witness for contradiction checks — and beyond the pinned
 * shape, a second text block with a DIFFERENT recognized claim is
 * contradictory evidence too. A single object claiming both settlement and
 * refusal (a settle's fields beside a code) contributes BOTH claims, so the
 * pairwise comparison catches it. A `decision` or `settled` member that is
 * PRESENT but not a plain object (null, string, number, array) marks the
 * claim malformed (review round 7, P2) — omitted members stay clean.
 * Ordinary prose and non-JSON blocks contribute nothing. */
function textClaims(
  body: (McpCallResult & { id?: unknown, jsonrpc?: unknown }) | undefined,
  cap: number,
): { claims: Claim[], overflow: boolean } {
  const content = body?.result?.content
  if (!Array.isArray(content)) return { claims: [], overflow: false }
  const claims: Claim[] = []
  for (const part of content) {
    if (part?.type !== 'text' || typeof part.text !== 'string') continue
    // CAP-AWARE ADMISSION (review round 10, P2): overflow fires when a
    // recognized claim would EXCEED the ceiling — ordinary prose and
    // non-JSON blocks consume no budget, so trailing prose cannot flip an
    // outcome that 32 agreeing claims already earned. A block contributing
    // two claims (a settle beside a code) can push the admission past the
    // cap, and that too is overflow.
    let parsed: unknown
    try {
      parsed = JSON.parse(part.text)
    } catch {
      continue
    }
    // JSON documents can be null or primitive ("null", "5", "\"prose\"") —
    // reading claim fields off such a value throws, and such a block carries
    // no claim (review round 11, P2): a valid settlement beside it must
    // still confirm.
    if (!plain(parsed)) continue
    const pushes: Claim[] = []
    // One object claiming both settlement and refusal contributes both
    // claims — the pairwise comparison below treats it as contradictory
    // evidence whatever the structured side says.
    if (typeof parsed.code === 'string') pushes.push(refusalOf('text', parsed))
    if (isSettleClaim(parsed)) {
      const decision = parsed.decision
      let settled: SettledBlock | undefined
      let malformed: true | undefined
      if (decision === undefined) {
        // A settle with no `decision` supplies no attribution.
      } else if (plain(decision)) {
        if (decision.settled === undefined) {
          // A decision with no `settled` member supplies no attribution.
        } else if (plain(decision.settled)) settled = decision.settled
        else malformed = true
      } else malformed = true
      if (parsed.replayed !== undefined && typeof parsed.replayed !== 'boolean') malformed = true
      // A copy that is present but not the type chopin emits contradicts,
      // exactly like a malformed `settled` field.
      if (parsed.resolver !== undefined && typeof parsed.resolver !== 'string') malformed = true
      if (parsed.committedAt !== undefined && typeof parsed.committedAt !== 'number') malformed = true
      if (parsed.decisionId !== undefined && typeof parsed.decisionId !== 'string') malformed = true
      const snapshotId = plain(decision) ? decision.id : undefined
      if (snapshotId !== undefined && typeof snapshotId !== 'string') malformed = true
      pushes.push({
        source: 'text',
        kind: 'settle',
        ...(typeof parsed.replayed === 'boolean' ? { replayed: parsed.replayed } : {}),
        ...(typeof parsed.resolver === 'string' ? { resolver: parsed.resolver } : {}),
        ...(typeof parsed.committedAt === 'number' ? { committedAt: parsed.committedAt } : {}),
        ...(typeof parsed.decisionId === 'string' ? { decisionId: parsed.decisionId } : {}),
        ...(typeof snapshotId === 'string' ? { snapshotId } : {}),
        ...(settled ? { settled } : {}),
        ...(malformed ? { malformed } : {}),
      })
    }
    for (const push of pushes) {
      if (claims.length >= cap) return { claims, overflow: true }
      claims.push(push)
    }
  }
  return { claims, overflow: false }
}

/** Whether two settlement witnesses contradict. SYMMETRIC and
 * supply-aware (review round 8, P2): each side's supplied fields must be
 * well-typed, and values are compared only where BOTH witnesses supply the
 * field — a text settle omitting option ids does not disagree with a
 * structured settle's. Omitted fields add no claim; present-but-malformed
 * fields (`optionIds: "B"`, `by: 17`, `at: null`) contradict. The
 * attribution stated beside the settle (resolver, commit time, the decision
 * named twice) compares the same way as the settle's own block. */
function textSettleContradicts(a: SettleClaim, b: SettleClaim): boolean {
  if (a.settled && b.settled) {
    const blockA = a.settled
    const blockB = b.settled
    for (const side of [blockA, blockB]) {
      if (side.optionIds !== undefined && !Array.isArray(side.optionIds)) return true
      if (side.by !== undefined && typeof side.by !== 'string') return true
      if (side.at !== undefined && typeof side.at !== 'number') return true
    }
    if (Array.isArray(blockA.optionIds) && Array.isArray(blockB.optionIds)) {
      // EXACT SET MEMBERSHIP, both directions (review round 9, P1): unique
      // option ids on each side, equal sets across witnesses — `["A","A"]`
      // does not stand in for `["A","B"]`, while `["B","A"]` agrees with
      // `["A","B"]`.
      const setA = new Set(blockA.optionIds)
      const setB = new Set(blockB.optionIds)
      if (setA.size !== blockA.optionIds.length || setB.size !== blockB.optionIds.length) return true
      if (setA.size !== setB.size) return true
      for (const id of setA) if (!setB.has(id)) return true
    }
    if (blockA.by !== undefined && blockB.by !== undefined && blockA.by !== blockB.by) return true
    if (blockA.at !== undefined && blockB.at !== undefined && blockA.at !== blockB.at) return true
  }
  const differ = (field: 'resolver' | 'committedAt' | 'decisionId' | 'snapshotId') =>
    a[field] !== undefined && b[field] !== undefined && a[field] !== b[field]
  return differ('resolver') || differ('committedAt') || differ('decisionId') || differ('snapshotId')
}

/** Map one chopin response to an outbox outcome. Never throws: any defect in
 * the response shape resolves unknown — evidence of a receiver we cannot
 * interpret, not a fabricated success. */
export function mapChopinOutcome(
  http: number,
  body: (McpCallResult & { id?: unknown, jsonrpc?: unknown }) | undefined,
  expectedOptionIds: readonly string[] = [],
  expected: ChopinExpectation = {},
): OutboxDispatchOutcome {
  // Only a 2xx carries evidence. The receiver's contract describes no
  // other status, so nothing terminal rests on one. A rejected credential
  // or origin is named whatever else the body carries — chopin checks
  // Origin before credentials, so a 403 can be either — and stays
  // resumable: nothing was settled, the operator clears it by fixing
  // configuration, and a failed op is never resent.
  if (http < 200 || http >= 300) {
    if (http === 401 || http === 403) {
      return { kind: 'unknown', detail: `chopin rejected the request (HTTP ${http} — check the bridge token and the Origin allowlist)` }
    }
    // A settle that arrived on any other such status keeps its precise
    // reason; a refusal on one is not evidence of anything.
    const onStatus = genuineSettle(http, body, expectedOptionIds, expected)
    if (onStatus && !('confirmed' in onStatus)) return { kind: 'unknown', detail: onStatus.rejected }
    return { kind: 'unknown', detail: `chopin HTTP ${http}` }
  }
  if (!body) return { kind: 'unknown', detail: `chopin returned an unreadable response (HTTP ${http})` }
  // Envelope correlation (review round 2, P1-2): a body that is not the
  // tools/call response — e.g. the initialize reply replayed at us, or a
  // server's own request that happens to carry the call's number in the
  // server's id space — must never be interpreted as a settle or a terminal
  // refusal, whatever codes it carries. A request or notification carries a
  // `method`; a response never does.
  if (body.id !== CALL_ID || body.jsonrpc !== '2.0' || 'method' in body) {
    return { kind: 'unknown', detail: 'chopin response is not correlated to the tool call' }
  }
  // A JSON-RPC error member at all — even explicit null — means this body
  // carries an error envelope, whatever else it claims (round 3, P1).
  if ('error' in body) return { kind: 'unknown', detail: 'chopin response carried an error envelope' }
  const settle = genuineSettle(http, body, expectedOptionIds, expected)
  if (settle && !('confirmed' in settle)) {
    // The structured settle claim was recognized and failed verification:
    // the outcome is unknown with the precise reason, whatever the text
    // blocks claim — they cannot rescue evidence that failed its checks.
    return { kind: 'unknown', detail: settle.rejected }
  }
  const raw = body.result?.structuredContent
  const structured = plain(raw) ? raw : undefined
  const structuredCode = typeof structured?.code === 'string' ? structured.code : undefined
  // ONE CLAIM LIST (review round 7, P1): the structured side's verified
  // settle, the structured side's refusal (under isError), and EVERY
  // recognized text claim — compared against each other pairwise before any
  // outcome is selected. Kinds disagreeing, refusal codes disagreeing,
  // settlement states disagreeing, malformed settle fields on any witness,
  // and witness attribution disagreeing are all the same thing:
  // contradictory evidence — unknown, never confirmed and never failed, in
  // any order.
  const claims: Claim[] = []
  if (settle?.confirmed) {
    const decision = settle.result.decision as Record<string, unknown>
    claims.push({
      source: 'structured',
      kind: 'settle',
      replayed: settle.result.replayed as boolean,
      resolver: settle.result.resolver,
      committedAt: settle.result.committedAt,
      decisionId: settle.result.decisionId,
      snapshotId: decision.id,
      settled: decision.settled as SettledBlock,
    })
  }
  if (body.result?.isError === true && structuredCode !== undefined && structured) {
    claims.push(refusalOf('structured', structured))
  }
  // CAP-AWARE COLLECTION (review round 9, P2): textClaims stops the moment
  // the ceiling is reached and reports overflow — the verdict lands at the
  // 33rd claim, not after an unbounded walk and spread.
  const text = textClaims(body, MAX_CLAIMS)
  if (text.overflow || claims.length + text.claims.length > MAX_CLAIMS) {
    return { kind: 'unknown', detail: 'chopin response carried too many claims to correlate' }
  }
  for (const claim of text.claims) claims.push(claim)
  for (let i = 0; i < claims.length; i++) {
    for (let j = i + 1; j < claims.length; j++) {
      const a = claims[i]!, b = claims[j]!
      if (a.kind !== b.kind) {
        return { kind: 'unknown', detail: 'contradictory settlement and refusal evidence in one response' }
      }
      if (a.kind === 'refusal') {
        // b is a refusal by the kind equality above.
        const other = b as RefusalClaim
        if (other.code !== a.code) {
          return { kind: 'unknown', detail: 'contradictory refusal evidence in one response' }
        }
        continue
      }
      // Both settle claims.
      const other = b as SettleClaim
      if (a.replayed !== undefined && other.replayed !== undefined && a.replayed !== other.replayed) {
        return {
          kind: 'unknown',
          detail: `contradictory settlement state: ${a.source} claims replayed ${a.replayed} vs ${other.source} claims replayed ${other.replayed}`,
        }
      }
      if (a.malformed || other.malformed) {
        return { kind: 'unknown', detail: 'contradictory settle attribution: a witness carried malformed settled fields' }
      }
      if (textSettleContradicts(a, other)) {
        return { kind: 'unknown', detail: 'contradictory settle attribution between witnesses' }
      }
    }
  }
  // Outcome selection from the internally consistent claim list. A text
  // refusal maps to a terminal outcome ONLY under chopin's isError marker
  // (review round 8, P1) — without it the code is unattributed evidence:
  // unknown. Structured refusal claims were admitted under that marker at
  // construction.
  if (settle?.confirmed) {
    return { kind: 'confirmed', result: settle.result }
  }
  const structuredRefusalClaim = claims.find(claim => claim.source === 'structured' && claim.kind === 'refusal')
  const textRefusalClaim = claims.find(claim => claim.source === 'text' && claim.kind === 'refusal')
  const refusalClaim = structuredRefusalClaim ?? (body.result?.isError === true ? textRefusalClaim : undefined)
  if (!refusalClaim || refusalClaim.kind !== 'refusal') {
    if (body.result?.isError === true) {
      return { kind: 'unknown', detail: 'chopin error response carried no interpretable refusal' }
    }
    // A settle that arrived only as text: the confirmation reads the
    // structured result, so name what is missing rather than report a
    // response with nothing recognizable in it.
    if (claims.some(claim => claim.kind === 'settle')) {
      return { kind: 'unknown', detail: 'chopin carried the settle only as text; its structured result is missing' }
    }
    return { kind: 'unknown', detail: 'chopin response carried neither a settle nor a typed refusal' }
  }
  const message = typeof refusalClaim.message === 'string' ? refusalClaim.message : undefined
  const withMessage = message ? ` — ${message}` : ''
  const retried = expected.retried === true
  switch (refusalClaim.code) {
    // Recoverable: the condition can clear (an implementation ends, a
    // pause lifts, a collaborator's unsaved edit is saved or dropped,
    // another submit finishes), and a decision whose open entry has gone
    // missing is not evidence of anything. None of these precedes chopin's
    // ledger replay, so a committed answer behind a lost response is
    // returned as a replay, never hidden behind one of them.
    case "paused":
    case "implementation-active":
    case "draft-in-progress":
    case "state-diverged":
    case "document-unavailable":
      return {
        kind: 'unknown',
        detail: `chopin cannot act now: ${refusalClaim.code}${refusalClaim.currentRevision !== undefined ? ` (the decision is at revision ${refusalClaim.currentRevision})` : ''}`,
      }
    case "stale": {
      // Chopin returns `stale` for two conditions it does not separate:
      // another submit holds the decision, or the open revision moved. The
      // revision it names tells them apart — a moved revision is one the
      // answer was not made against.
      const at = refusalClaim.currentRevision
      const sent = expected.revision
      if (at !== undefined && sent !== undefined && at === sent) {
        return { kind: 'unknown', detail: 'chopin cannot act now: stale (another submit holds the decision)' }
      }
      if (at !== undefined && sent !== undefined) {
        return { kind: 'unknown', detail: `chopin cannot act now: stale (the decision is at revision ${at}; this answer was made against ${sent})` }
      }
      return { kind: 'unknown', detail: `chopin cannot act now: stale${at !== undefined ? ` (the decision is at revision ${at})` : ''}` }
    }
    // Nothing was settled and the operator clears it by granting access —
    // to the repository, or, on a chopin that names coordination approvers,
    // to the answer tools; a failed op is never resent, so it stays
    // resumable like a rejected credential.
    case "repository-forbidden":
      return {
        kind: 'unknown',
        detail: 'chopin will not let this bridge answer here (repository-forbidden) — check the bridge token\'s repository access, and on a chopin that names coordination approvers, that this bridge is one of them',
      }
    // On a first attempt nothing of ours can hold this op's key, so a
    // conflict is a genuine one. On a retry chopin also returns it while
    // another attempt of this same answer is still executing.
    case "idempotency-conflict":
      return retried
        ? { kind: 'unknown', detail: 'chopin refused: idempotency-conflict — another attempt of this answer may still be executing' }
        : { kind: 'failed', error: 'chopin refused: idempotency-conflict' }
    // Terminal: explicit evidence retry can never change. `invalid-answer`
    // covers the answer not fitting the decision (a fixed payload stays
    // invalid), and also two rarer conditions that could clear — a
    // collaborator's draft chopin cannot read, and a document the answer
    // would push past its size limit.
    case "unknown-decision":
    case "invalid-answer":
    case "document-archived":
      return { kind: 'failed', error: `chopin refused: ${refusalClaim.code}${withMessage}` }
    case "already-settled": {
      // Chopin names the decision's status and, once settled, who settled
      // it (evidence, not a guess; bounded so a receiver cannot inflate
      // persisted diagnostics). On a retry an answered decision may be
      // this op's own answer: if chopin died between committing it and
      // completing its ledger, the retry is refused exactly as a stranger's
      // settle would be, naming the same login. That is not evidence the
      // answer failed to land, so it stays unknown.
      const settledAs = `the decision is ${refusalClaim.status ?? 'no longer open'}${refusalClaim.resolver ? `, settled by ${refusalClaim.resolver}` : ''}`
      if (retried && refusalClaim.status === 'answered') {
        return { kind: 'unknown', detail: `chopin reports ${settledAs} — an earlier attempt of this answer may be the one that settled it; check the card in chopin before deciding again` }
      }
      return { kind: 'failed', error: `chopin refused: already-settled — ${settledAs}${withMessage}` }
    }
    // Anything unrecognized is evidence we cannot interpret — and
    // receiver-supplied diagnostics stay bounded (round 4, P3).
    default:
      return { kind: 'unknown', detail: `chopin refusal left unresolved: ${refusalClaim.code.slice(0, 100)}` }
  }
}

/** The A2 dispatcher over chopin's MCP surface. Throws
 * BridgeTransportConfigError (sanitized, never token material) on an
 * unusable credential. */
export function validateLocalReceiver(baseUrl: string, origin?: string): void {
  let url: URL
  try { url = new URL(baseUrl) } catch { throw new BridgeTransportConfigError('local receiver URL is invalid') }
  if (!['127.0.0.1', '[::1]'].includes(url.hostname) || url.protocol !== 'http:'
    || url.username || url.password || url.search || url.hash || url.pathname !== '/'
    || (origin !== undefined && origin !== url.origin)) {
    throw new BridgeTransportConfigError('local receiver requires an HTTP loopback IP origin without credentials or a path')
  }
}

export function createChopinOutboxDispatcher(config: ChopinTransportConfig): OutboxDispatcher {
  if (config.localOnly) validateLocalReceiver(config.baseUrl, config.origin)
  if (!isValidBearerToken(config.token)) {
    throw new BridgeTransportConfigError('bridge token is empty or not a valid header value')
  }
  return async op => {
    if (op.targetSystem !== 'chopin') {
      return { kind: 'failed', error: `no chopin transport for target system ${op.targetSystem}` }
    }
    if (op.kind !== 'answer') {
      // Gate-2 approval is B1-direct by demo decision (no approve op is ever
      // enqueued); this branch exists so the transport lies about nothing.
      return { kind: 'failed', error: `op kind ${op.kind} has no chopin transport` }
    }
    const payload = op.payload as { tool?: unknown, arguments?: unknown } | null
    if (!payload || typeof payload.tool !== 'string' || payload.arguments === undefined) {
      return { kind: 'failed', error: 'persisted op payload is not a chopin tool call' }
    }
    if (payload.tool !== 'answer_decision') {
      return { kind: 'failed', error: `persisted op names unexpected tool ${payload.tool}` }
    }
    const args = payload.arguments as { optionIds?: unknown, decisionId?: unknown, revision?: unknown } | undefined
    const optionIds = args?.optionIds
    // An answer this transport could never confirm must not leave. With no
    // option ids no settle can match the persisted answer, so the op would
    // take its effect and stay unknown for good.
    if (!Array.isArray(optionIds) || optionIds.length === 0 || !optionIds.every(id => typeof id === 'string')) {
      return { kind: 'failed', error: 'persisted op payload carries no option ids this transport can confirm' }
    }
    // The outbox keeps `sent` with an unknown outcome and reads it back when
    // a later attempt asks whether this op ever left: an attempt refused at
    // the handshake sends nothing, and must not be remembered as one that
    // might have.
    const wire = { sent: false }
    try {
      const { http, body } = await chopinToolCall(config, payload.tool, payload.arguments, wire)
      const outcome = mapChopinOutcome(http, body, optionIds as string[], {
        decisionId: typeof args?.decisionId === 'string' ? args.decisionId : undefined,
        revision: typeof args?.revision === 'number' ? args.revision : undefined,
        retried: op.retried,
      })
      return outcome.kind === 'unknown' ? { ...outcome, sent: wire.sent } : outcome
    } catch {
      // FIXED diagnostic: exception text has carried credentials before
      // (Headers rejects malformed bearer values with the value in the
      // message) and the outbox persists details into publicly readable state.
      return { kind: 'unknown', detail: 'chopin unreachable', sent: wire.sent }
    }
  }
}

export type BridgeTransportWiring = {
  reader?: (documentId: string) => Promise<unknown>
  dispatcher?: OutboxDispatcher
  /** Fixed, sanitized reason the configured target is broken. Absent when
   * no target was configured at all (an intentional unset). */
  configError?: string
}

/** Env wiring. Token custody: `WD_CHOPIN_TOKEN_FILE` (a 0600 file) is
 * preferred; `WD_CHOPIN_TOKEN` is accepted for local demos. No
 * `WD_CHOPIN_URL` is an intentional unset — undefined, silent. A set-but-
 * broken configuration returns `configError` (fixed strings only) so the
 * console can distinguish "not configured" from "configured wrong". */
export function chopinTransportFromEnv(env: NodeJS.ProcessEnv = process.env): BridgeTransportWiring {
  const baseUrl = env.WD_CHOPIN_URL
  if (!baseUrl) return {}
  let token: string | undefined
  if (env.WD_CHOPIN_TOKEN_FILE) {
    let raw: string
    try {
      raw = readFileSync(env.WD_CHOPIN_TOKEN_FILE, 'utf8')
    } catch {
      return { configError: 'WD_CHOPIN_TOKEN_FILE is set but unreadable' }
    }
    token = raw.trim()
    if (token.length === 0) return { configError: 'bridge token file is empty' }
  } else if (env.WD_CHOPIN_TOKEN) {
    token = env.WD_CHOPIN_TOKEN
  } else {
    return { configError: 'WD_CHOPIN_URL is set without a bridge token (WD_CHOPIN_TOKEN_FILE / WD_CHOPIN_TOKEN)' }
  }
  try {
    const config = { baseUrl, token, localOnly: env.WD_PROFILE === 'private-local', ...(env.WD_CHOPIN_ORIGIN ? { origin: env.WD_CHOPIN_ORIGIN } : {}) }
    const dispatcher = createChopinOutboxDispatcher(config)
    return { dispatcher, reader: async documentId => {
      try {
        const { http, body } = await chopinToolCall(config, 'read_coordination_snapshot', { id: documentId }, { sent: false })
        if (http < 200 || http >= 300 || !body || body.id !== CALL_ID || 'error' in body || !body.result || body.result.isError || !body.result.structuredContent) throw new Error()
        return body.result.structuredContent
      } catch { throw new Error('CHOPIN_SNAPSHOT_UNAVAILABLE') }
    } }
  } catch (error) {
    if (error instanceof BridgeTransportConfigError) return { configError: error.message }
    throw error
  }
}
