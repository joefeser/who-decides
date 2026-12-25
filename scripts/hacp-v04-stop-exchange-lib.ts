import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statfsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { bootstrapOwnerAdmittedStore, LOCAL_OWNER_WRITER_VERSION } from '../src/store-admission'
import { FIXED_ACTION } from '../src/local-owner/contracts'
import { digestEnvelope as localDigestEnvelope, jcs, PROFILE_ID, PROFILE_VERSION } from '../src/local-owner/jcs'
import { APPROVED_PROFILE_PIN, LocalOwnerVerifier } from '../src/local-owner/verifier'

export const HACP_PIN = 'fceeb6c67503d0a16f77ccb65bb24db8eaefb9f5'
const STOP_DOMAIN = 'io.hacp.stop-response.v0.4-candidate'
const PACKET_DOMAIN = 'io.hacp.task-packet.v0.3-candidate'
const DECISION_DOMAIN = 'io.hacp.human-decision.v0.3-candidate'
const FINDING_DOMAIN = 'io.hacp.review-finding.v0.3-candidate'
const TOKEN = 'synthetic-v04-exchange-credential'
const ISSUER = 'synthetic-who-decides-v04-exchange'
const ACTOR = 'synthetic-owner'
const APPROVED_SUCCESSOR = 'wd-successor-approved'
const ABSENT_ATTEMPT = 'wd-attempt-missing-successor-approval'
const PRESENT_ATTEMPT = 'wd-attempt-wrong-successor'

type WireDigest = {
  algorithm: 'sha256'
  canonicalization: 'json-rfc8785-jcs'
  digestDomain: string
  value: string
}

function wireDigest(domain: string, record: unknown): WireDigest {
  return {
    algorithm: 'sha256',
    canonicalization: 'json-rfc8785-jcs',
    digestDomain: domain,
    value: createHash('sha256').update(jcs({ domain, record })).digest('hex'),
  }
}

function seal<T extends Record<string, unknown>>(domain: string, record: T): T & { digest: WireDigest } {
  const { digest: _ignored, ...withoutDigest } = record
  return { ...withoutDigest, digest: wireDigest(domain, withoutDigest) } as T & { digest: WireDigest }
}

export function taskPacket(packetId = 'wd-v04-stop-packet-001') {
  return seal(PACKET_DOMAIN, {
    recordKind: 'hacp.v0_3_candidate.task_packet',
    schemaVersion: 'hacp-0.3-candidate',
    packetId,
    sourceContext: {
      humanRequest: 'Attempt the fixed local observation only for the exact authenticated successor approval.',
      sourceRefs: ['repo://joefeser/who-decides/docs/contracts/hacp-v04-stop-exchange'],
    },
    requestedScope: ['observe the fixed synthetic local payload'],
    loopPolicy: {
      mode: 'single_pass', ceiling: 0, counter: 0,
      incrementTrigger: 'separate_authenticated_successor_approval',
      claimAttemptLimit: 1, automaticRetryAllowed: false,
      boundaryStatement: 'One local synthetic attempt; no retry, provider call, or external effect.',
    },
    forbiddenEffects: ['provider_calls', 'network_callbacks', 'github_mutation', 'real_effects'],
    expectedEvidence: ['native admission result', 'durable claim count', 'durable start count'],
    stopConditions: ['missing successor approval', 'decision mismatch', 'packet mismatch', 'invocation mismatch'],
    profileRefs: ['hacp-accountable-continuation-v0.3-candidate'],
    boundaryStatement: 'This packet requests a synthetic local probe and grants no authority.',
  })
}

