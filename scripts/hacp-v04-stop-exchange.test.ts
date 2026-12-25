import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { buildNativeExchange, compareGenerated } from './hacp-v04-stop-exchange-lib'

test('native attempt states keep waiting, report acceptance, admission, and refusal distinct', () => {
  const exchange = buildNativeExchange()
  assert.deepEqual(exchange.waiting, {
    disposition: 'waiting', reportAcceptance: 'pending', attemptMade: false,
    stopEmitted: false, acceptedClaims: 0, admittedStarts: 0,
  })
  assert.deepEqual(exchange.acceptedReportOnly, { ...exchange.waiting, reportAcceptance: 'accepted' })
  assert.deepEqual(exchange.exactAdmissionControl.counts, {
    decisionRecords: 1, acceptedClaims: 1, admittedStarts: 1, observedResults: 1,
  })
  assert.deepEqual(exchange.absentReadback.nativeEvidence.counts, {
    decisionRecords: 0, acceptedClaims: 0, admittedStarts: 0, observedResults: 0,
  })
  assert.deepEqual(exchange.absentReadback.nativeEvidence.result, {
    ok: false, stop: 'MISSING_AUTHORITY', detail: 'missing successor approval',
  })
  assert.equal((exchange.absentStop.decisionBasis as { kind: string }).kind, 'absent')
  assert.equal(exchange.absentStop.successorWorkBegan, false)
})

test('present-basis refusal retains the actual insufficient decision and no start', () => {
  const exchange = buildNativeExchange()
  assert.equal(exchange.presentReadback.decisionReadback.kind, 'present')
  assert.equal(exchange.presentReadback.decisionReadback.decision.decisionId, 'wd-v04-stop-decision-001')
  assert.equal(exchange.presentReadback.nativeEvidence.approvedSuccessor, 'wd-successor-approved')
  assert.equal(exchange.presentReadback.nativeEvidence.attemptedSuccessor, 'wd-attempt-wrong-successor')
  assert.deepEqual(exchange.presentReadback.nativeEvidence.result, {
    ok: false, stop: 'SCOPE_CONFLICT', detail: 'present approval does not bind the attempted successor',
  })
  assert.equal(exchange.presentReadback.nativeEvidence.counts.acceptedClaims, 0)
  assert.equal(exchange.presentReadback.nativeEvidence.counts.admittedStarts, 0)
  assert.equal(exchange.presentReadback.nativeEvidence.counts.observedResults, 0)
  assert.equal((exchange.presentStop.decisionBasis as { kind: string }).kind, 'present')
  assert.equal(exchange.presentStop.successorWorkBegan, false)
})

test('one-variable controls preserve the baseline stop and change only readback context', () => {
  const exchange = buildNativeExchange()
  assert.equal('decisionReadback' in exchange.controls.missingReadback, false)
  assert.equal(exchange.controls.decisionMismatch.packet.digest.value, exchange.absentReadback.packet.digest.value)
  assert.equal(exchange.controls.decisionMismatch.successorInvocationId, exchange.absentReadback.successorInvocationId)
  assert.notEqual(exchange.controls.packetMismatch.packet.digest.value, exchange.absentReadback.packet.digest.value)
  assert.equal(exchange.controls.packetMismatch.successorInvocationId, exchange.absentReadback.successorInvocationId)
  assert.equal(exchange.controls.invocationMismatch.packet.digest.value, exchange.absentReadback.packet.digest.value)
  assert.notEqual(exchange.controls.invocationMismatch.successorInvocationId, exchange.absentReadback.successorInvocationId)
})

test('committed exchange bytes regenerate exactly', () => {
  const output = mkdtempSync(path.join(tmpdir(), 'wd-v04-regenerate-'))
  try {
    const result = compareGenerated(output, path.resolve('docs/contracts/hacp-v04-stop-exchange/fixtures'))
    assert.equal(Object.keys(result.files).length, 11)
  } finally { rmSync(output, { recursive: true }) }
})

test('WITS-to-Who-Decides consumer receipt pins every synthetic source byte', () => {
  const root = path.resolve('docs/contracts/hacp-v04-stop-exchange/consumer/wits')
  const receipt = JSON.parse(readFileSync(path.join(root, 'who-decides-consumer-receipt.json'), 'utf8'))
  assert.equal(receipt.producer.commit, 'cbea2b4029e996d7d8c48c83317f59602474440b')
  assert.equal(receipt.verifier.commit, 'fceeb6c67503d0a16f77ccb65bb24db8eaefb9f5')
  assert.deepEqual(receipt.results, [
    { direction: 'wits_to_who_decides', case: 'absent', diagnostics: [] },
    { direction: 'wits_to_who_decides', case: 'present', diagnostics: [] },
  ])
  for (const [file, expected] of Object.entries(receipt.files)) {
    const actual = createHash('sha256').update(readFileSync(path.join(root, file))).digest('hex')
    assert.equal(actual, expected, file)
  }
  assert.deepEqual(receipt.claims, {
    syntheticLocal: true, externalEffectsExercised: false, providerCalls: 0,
    published: false, issue52Closed: false,
  })
})
