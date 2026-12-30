/** Local pilot driver. Uses authenticated app APIs; never writes either app's tables. */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { MigrationWorker } from '../src/migration-pilot/worker'
import { importRetained, replacement, sha256 } from '../src/migration-pilot/retained'

const [mode, directory, source, scan, factId, operatorKind = 'human'] = process.argv.slice(2)
assert.ok(['prepare', 'status', 'apply'].includes(mode) && directory, 'prepare <data-dir> <source> <scan> <gap-fact-id> [human|synthetic-test]; status|apply <data-dir>')
assert.ok(['human', 'synthetic-test'].includes(operatorKind))
const dir = path.resolve(directory), file = path.join(dir, 'migration.json')
const secrets = JSON.parse(readFileSync(path.join(dir, 'secrets.json'), 'utf8'))
const worker = new MigrationWorker(path.join(dir, 'migration'))
const c = 'http://127.0.0.1:18798', w = 'http://127.0.0.1:13100'
const save = (value: Record<string, unknown>) => {
  const { generatorSha256: _generator, boundedInputSha256: _input, ...record } = value
  writeFileSync(file, JSON.stringify({ ...record, generatorSha256: sha256(readFileSync(new URL(import.meta.url))), boundedInputSha256: sha256(JSON.stringify(record)) }, null, 2) + '\n', { mode: 0o600 })
}
async function json(url: string, init?: RequestInit) {
  const response = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(15000) })
  assert.ok(response.ok, `HTTP ${response.status}: ${new URL(url).pathname}`)
  return response.json()
}
async function mcp(name: string, args: unknown) {
  const body = await json(c + '/mcp', { method: 'POST', headers: { authorization: `Bearer ${secrets.machine}`, origin: c, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })
  assert.ok(!body.error && !body.result?.isError, 'Chopin refused request')
  return body.result.structuredContent
}
try {
  let record = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined
  if (mode === 'prepare') {
    assert.ok(source && scan && factId)
    const proposal = importRetained(path.resolve(source), path.resolve(scan), factId)
    const proposalId = worker.import(proposal)
    if (!record) {
      const id = () => '01' + randomBytes(12).toString('hex').toUpperCase()
      record = { proposalId, operatorKind, requestId: id(), options: [{ id: id(), label: 'Approve fixture persistence' }, { id: id(), label: 'Reject; leave unchanged' }] }
      save(record)
    }
    assert.equal(record.proposalId, proposalId, 'Use a fresh pilot directory for a different source/proposal')
    if (!record.documentId) {
      const result = await mcp('create_document', { idempotencyKey: 'migration-' + record.requestId, repository: 'local/proof', baseBranch: 'fixture', baseCommit: proposal.source.commitSha,
        title: 'Portable migration: preserve a saved note across restart',
        plan: `# Public notebook migration\n\nProposal: ${proposalId}\n\nReplace only NoteStore.cs. Keep the controller and browser unchanged. Read/edit/save must work, and the saved value must survive restart. Single process, synthetic data, local file persistence only.\n\nRetained scan: ${proposal.scan.scanId}. Gap: ${factId}; ${proposal.finding.reason}. Human approval does not resolve this gap.\n\n## Exact proposed replacement\n\n\`\`\`csharp\n${replacement().toString()}\n\`\`\`\n`,
        brief: { goal: 'Prove one local migration with evidence and recovery', constraints: ['Synthetic fixture only', 'Preserve scanner gap', 'No lab access'], settledDecisions: [], openQuestions: [], repositoryFindings: [] } })
      record.documentId = result.id; save(record)
    }
    if (!record.envelope) {
      const request = { documentId: record.documentId, requestId: record.requestId, question: 'Approve the exact NoteStore.cs replacement in this card’s plan? Static gaps stay unresolved.', options: record.options }
      const card = await json(c + '/api/offline/decisions', { method: 'POST', headers: { authorization: `Bearer ${secrets.machine}`, origin: c }, body: JSON.stringify(request) })
      record.envelope = { schema: 'who-decides.decision-request.v0', sourceSystem: 'chopin', question: request.question, options: request.options,
        coordination: { documentId: record.documentId, questionId: card.id, revision: card.revision }, contextRefs: [`chopin:document:${record.documentId}`, `migration:proposal:${proposalId}`, `tracemap:fact:${factId}`], digests: [{ algorithm: 'sha256', value: proposalId, of: 'migration-proposal' }] }
      save(record)
    }
    if (!record.runId) {
      assert.ok(!record.intakeAttempted, 'Intake outcome unknown: reconcile the existing request; do not blindly retry')
      record.intakeAttempted = true; save(record)
      const run = await json(w + '/api/external/decisions', { method: 'POST', headers: { authorization: `Bearer ${secrets.intake}`, 'content-type': 'application/json' }, body: JSON.stringify(record.envelope) })
      record.runId = run.runId; save(record)
    }
  }
  assert.ok(record?.runId, 'Prepare the pilot first')
  if (mode === 'apply') {
    const login = await fetch(w + '/api/operator/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ passcode: secrets.operator }) })
    assert.equal(login.status, 200)
    const cookie = login.headers.get('set-cookie')!.split(';')[0]
    const state = await json(w + '/api/state', { headers: { cookie } })
    assert.equal(state.runId, record.runId)
    assert.ok(state.outbox.length === 1 && state.outbox[0].status === 'confirmed', 'Decision is not confirmed; no transformation')
    const decision = await json(w + `/api/artifacts/bridge-decision?run=${record.runId}`, { headers: { cookie } })
    const envelope = await json(w + `/api/artifacts/decision-request?run=${record.runId}`, { headers: { cookie } })
    assert.deepEqual(envelope, record.envelope)
    assert.equal(decision.runId, record.runId)
    assert.equal(decision.choice, record.options[0].id, 'Human rejected the proposal; no transformation')
    assert.deepEqual(decision.evidence.digests, record.envelope.digests)
    const snapshot = await mcp('read_coordination_snapshot', { id: record.documentId })
    const card = snapshot.decisions.find((d: { id: string }) => d.id === record.envelope.coordination.questionId)
    assert.equal(card?.status, 'answered', 'Reopened or missing card: reconsideration required')
    assert.deepEqual(card.settled.choices, [decision.choice], 'Current settlement differs: reconsideration required')
    assert.equal(card.previous, undefined, 'A reopened cycle needs a new migration review packet')
    const delivered = state.outbox[0].result.result
    assert.equal(delivered.decisionId, record.envelope.coordination.questionId)
    assert.equal(card.settled.by, delivered.resolver)
    assert.equal(card.settled.at, new Date(delivered.committedAt * 1000).toISOString())
    assert.equal(card.questions[0].question, record.envelope.question)
    worker.approve(record.proposalId, { decisionId: decision.decisionId, runId: record.runId, proposalDigest: record.proposalId, decisionSha256: sha256(JSON.stringify(decision)), kind: record.operatorKind })
    console.log(JSON.stringify(worker.apply(record.proposalId), null, 2))
  } else {
    const current = worker.read(record.proposalId)
    console.log(JSON.stringify({ proposalId: record.proposalId, documentId: record.documentId, runId: record.runId, state: current.state, findingState: current.proposal.finding.state, operatorKind: record.operatorKind }, null, 2))
  }
} finally { worker.close() }
