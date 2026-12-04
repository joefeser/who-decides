/** Bounded public-fixture pilot. Static evidence is retained, never promoted by approval. */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const sha256 = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')
export const requiredArtifacts = ['scan-manifest.json', 'facts.ndjson', 'index.sqlite', 'report.md', 'logs/analyzer.log'] as const
const moduleDir = path.dirname(fileURLToPath(import.meta.url))
export const replacement = () => readFileSync(path.join(moduleDir, '../../fixtures/migration-pilot/NoteStore.cs'))
export function generatorHash(): string {
  return sha256(Buffer.concat(['retained.ts', 'worker.ts'].map(name => readFileSync(path.join(moduleDir, name)))))
}
export function canonicalDirectory(root: string): string {
  const resolved = path.resolve(root)
  if (realpathSync(resolved) !== resolved || !lstatSync(resolved).isDirectory()) throw Error('NON_CANONICAL_DIRECTORY')
  return resolved
}
export function boundedFile(root: string, name: string, limit = 16 * 1024 * 1024): Buffer {
  if (!name || path.isAbsolute(name) || name.split(/[\\/]/).some(s => s === '..' || s === '.' || s === '')) throw Error('UNSAFE_ARTIFACT_PATH')
  const file = path.join(root, name)
  if (realpathSync(file) !== file || !lstatSync(file).isFile()) throw Error('NON_REGULAR_ARTIFACT')
  if (lstatSync(file).size > limit) throw Error('ARTIFACT_BUDGET_EXCEEDED')
  return readFileSync(file)
}
const git = (root: string, args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 }).trim()
export function sourceIdentity(root: string) {
  canonicalDirectory(root)
  if (git(root, ['rev-parse', '--show-toplevel']) !== root) throw Error('REQUIRES_FIXTURE_GIT_ROOT')
  const names = git(root, ['ls-files', '-z']).split('\0').filter(Boolean).sort()
  if (!names.length || names.length > 32) throw Error('SOURCE_FILE_BUDGET')
  const untracked = git(root, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean)
  if (untracked.some(name => !name.startsWith('bin/') && !name.startsWith('obj/') && name !== 'NoteStore.cs.migration-pending')) throw Error('UNTRACKED_SOURCE')
  const files = names.map(name => ({ name, sha256: sha256(boundedFile(root, name, 128 * 1024)) }))
  return { commitSha: git(root, ['rev-parse', 'HEAD']), files }
}
export type Proposal = ReturnType<typeof importRetained>
export function importRetained(sourceRoot: string, scanRoot: string, factId: string) {
  sourceRoot = canonicalDirectory(sourceRoot); scanRoot = canonicalDirectory(scanRoot)
  const artifacts = requiredArtifacts.map(name => ({ name, sha256: sha256(boundedFile(scanRoot, name, name === 'index.sqlite' ? 64 * 1024 * 1024 : undefined)) }))
  const manifest = JSON.parse(boundedFile(scanRoot, 'scan-manifest.json').toString())
  const source = sourceIdentity(sourceRoot)
  if (git(sourceRoot, ['status', '--porcelain', '--untracked-files=no'])) throw Error('SOURCE_NOT_CLEAN')
  if (manifest.commitSha !== source.commitSha || !manifest.scanId || !manifest.scannerVersion) throw Error('SCAN_SOURCE_MISMATCH')
  const facts = boundedFile(scanRoot, 'facts.ndjson').toString().trim().split('\n').map(line => JSON.parse(line))
  if (facts.length > 10000 || new Set(facts.map(f => f.factId)).size !== facts.length) throw Error('FACT_IDENTITY_INVALID')
  const fact = facts.find(f => f.factId === factId)
  if (!fact || fact.factType !== 'AnalysisGap' || !fact.ruleId || !fact.evidenceTier || !fact.evidence?.extractorVersion
      || fact.scanId !== manifest.scanId || fact.commitSha !== source.commitSha) throw Error('GAP_PROVENANCE_REQUIRED')
  const target = source.files.find(f => f.name === 'NoteStore.cs')
  if (!target) throw Error('FIXTURE_TARGET_MISSING')
  if (target.sha256 !== 'c4df853a65cf99f690894c2f291d095ee0d2e27a94d5dc912ad0280dc70a6213') throw Error('UNSUPPORTED_FIXTURE_BASELINE')
  // This pilot has exactly one transformation; no caller-supplied executable or destination.
  const input = { schema: 'migration-pilot.proposal.v1', source, artifacts,
    scan: { scanId: manifest.scanId, commitSha: manifest.commitSha, scannerVersion: manifest.scannerVersion, analysisLevel: manifest.analysisLevel, buildStatus: manifest.buildStatus, knownGaps: manifest.knownGaps },
    finding: { state: 'unresolved', reason: fact.properties?.limitations ?? fact.properties?.message ?? 'Scanner gap retained', fact },
    action: { kind: 'persist-single-note', file: 'NoteStore.cs', beforeSha256: target.sha256, afterSha256: sha256(replacement()) },
    limitations: ['Portable synthetic fixture, not DNN qualification', 'Human choice does not resolve static binding gaps', 'Single local worker; no arbitrary commands or multi-host execution'] }
  return { ...input, generatorSha256: generatorHash(), boundedInputSha256: sha256(JSON.stringify(input)), sourceRoot, scanRoot }
}
export function unchanged(p: Proposal, allowApplied = false): boolean {
  try {
    const source = sourceIdentity(p.sourceRoot)
    const expected = p.source.files.map(f => f.name === p.action.file && allowApplied ? { ...f, sha256: p.action.afterSha256 } : f)
    return source.commitSha === p.source.commitSha && JSON.stringify(source.files) === JSON.stringify(expected)
      && p.artifacts.every(a => sha256(boundedFile(p.scanRoot, a.name, a.name === 'index.sqlite' ? 64 * 1024 * 1024 : undefined)) === a.sha256)
      && sha256(replacement()) === p.action.afterSha256 && generatorHash() === p.generatorSha256
  } catch { return false }
}
