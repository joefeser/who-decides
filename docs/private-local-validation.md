# Local setup validation — 2026-11-24

The synthetic local flow passed on macOS with external networking denied by the OS. This is a local setup/recovery result, not human acceptance or migration qualification.

Implementation commits:

- [Chopin 6cb9a192](https://github.com/joefeser/chopin/commit/6cb9a192237390315ae2b0182cd2e781a1b56d19)
- [Who-Decides 54ae249](https://github.com/joefeser/who-decides/commit/54ae249301a0a4212ae8ae619a9e1210c267f2d2)

Both tracked diffs were empty during the final proof. Bun 1.4.5, Node 24.22.1, staged dependencies, and production web assets were used. No GitHub or model credential was supplied to either process. A non-loopback TCP probe returned EPERM.

## Observed results

- Normal HTTP local human sign-in and distinct machine credentials; wrong machine credentials and foreign workspace access refused.
- Private state/artifact reads require operator authentication.
- MCP document creation, idempotent decision request, stale answer refusal.
- Both applications restarted with a pending decision; encrypted sessions and the request survived.
- Approval committed in Chopin while its response was deliberately dropped. Both applications were then killed with SIGKILL. After normal lease expiry, the exact persisted request recovered the original settlement.
- Two wire attempts produced one approval settlement; a duplicate resume caused no third dispatch for that decision.
- A second, independent rejection settled with the rejected option preserved. Total: three wire attempts, two independent decisions.
- A fresh worker process observed the settled card.
- Both apps stopped, databases copied, and restored apps returned the same settlement and confirmed outbox state.
- Browser automation rendered the local sign-in screens. No actual human acceptance is claimed.

The private proof receipt records the generator SHA-256 `488a309e3c14a3d5f4e6cd676bb25d5f46ea8a44920ae265566bc31d8b27d14a` and synthetic bounded input SHA-256 `7c15bef316f60d561c6704c33f6487f71ed206e089b94689228f50add50a99ad`. It contains no customer input. Runtime credentials and raw logs remain untracked.

## Test results and limits

- Who-Decides default suite: 194 passed, no failures. Type checking and production build passed.
- Chopin focused auth, MCP, SQLite/shared storage, memory, and visual-admission suite: 692 passed, no failures. Workspace type checks, web build, and repository CI checks passed. CI still reports existing lint/design baseline warnings.
- The wider Chopin server/packages/web run reported 9,309 passed, 8 skipped, and 2 failures. One was an incorrect new test assertion, corrected and included in the passing focused rerun. The other needs the unavailable host `flock` executable. This wider run was not rerun in full after that correction and is not a green full-suite result.
- The all-repository run also encountered connector/install fixture failures, missing `wget`/`flock`, path canonicalization differences and timeouts; it was stopped. PostgreSQL tests were not qualified against a live database.
- Crash after remote commit is covered; a precisely injected crash inside SQLite COMMIT is not separately demonstrated.
- SQLite is a 64 MiB, runtime-version-bound checkpoint adapter for a small single-host workspace. Large-site throughput, schema/runtime migration, and rolling upgrades remain unqualified.
- Worker recovery after a received/persisted run ID is covered. Lost intake response before the worker saves that ID remains a distinct recovery gap.
- No migration, employer scan, model execution, or hosted deployment occurred. Stories stay open for acceptance review; actual human sign-off remains pending.

Use [the setup runbook](private-local-setup.md) to start the pair and repeat the proof. The supervisor runs in the foreground and stops its own children on exit.


## November 29 dev integration

The PoC integrates Who-Decides dev `57a115fadf102a49a53fa9fbc3b6efbcffd82eec` and Chopin dev `fb0367bda4f5d8d4291584bdb68ff1ffcc5dbb8a`. The reopen comparison now consumes upstream's confirmed `decision.settled` receipt, checks both decision IDs/statuses and duplicated actor/time fields, converts integer seconds to the snapshot's ISO timestamp, and compares unique option sets. Legacy receipt shapes refuse explicitly. The snapshot reader supplies the transport's wire-state argument. Transport confirmation, retry classification, and outbox claim/owner protections remain unchanged from dev.

Validation on the integrated trees:

- Who-Decides: 222 default tests passed; type check and production build passed. The final expanded reopen assertions passed in the 20-test bridge lane.
- Disposable PostgreSQL 16: 54 tests passed; the task-owned container was removed. No lab database was used.
- Hermetic upstream handler plus production Who-Decides transport: confirmed first answer, confirmed exact replay, refused conflicting key/payload, refused a fresh answer against an already-settled card.
- Paired production local proof: pending restart, lost-response SIGKILL recovery, exact retry, browser-protocol reopen, one fresh unanswered cycle, restart of that cycle, confirmed re-answer, independent rejection, worker restart, and stopped backup/restore passed with OS egress denied. Four answer wire attempts yielded three settlements; duplicate resume produced no new dispatch.
- Reopen is exercised by a synthetic authenticated browser-protocol client. This is not a new human acceptance signature. Existing walkthrough state remains untouched.
- Chopin broad all-repository tests encountered missing `wget`/`flock` and connector environment failures; that run was stopped and is not a green full-suite result. The subsequent server run completed with 5,656 passes, eight skips, and one missing-`flock` failure in `launch-handoff.test.ts`; all workspace type checks and the web build passed. `wget` and `flock` were then installed with owner approval for a broader rerun.

No migration flow, hosted deployment, model call, or lab change is included. Private proof receipts remain under ignored `.tmp/private-local-proof-*`, with generator/input hashes and exact source identities.

The clean committed-head proof used Chopin `9a15989a3a123533855cde6133d9267e62cbbddf` and Who-Decides `8f38c046af8eaeb733cba04d974c30a4329d605b`. Both source diffs were empty. Receipt generator SHA-256: `1234926f95c0557736dc7bcf273e3aa5ea9ed00f72392f26f90df8afac36e9ea`; synthetic bounded input SHA-256: `6b40347beb8d90d59da0acf6ddb730214995e36a68971b17aaa1d19172f7bc21`. The receipt is in ignored `.tmp/private-local-proof-s7PMOq/result.json`.

A read-only SQLite backup of the prior human walkthrough checkpoint opened and passed health checks with the integrated Chopin adapter. The original database was not modified. Old Who-Decides receipt shapes are retained for history but are not silently translated into upstream confirmations; create a fresh synthetic request for the new walkthrough. This proof does not qualify resending an outstanding pre-integration wire payload.

For macOS validation, put pinned Bun 1.4.5 and Homebrew tools on PATH and use `TMPDIR=/private/tmp bun test` in Chopin. The default `/var/folders/...` alias causes connector fixture comparisons against canonical `/private/var/...` paths to fail. The affected service-manager lane passed all 19 tests with the canonical directory, without changing product code. The prerequisites are `wget` and `flock`; the local restart proof itself does not require them.

The canonical-directory run still exposes two existing connector fixture problems. An isolated dev-tree reproduction of `status.test.ts` yields 14 passes/one failure: the reused-PID fixture is reported running. The isolated dev `checkouts.test.ts` yields four passes/five failures: the fixture creates both `org/other` and `Org/Other`, which collide on this case-insensitive filesystem (`remote origin already exists`). These source files are unchanged between dev and the PoC. They are recorded as baseline failures, not silently suppressed or treated as passing.

Final broad Chopin run (pinned Bun, installed prerequisites, canonical TMPDIR): **9,985 passed, 43 skipped, six failed**, 10,034 tests across 1,095 files. All six are the dev-reproduced connector fixtures above. The prior server `launch-handoff` failure passes with `flock` installed. This is not an all-green full suite. Who-Decides final default rerun remains **222 passed, zero failed**; the PostgreSQL run remains **54 passed**. Chopin workspace types, Who-Decides types, and both production web builds passed. Formatter/linter execution reported 139 existing warnings and zero errors; unrelated formatting churn was reverted.


## November 30 human walkthrough and retained-state restart

Owner report: completed the fresh local browser answer/reopen/re-answer walkthrough. Agent readback confirmed Approve at 17:16:58 UTC and a second Approve at 17:17:57 UTC on the same card, with the earlier settlement retained as `previous`. Who-Decides retained two distinct confirmed operation keys, archived the original run, and kept the reopened run current. Chopin attributes delivery to `bridge`; this does not replace the operator-session attribution retained by Who-Decides.

After the owner's report, both PoC servers were gracefully restarted against `.tmp/private-local-20261130`. A read-only comparison of ordered outbox run/key/status/result records before and after matched exactly. The supported Chopin snapshot returned the same current and previous settlements. These observations qualify the human flow and subsequent retained-state restart, not an additional human choice or migration authorization. Original and new walkthrough databases remain separate; the lab was untouched.

The script's `humanAcceptance: pending` output is a deliberate static reminder to record owner observations separately. This section is that separate record. Complete network-attempt observation is still outstanding under #43; neither a lack of errors in application logs nor OS egress denial proves zero attempted external dependencies.


## December 1 audit follow-up

See [the bounded network audit](private-local-network-audit.md) for the GitHub avatar defect, repair, repeated zero-external-destination observation, and explicit remaining acceptance gaps. Who-Decides #42 qualifies for closure; Chopin #1/#2 and M2 #43 remain open. No migration is authorized by these results.


## December 3 closeout

[Local setup acceptance](local-setup-acceptance.md) and its sanitized receipt supersede the remaining-check status above. Native socket/DNS observation, workspace denial checks and a real native COMMIT crash proof are complete for the bounded local profile. Browser infrastructure probes remain explicitly reported as blocked; no universal zero-attempt claim is made. The full paired recovery proof passes on the final implementation heads. Migration remains separate.
