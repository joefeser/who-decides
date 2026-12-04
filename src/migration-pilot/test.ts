import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, statSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { importRetained, replacement, requiredArtifacts, sha256, unchanged } from './retained'
import { MigrationWorker } from './worker'

const baseline = `namespace MigrationNotebook;

// Deliberately volatile baseline: restarting loses the saved note.
public sealed class NoteStore
{
    private Note note = new("Public fixture: edit this note.");
    public Note Read() => note;
    public void Save(Note value) => note = value;
}
`
function fixture() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'wd-migration-test-')))
  const source = path.join(root, 'source'), scan = path.join(root, 'scan'), state = path.join(root, 'state')
  mkdirSync(source); mkdirSync(scan); mkdirSync(path.join(scan, 'logs'))
  writeFileSync(path.join(source, 'NoteStore.cs'), baseline)
  writeFileSync(path.join(source, 'Program.cs'), '// synthetic unit-test input\n')
  const git = (...args: string[]) => execFileSync('git', ['-C', source, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git('init'); git('add', '.'); git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'test baseline')
  const commitSha = git('rev-parse', 'HEAD')
  const fact = { factId: 'gap-1', factType: 'AnalysisGap', scanId: 'scan-1', commitSha, ruleId: 'test.gap.v1', evidenceTier: 'Tier4Unknown', evidence: { filePath: 'Program.cs', startLine: 1, extractorVersion: 'test/1' }, properties: { message: 'Synthetic test gap' } }
  for (const name of requiredArtifacts) writeFileSync(path.join(scan, name), 'synthetic unit-test artifact')
  writeFileSync(path.join(scan, 'scan-manifest.json'), JSON.stringify({ scanId: 'scan-1', commitSha, scannerVersion: 'test/1', buildStatus: 'Succeeded', analysisLevel: 'partial', knownGaps: ['test'] }))
  writeFileSync(path.join(scan, 'facts.ndjson'), JSON.stringify(fact) + '\n')
  const p = importRetained(source, scan, 'gap-1')
  const approval = { decisionId: 'test-decision', runId: 'test-run', proposalDigest: p.boundedInputSha256, decisionSha256: sha256('synthetic approval'), kind: 'synthetic-test' as const }
  return { root, source, scan, state, p, approval, fact }
}
function withFixture(fn: (f: ReturnType<typeof fixture>) => void) {
  const f = fixture(); try { fn(f) } finally { rmSync(f.root, { recursive: true, force: true }) }
}
test('retains gap, exact artifacts, generator and bounded input; does not promote evidence', () => withFixture(f => {
  assert.deepEqual(f.p.finding.fact, f.fact)
  assert.equal(f.p.finding.state, 'unresolved')
  assert.equal(f.p.artifacts.length, 5)
  assert.match(f.p.generatorSha256, /^[a-f0-9]{64}$/)
  assert.equal(unchanged(f.p), true)
}))
test('worker refuses unapproved transformation and wrong proposal decision', () => withFixture(f => {
  const w = new MigrationWorker(f.state)
  try { const id = w.import(f.p); assert.throws(() => w.apply(id), /HUMAN_DECISION_REQUIRED/); assert.throws(() => w.approve(id, { ...f.approval, proposalDigest: 'wrong' }), /DECISION_BINDING/); assert.equal(readFileSync(path.join(f.source, 'NoteStore.cs'), 'utf8'), baseline) } finally { w.close() }
}))
test('fresh worker resumes approval, writes once, and returns durable result on duplicate', () => withFixture(f => {
  let w = new MigrationWorker(f.state); const id = w.import(f.p); w.approve(id, f.approval); w.close()
  w = new MigrationWorker(f.state); const result = w.apply(id); w.close()
  const mtime = statSync(path.join(f.source, 'NoteStore.cs')).mtimeMs
  w = new MigrationWorker(f.state)
  try { assert.equal(w.apply(id).replayed, true); assert.deepEqual(w.read(id).receipt, result); assert.equal(statSync(path.join(f.source, 'NoteStore.cs')).mtimeMs, mtime); assert.deepEqual(readFileSync(path.join(f.source, 'NoteStore.cs')), replacement()); assert.equal(w.read(id).proposal.finding.fact.evidenceTier, 'Tier4Unknown') } finally { w.close() }
}))
test('crash after filesystem replacement recovers without repeating the mutation', () => withFixture(f => {
  let w = new MigrationWorker(f.state); const id = w.import(f.p); w.approve(id, f.approval); w.close()
  const workerModule = fileURLToPath(new URL('./worker.ts', import.meta.url))
  const child = `import { MigrationWorker } from ${JSON.stringify(workerModule)}; const w = new MigrationWorker(${JSON.stringify(f.state)}); w.apply(${JSON.stringify(id)}, {afterRename:()=>process.kill(process.pid,'SIGKILL')});`
  assert.throws(() => execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', child], { stdio: 'pipe' }))
  const mtime = statSync(path.join(f.source, 'NoteStore.cs')).mtimeMs
  w = new MigrationWorker(f.state)
  try { assert.equal(w.apply(id).recovered, true); assert.equal(statSync(path.join(f.source, 'NoteStore.cs')).mtimeMs, mtime) } finally { w.close() }
}))
for (const kind of ['source', 'artifact', 'untracked']) test(`${kind} change requires reconsideration and preserves approval`, () => withFixture(f => {
  const w = new MigrationWorker(f.state)
  try {
    const id = w.import(f.p); w.approve(id, f.approval)
    writeFileSync(kind === 'artifact' ? path.join(f.scan, 'report.md') : path.join(f.source, kind === 'source' ? 'Program.cs' : 'injected.cs'), 'changed')
    assert.equal(w.apply(id).state, 'reconsideration-required'); assert.deepEqual(w.read(id).approval, f.approval); assert.equal(readFileSync(path.join(f.source, 'NoteStore.cs'), 'utf8'), baseline)
  } finally { w.close() }
}))
test('missing artifact, symlink, foreign scan commit, and duplicate fact IDs are refused', () => withFixture(f => {
  const report = path.join(f.scan, 'report.md'); rmSync(report); assert.throws(() => importRetained(f.source, f.scan, 'gap-1'))
  symlinkSync(path.join(f.source, 'Program.cs'), report); assert.throws(() => importRetained(f.source, f.scan, 'gap-1'), /NON_REGULAR/)
  rmSync(report); writeFileSync(report, 'restored')
  writeFileSync(path.join(f.scan, 'facts.ndjson'), JSON.stringify(f.fact) + '\n' + JSON.stringify(f.fact)); assert.throws(() => importRetained(f.source, f.scan, 'gap-1'), /FACT_IDENTITY/)
  writeFileSync(path.join(f.scan, 'scan-manifest.json'), JSON.stringify({ commitSha: 'bad' })); assert.throws(() => importRetained(f.source, f.scan, 'gap-1'), /SCAN_SOURCE/)
}))