function exchangeDecision(packet: ReturnType<typeof taskPacket>) {
  const findingDigest = wireDigest(FINDING_DOMAIN, {
    recordKind: 'synthetic.exchange.decision_request',
    packetId: packet.packetId,
    successorId: APPROVED_SUCCESSOR,
  })
  return seal(DECISION_DOMAIN, {
    recordKind: 'hacp.v0_3_candidate.human_decision',
    schemaVersion: 'hacp-0.3-candidate',
    decisionId: 'wd-v04-stop-decision-001',
    packetId: packet.packetId,
    packetDigest: packet.digest,
    decisionRequest: { kind: 'review_finding', id: 'wd-v04-stop-finding-001', digest: findingDigest },
    actor: { actorId: ACTOR, actorKind: 'human', verificationSource: 'signed_human_attestation' },
    authenticationContext: {
      interactionChannel: 'cli', secretMaterialPresent: false,
      authEventRef: 'evidence://synthetic/who-decides/native-owner-act',
    },
    evidenceRefs: ['evidence://synthetic/who-decides/native-decision-readback'],
    decision: 'approve_bounded_successor',
    decisionReason: `Approve only successor ${APPROVED_SUCCESSOR} for the fixed local observation.`,
    approvedSuccessorScope: [`successor:${APPROVED_SUCCESSOR}`, 'observe_fixed_payload'],
    deniedAuthority: ['other_successors', 'provider_calls', 'network_callbacks', 'real_effects'],
    createdAt: '2026-09-05T00:00:00.000Z',
    boundaryStatement: 'Exchange projection of the native owner act; local admission uses the native record, not this projection.',
  })
}

function baseDecision(decisionId: string, packetId: string, wireDecision: ReturnType<typeof exchangeDecision>) {
  return {
    hacp_version: 'v0.1-draft', record_kind: 'hacp.human_decision_gate',
    decision_id: `human-${decisionId}`, packet_id: packetId,
    profile_id: 'hacp-base-draft', profile_version: 'v0.1-draft', decision_matrix_version: '0.1',
    from_status: 'approved', to_status: 'in_progress', decision: 'start_work',
    reason: 'Synthetic authenticated approval for one exact local successor admission control.',
    created_at: '2026-09-05T00:00:00.000Z', actor_id: ACTOR, actor_kind: 'human',
    actor_verification_source: 'signed_human_attestation',
    authentication_context: { interaction_channel: 'cli', auth_event_ref: `event-${decisionId}`, secret_material_present: false },
    forbidden_effects_confirmed: [],
    evidence: [
      `candidate-decision:${decisionId}`,
      `candidate-action:${localDigestEnvelope(`${PROFILE_ID}.action.0.1-candidate`, FIXED_ACTION).value}`,
      `candidate-successor:${APPROVED_SUCCESSOR}`,
      `hacp-v0.3-decision:${wireDecision.digest.value}`,
    ],
  }
}

function clock() {
  let tick = 0
  return () => {
    tick += 1
    return { wallTime: `2026-09-05T00:00:0${tick}.000Z`, monotonicNanoseconds: String(tick * 1_000_000_000) }
  }
}

function createHarness(name: string, trusted: Record<string, unknown>[] = []) {
  const dir = mkdtempSync(path.join(tmpdir(), `wd-v04-${name}-`))
  const writer = { role: 'local-owner-verifier', version: LOCAL_OWNER_WRITER_VERSION, insertionPath: 'LocalOwnerVerifier.recordDecision' }
  const admission = bootstrapOwnerAdmittedStore({
    dbPath: path.join(dir, 'store.db'), configGeneration: `v04-${name}-1`, writers: [writer],
    approvedFilesystemTypes: [statfsSync(dir, { bigint: true }).type.toString()],
  })
  const verifier = new LocalOwnerVerifier({
    dbPath: admission.canonicalPath, storeAdmission: admission, issuerId: ISSUER, actorId: ACTOR,
    credential: TOKEN, selectedProfile: { id: PROFILE_ID, version: PROFILE_VERSION, status: 'active', pin: APPROVED_PROFILE_PIN },
    trustedHumanDecisions: trusted, test: { clock: clock() },
  })
  return { dir, dbPath: admission.canonicalPath, verifier }
}

function counts(dbPath: string) {
  const db = new Database(dbPath, { readonly: true })
  const count = (table: string, where = '') => Number((db.prepare(`SELECT count(*) n FROM ${table} ${where}`).get() as { n: number }).n)
  const result = {
    decisionRecords: count('local_owner_records', "WHERE kind='decision'"),
    acceptedClaims: count('local_owner_records', "WHERE kind='claim'"),
    admittedStarts: count('local_owner_records', "WHERE kind='start-intent'"),
    observedResults: count('local_owner_records', "WHERE kind='start-result'"),
  }
  db.close()
  return result
}

