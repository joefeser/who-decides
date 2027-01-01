# Portable migration pilot

Status (December 3, 2026): automated end-to-end proof passed. Human migration
acceptance is pending. This starts Who-Decides #44 after local setup #43 passed.
Joe selected a portable public fixture first; DNN/Windows/IIS qualification in
TraceMap #952 remains a separate open follow-up. Portable fixture acceptance is tracked in [TraceMap #959](https://github.com/joefeser/tracemap/issues/959).

## Fixture and boundary

TraceMap `samples/migration-notebook` at commit `201733e0` is an independently
authored Apache-2.0 .NET 10 web application. It has one browser form, a GET/PUT
controller, and one synthetic note. There are no external packages, credentials,
services or data. The baseline deliberately loses its saved note on restart.
The exact replacement in `fixtures/migration-pilot/NoteStore.cs` adds bounded
local JSON persistence. Only that file changes. This is a workflow proof, not a
legacy-framework conversion claim or a production persistence implementation.

The retained scan produced 139 facts, semantic analysis with a successful build,
and an explicit `RazorBindingTypeUnavailable` gap for the record-typed MVC action
parameter. We preserve the gap's fact ID, rule, tier, source span, extractor,
reason, scan ID and commit. Runtime success and human approval do not upgrade it.

## Ownership and flow

1. Pin a clean, standalone fixture Git root. Build and run the baseline.
2. Run TraceMap once. Retain `scan-manifest.json`, `facts.ndjson`, `index.sqlite`,
   `report.md` and `logs/analyzer.log` unchanged.
3. `migration-pilot.ts prepare` imports the scan, hashes all five artifacts and
   tracked input files, and binds the exact one-file replacement. The importer
   bounds input sizes, checks commit/fact identity, and rejects symlinks,
   unexpected untracked source and unsupported baseline content.
4. Create the document/card through Chopin's supported interfaces and intake the
   digest-bound request through Who-Decides. The plan contains the exact proposed
   replacement. The human answers through the existing authenticated UI.
5. `apply` reads the persisted decision and confirmed delivery through authenticated
   Who-Decides APIs, then checks the current Chopin settlement. Reject, missing,
   reopened, superseded or mismatched decisions cannot authorize this pilot.
6. The worker owns a separate `migration.sqlite`; it never writes application
   tables owned by Chopin, Who-Decides' console, or TraceMap. It retains the proposal,
   approval, action receipt and append-only state events.
7. A synchronous SQLite write slot fences local worker retries. The worker checks
   every input before an atomic file replacement. After a crash between replacement
   and checkpoint commit, the exact postimage is recognized and receipted without
   rewriting. Other changes yield `reconsideration-required`, preserving history.
8. The runtime proof builds with warnings as errors, drives a real browser's
   read/edit/save form, checks GET/PUT and invalid input, restarts only its own app,
   and checks both browser and backend again. Immutable local receipts report
   frontend, backend and restart observations separately.

The scripts never submit a human choice. The automated qualification used an
explicit `synthetic-test` run and normal authenticated APIs. It is not Joe's
approval. A fresh human run is prepared separately.

## Commands

Use the isolated PoC worktrees. Do not point these commands at the lab or a real
application. Pre-stage .NET 10, Node dependencies, Bun 1.4.5 and the Playwright CLI.
The startup supervisor blocks backend egress using the qualified macOS sandbox.
The notebook runtime proof also uses a loopback-only backend sandbox. This proof
does not repeat or expand the earlier browser native-network audit.

```sh
# Start from who-decides; use a fresh data directory and standalone fixture clone.
# Replace the placeholder paths:
LOCAL_PROOF_BUN=/absolute/path/to/bun node scripts/private-local-start.mjs \
  /absolute/poc/chopin /absolute/new-pilot-state /absolute/fixture

node --import tsx scripts/migration-pilot.ts prepare \
  /absolute/new-pilot-state /absolute/fixture /absolute/retained-scan GAP_FACT_ID
node --import tsx scripts/migration-pilot.ts status /absolute/new-pilot-state
# After the human answers and delivery is confirmed:
node --import tsx scripts/migration-pilot.ts apply /absolute/new-pilot-state

# Each proof output directory must be fresh. Port 18820 must be free.
node --import tsx scripts/migration-runtime-proof.ts \
  /absolute/fixture /absolute/new-runtime-receipt transformed PROPOSAL_DIGEST
npm run test:migration-pilot
```

The supervisor's optional fourth argument registers the fixture as `local/proof`
in a **new** directory. Existing registration files are retained; do not repurpose
an older walkthrough directory. Chopin is on 18798, Who-Decides on 13100; the
notebook proof uses 18820. Secrets stay in local mode-0600 files, never in reports.

## Recorded qualification

- Fixture and transformed builds: zero warnings/errors.
- Real retained scan: all five normal artifacts, 139 facts, explicit binding gap.
- Eight worker tests: unchanged fact provenance; no decision/no write; wrong
  digest refusal; fresh-worker resume and duplicate; SIGKILL after replacement;
  changed source/artifact/untracked input; missing/symlinked artifacts,
  duplicate fact ID and wrong scan commit.
- Full Who-Decides suite: 230 passed, zero failures/skips. TypeScript check passed.
- Real Chopin → Who-Decides → confirmed answer → one-file action passed.
- Restarted both PoC servers; a fresh driver returned the identical retained
  action receipt with `replayed: true`.
- Real browser + backend baseline: save succeeds, restart loses the note.
- Real browser + backend transformed: save succeeds, restart retains the note;
  invalid input returns 400 without changing the saved value.
- Human migration acceptance: pending. DNN qualification: not performed.

Local proof custody is `.tmp/migration-automated-20261203/` with its migration
SQLite, original decision binding, action receipts and `runtime-baseline-final` /
`runtime-transformed-final` logs and receipts. These are synthetic local artifacts,
not application tables. The separate human directory is
`.tmp/migration-human-20261203/`; no automatic approval is submitted there.

## Explicit limits

This is one fixed transformation, one local worker, and one public fixture. It
is not a general agent executor. No concurrent external source editor is supported
during application. Do not run external builds against unreviewed input. A reopened
card requires a fresh migration review packet in this version; prior history
remains. Initial intake with a lost reply stops for reconciliation instead of
blind retry. A crash before the file rename can leave a temporary file and requires
inspection. Power-loss durability of directory metadata, multi-host execution,
production authentication, DNN runtime, database schema migration, parameter
binding and general frontend conversion are outside this proof.

The local artifact custody is trusted; hashes establish identity and change
detection, not signatures or independent authenticity. Receipts bind generator
and bounded input hashes. Public summaries must project away private paths,
identities and credentials before hashing or sharing.
