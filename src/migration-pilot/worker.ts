import Database from 'better-sqlite3'
import { mkdirSync, openSync, closeSync, writeFileSync, fsyncSync, renameSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import { generatorHash, replacement, sha256, unchanged, type Proposal } from './retained'

/** Own database, never another application's tables. Caller obtains approval via authenticated APIs. */
export class MigrationWorker {
  private db: Database.Database
  constructor(directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    this.db = new Database(path.join(directory, 'migration.sqlite'))
    this.db.pragma('journal_mode = WAL')
    this.db.exec(`CREATE TABLE IF NOT EXISTS migrations (
      id TEXT PRIMARY KEY, proposal TEXT NOT NULL, state TEXT NOT NULL,
      approval TEXT, receipt TEXT);
      CREATE TABLE IF NOT EXISTS events (ordinal INTEGER PRIMARY KEY, id TEXT NOT NULL, event TEXT NOT NULL);`)
  }
  import(p: Proposal): string {
    if (!unchanged(p)) throw Error('INPUT_CHANGED')
    const id = p.boundedInputSha256
    this.db.prepare("INSERT INTO migrations (id,proposal,state) VALUES (?,?,'awaiting-approval') ON CONFLICT(id) DO NOTHING").run(id, JSON.stringify(p))
    const stored = this.read(id)
    if (JSON.stringify(stored.proposal) !== JSON.stringify(p)) throw Error('IMPORT_ID_CONFLICT')
    return id
  }
  read(id: string) {
    const row = this.db.prepare('SELECT * FROM migrations WHERE id=?').get(id) as { proposal: string, state: string, approval: string | null, receipt: string | null } | undefined
    if (!row) throw Error('MIGRATION_UNKNOWN')
    return { id, proposal: JSON.parse(row.proposal) as Proposal, state: row.state, approval: row.approval ? JSON.parse(row.approval) : null, receipt: row.receipt ? JSON.parse(row.receipt) : null }
  }
  private event(id: string, state: string, reason: string) {
    this.db.prepare('INSERT INTO events (id,event) VALUES (?,?)').run(id, JSON.stringify({ state, reason }))
    this.db.prepare('UPDATE migrations SET state=? WHERE id=?').run(state, id)
  }
  /** A receipt is evidence of a decision, not a scanner fact or execution success. */
  approve(id: string, decision: { decisionId: string, runId: string, proposalDigest: string, decisionSha256: string, kind: 'human' | 'synthetic-test' }) {
    const current = this.read(id)
    if (!unchanged(current.proposal) && !(current.approval && unchanged(current.proposal, true))) { this.event(id, 'reconsideration-required', 'source-or-artifact-changed'); throw Error('INPUT_CHANGED') }
    if (decision.proposalDigest !== id || !/^[a-f0-9]{64}$/.test(decision.decisionSha256) || !decision.decisionId || !decision.runId) throw Error('DECISION_BINDING_INVALID')
    if (current.approval) {
      if (JSON.stringify(current.approval) !== JSON.stringify(decision)) throw Error('DECISION_CONFLICT')
      return
    }
    if (current.state !== 'awaiting-approval') throw Error('DECISION_STATE_INVALID')
    this.db.transaction(() => {
      this.db.prepare('UPDATE migrations SET approval=? WHERE id=?').run(JSON.stringify(decision), id)
      this.event(id, 'approved', 'exact-proposal-decision-retained')
    }).immediate()
  }
  apply(id: string, test?: { afterRename?: () => void }) {
    // One synchronous SQLite write slot also fences competing local workers during the file operation.
    return this.db.transaction(() => {
      const current = this.read(id), p = current.proposal
      if (!current.approval) throw Error('HUMAN_DECISION_REQUIRED')
      if (!['approved', 'applied', 'verified'].includes(current.state)) throw Error('MIGRATION_STATE_INVALID')
      if (unchanged(p, true)) {
        if (current.receipt) return { ...current.receipt, replayed: true }
        return this.finish(id, p, current.approval, true)
      }
      if (!unchanged(p)) {
        this.event(id, 'reconsideration-required', 'source-or-artifact-changed')
        return { state: 'reconsideration-required', reason: 'source-or-artifact-changed' }
      }
      if (current.state !== 'approved') throw Error('APPLIED_RESULT_DISAPPEARED')
      const target = path.join(p.sourceRoot, p.action.file)
      const temporary = target + '.migration-pending'
      const fd = openSync(temporary, 'wx', 0o600)
      try { writeFileSync(fd, replacement()); fsyncSync(fd) } finally { closeSync(fd) }
      // Check once more before replacement; no other source writer is supported during this bounded pilot.
      if (!unchanged(p)) { unlinkSync(temporary); throw Error('INPUT_CHANGED') }
      renameSync(temporary, target)
      test?.afterRename?.()
      return this.finish(id, p, current.approval, false)
    }).immediate()
  }
  private finish(id: string, p: Proposal, approval: unknown, recovered: boolean) {
    const input = { proposalDigest: id, action: p.action, approval, resultSha256: p.action.afterSha256, recovered }
    const receipt = { schema: 'migration-pilot.action-receipt.v1', generatorSha256: generatorHash(), boundedInputSha256: sha256(JSON.stringify(input)), ...input, state: 'applied', reason: 'exact-replacement-present; runtime-verification-separate' }
    this.db.prepare('UPDATE migrations SET receipt=? WHERE id=?').run(JSON.stringify(receipt), id)
    this.event(id, 'applied', recovered ? 'recovered-exact-result-without-rewriting' : 'exact-replacement-written')
    return receipt
  }
  events(id: string) { return this.db.prepare('SELECT event FROM events WHERE id=? ORDER BY ordinal').all(id) }
  close() { this.db.close() }
}