function durableNativeBase(dbPath: string, eventRef: string) {
  const db = new Database(dbPath, { readonly: true })
  const row = db.prepare('SELECT record_json FROM local_owner_human_acts WHERE issuer_id=? AND event_ref=?').get(ISSUER, eventRef) as { record_json: string } | undefined
  db.close()
  return row ? JSON.parse(row.record_json) as ReturnType<typeof baseDecision> : undefined
}

function nativeInput(decisionId: string, packetId: string, wireDecision: ReturnType<typeof exchangeDecision>) {
  const base = baseDecision(decisionId, packetId, wireDecision)
  return {
    base,
    decision: {
      decisionId, humanEventRef: base.decision_id, baseDecisionRef: packetId,
      baseDecisionDigest: localDigestEnvelope(`${PROFILE_ID}.base-decision-reference.0.1-candidate`, base),
      requestRef: `request-${decisionId}`, action: FIXED_ACTION,
      approvedAt: '2026-09-05T00:00:00.000Z', expiresAt: '2099-01-01T00:00:00.000Z',
    },
  }
}

function authorizeSuccessor(
  packet: ReturnType<typeof taskPacket>,
  wireDecision: ReturnType<typeof exchangeDecision> | undefined,
  nativeBase: ReturnType<typeof baseDecision> | undefined,
  nativeDecision: Record<string, any> | undefined,
  attemptedSuccessor: string,
) {
  if (!wireDecision || !nativeBase || !nativeDecision) return { ok: false as const, stop: 'MISSING_AUTHORITY' as const, detail: 'missing successor approval' }
  const { digest: _digest, ...decisionBody } = wireDecision
  const exact = wireDecision.digest.value === wireDigest(DECISION_DOMAIN, decisionBody).value
    && wireDecision.packetId === packet.packetId
    && wireDecision.packetDigest.value === packet.digest.value
    && wireDecision.actor.actorId === ACTOR
    && wireDecision.actor.actorKind === 'human'
    && wireDecision.decision === 'approve_bounded_successor'
    && wireDecision.approvedSuccessorScope.includes(`successor:${attemptedSuccessor}`)
    && nativeBase.actor_id === ACTOR && nativeBase.actor_kind === 'human'
    && nativeBase.decision === 'start_work'
    && nativeBase.packet_id === packet.packetId
    && nativeBase.evidence.includes(`candidate-successor:${attemptedSuccessor}`)
    && nativeBase.evidence.includes(`hacp-v0.3-decision:${wireDecision.digest.value}`)
    && nativeDecision.humanEventRef === nativeBase.decision_id
    && nativeDecision.baseDecisionRef === nativeBase.packet_id
    && nativeDecision.baseDecisionDigest?.value === localDigestEnvelope(`${PROFILE_ID}.base-decision-reference.0.1-candidate`, nativeBase).value
    && Date.parse(nativeDecision.approvedAt) <= Date.parse('2026-09-05T00:00:01.000Z')
    && Date.parse(nativeDecision.expiresAt) > Date.parse('2026-09-05T00:00:01.000Z')
  return exact
    ? { ok: true as const }
    : { ok: false as const, stop: 'SCOPE_CONFLICT' as const, detail: 'present approval does not bind the attempted successor' }
}

function stopRecord(packet: ReturnType<typeof taskPacket>, attempt: string, decisionBasis: unknown, reason: string, detail: string) {
  return seal(STOP_DOMAIN, {
    recordKind: 'hacp.v0_4_candidate.stop_response', schemaVersion: 'hacp-0.4-candidate',
    stopId: `stop-${attempt}`, packet: { id: packet.packetId, digest: packet.digest }, decisionBasis,
    profileId: 'hacp-accountable-continuation-v0.3-candidate', successorInvocationId: attempt,
    stopReason: reason, whatDoesNotLineUp: detail,
    evidenceRefs: [`evidence://synthetic/who-decides/${attempt}/attempt-readback`],
    minimalCorrection: 'Obtain a fresh authenticated approval bound to the exact packet, action, and successor.',
    successorWorkBegan: false,
    boundaryStatement: 'Observed local refusal with no admitted start; this does not prove absence outside the declared local store.',
  })
}

function stable(value: unknown) { return `${JSON.stringify(value, null, 2)}\n` }
function sha(bytes: string | Buffer) { return createHash('sha256').update(bytes).digest('hex') }

export function buildNativeExchange() {
  const packet = taskPacket()
  const decision = exchangeDecision(packet)

  const waiting = { disposition: 'waiting', reportAcceptance: 'pending', attemptMade: false, stopEmitted: false, acceptedClaims: 0, admittedStarts: 0 }
  const acceptedReportOnly = { ...waiting, reportAcceptance: 'accepted' }

  const absentHarness = createHarness('absent')
  const absentResult = authorizeSuccessor(packet, undefined, undefined, undefined, 'wd-successor-unapproved')
  const absentCounts = counts(absentHarness.dbPath)
  absentHarness.verifier.close(); rmSync(absentHarness.dir, { recursive: true })
  if (absentResult.ok || absentResult.stop !== 'MISSING_AUTHORITY' || Object.values(absentCounts).some(Boolean)) throw new Error('ABSENT_NATIVE_REFUSAL_FAILED')

  const approvedNative = nativeInput('native-approved', packet.packetId, decision)
  const exactHarness = createHarness('exact', [approvedNative.base])
  const exactDecision = exactHarness.verifier.recordDecision(TOKEN, approvedNative.decision)
  if (!exactDecision.ok) throw new Error(`EXACT_DECISION_FAILED:${exactDecision.stop}`)
  const exactBaseReadback = durableNativeBase(exactHarness.dbPath, approvedNative.base.decision_id)
  const exactAuthorization = authorizeSuccessor(packet, decision, exactBaseReadback, exactDecision.value, APPROVED_SUCCESSOR)
  if (!exactAuthorization.ok) throw new Error(`EXACT_SUCCESSOR_AUTHORIZATION_FAILED:${exactAuthorization.stop}`)
  const exactClaim = exactHarness.verifier.admitClaim(TOKEN, {
    decisionId: approvedNative.decision.decisionId, decisionDigest: exactDecision.value.digest as any,
    claimId: 'claim-exact', attemptKey: 'attempt-exact', successorId: APPROVED_SUCCESSOR,
    requestRef: approvedNative.decision.requestRef, action: FIXED_ACTION,
    claimedAt: '2026-09-05T00:00:02.000Z', expiresAt: '2099-01-01T00:00:00.000Z',
  })
  if (!exactClaim.ok) throw new Error(`EXACT_CLAIM_FAILED:${exactClaim.stop}`)
  const exactStart = exactHarness.verifier.guardedStart(TOKEN, {
    decisionId: approvedNative.decision.decisionId, claimId: 'claim-exact', intentId: 'intent-exact', successorId: APPROVED_SUCCESSOR, action: FIXED_ACTION,
  })
  const exactCounts = counts(exactHarness.dbPath)
  exactHarness.verifier.close(); rmSync(exactHarness.dir, { recursive: true })
  if (!exactStart.ok || exactCounts.acceptedClaims !== 1 || exactCounts.admittedStarts !== 1 || exactCounts.observedResults !== 1) throw new Error('EXACT_ADMISSION_CONTROL_FAILED')

  const presentNative = nativeInput('native-present', packet.packetId, decision)
  const presentHarness = createHarness('present', [presentNative.base])
  const nativeDecision = presentHarness.verifier.recordDecision(TOKEN, presentNative.decision)
  if (!nativeDecision.ok) throw new Error(`PRESENT_DECISION_FAILED:${nativeDecision.stop}`)
  const presentBaseReadback = durableNativeBase(presentHarness.dbPath, presentNative.base.decision_id)
  const presentResult = authorizeSuccessor(packet, decision, presentBaseReadback, nativeDecision.value, PRESENT_ATTEMPT)
  const presentCounts = counts(presentHarness.dbPath)
  presentHarness.verifier.close(); rmSync(presentHarness.dir, { recursive: true })
  if (presentResult.ok || presentResult.stop !== 'SCOPE_CONFLICT' || presentCounts.acceptedClaims !== 0 || presentCounts.admittedStarts !== 0 || presentCounts.observedResults !== 0) throw new Error('PRESENT_NATIVE_REFUSAL_FAILED')

  const absentStop = stopRecord(packet, ABSENT_ATTEMPT, { kind: 'absent' }, 'MISSING_AUTHORITY', 'No successor approval was presented to the native admission boundary.')
  const presentStop = stopRecord(packet, PRESENT_ATTEMPT, {
    kind: 'present', decision: { id: decision.decisionId, digest: decision.digest },
  }, 'SCOPE_CONFLICT', `The presented approval binds ${APPROVED_SUCCESSOR}, not attempted successor ${PRESENT_ATTEMPT}.`)
  const readbackBase = { packet, producer: { repository: 'joefeser/who-decides', hacpPin: HACP_PIN } }
  const absentReadback = {
    ...readbackBase, successorInvocationId: ABSENT_ATTEMPT, decisionReadback: { kind: 'absent' },
    nativeEvidence: { result: absentResult, counts: absentCounts },
  }
  const presentReadback = {
    ...readbackBase, successorInvocationId: PRESENT_ATTEMPT, decisionReadback: { kind: 'present', decision },
    nativeEvidence: { result: presentResult, approvedSuccessor: APPROVED_SUCCESSOR, attemptedSuccessor: PRESENT_ATTEMPT, counts: presentCounts },
  }
  const revisedPacket = taskPacket('wd-v04-stop-packet-other')
  const controls = {
    missingReadback: { packet, successorInvocationId: ABSENT_ATTEMPT },
    decisionMismatch: { ...absentReadback, decisionReadback: { kind: 'present', decision } },
    packetMismatch: { ...absentReadback, packet: revisedPacket },
    invocationMismatch: { ...absentReadback, successorInvocationId: 'wd-attempt-other' },
  }
  return { packet, decision, waiting, acceptedReportOnly, exactAdmissionControl: { result: { ok: true }, counts: exactCounts }, absentStop, absentReadback, presentStop, presentReadback, controls }
}

export function writeNativeExchange(outputRoot: string) {
  const exchange = buildNativeExchange()
  const files: Record<string, unknown> = {
    'absent/stop.json': exchange.absentStop,
    'absent/attempt-readback.json': exchange.absentReadback,
    'present-insufficient/stop.json': exchange.presentStop,
    'present-insufficient/attempt-readback.json': exchange.presentReadback,
    'controls/missing-readback.json': exchange.controls.missingReadback,
    'controls/decision-mismatch.json': exchange.controls.decisionMismatch,
    'controls/packet-mismatch.json': exchange.controls.packetMismatch,
    'controls/invocation-mismatch.json': exchange.controls.invocationMismatch,
    'controls/waiting.json': exchange.waiting,
    'controls/report-accepted-without-successor-approval.json': exchange.acceptedReportOnly,
    'controls/exact-successor-admitted.json': exchange.exactAdmissionControl,
  }
  const hashes: Record<string, string> = {}
  for (const [relative, value] of Object.entries(files)) {
    const target = path.join(outputRoot, relative); mkdirSync(path.dirname(target), { recursive: true })
    const bytes = stable(value); writeFileSync(target, bytes); hashes[relative] = sha(bytes)
  }
  const manifest = {
    schema: 'who-decides.hacp-v04-native-stop-exchange.v1', hacpPin: HACP_PIN,
    producer: { repository: 'joefeser/who-decides', sourceBase: '57a115fadf102a49a53fa9fbc3b6efbcffd82eec' },
    expectedVerifierDiagnostics: {
      'absent': [], 'present-insufficient': [],
      'controls/missing-readback': ['STOP_READBACK_UNAVAILABLE'],
      'controls/decision-mismatch': ['STOP_DECISION_BASIS_MISMATCH'],
      'controls/packet-mismatch': ['STOP_PACKET_MISMATCH'],
      'controls/invocation-mismatch': ['STOP_ATTEMPT_MISMATCH'],
    },
    files: hashes,
    limitations: ['synthetic local evidence', 'no provider calls', 'no network callbacks', 'no real effects', 'no proof outside the admitted local store'],
  }
  const manifestBytes = stable(manifest); writeFileSync(path.join(outputRoot, 'manifest.json'), manifestBytes)
  return { ...manifest, manifestSha256: sha(manifestBytes) }
}

export function compareGenerated(outputRoot: string, committedRoot: string) {
  const generated = writeNativeExchange(outputRoot)
  for (const relative of [...Object.keys(generated.files), 'manifest.json']) {
    if (readFileSync(path.join(outputRoot, relative), 'utf8') !== readFileSync(path.join(committedRoot, relative), 'utf8')) throw new Error(`FIXTURE_DRIFT:${relative}`)
  }
  return generated
}
