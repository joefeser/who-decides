# Customer-local modernization PoC

Status: local setup accepted and M1/M2 stories closed. The portable migration pilot is in progress; automated end-to-end proof passed and human migration acceptance is pending. See [migration pilot](migration-pilot.md).

## Objective

Give humans and agents a durable, customer-held record of extracted evidence, unresolved findings, decisions, work progress, and verification. Prove local operation and restart recovery before connecting legacy migration work. Who-Decides supplies the small decision bridge for this experiment. WITS integration is deferred.

## Deployment contract

The first supported profile is one host, loopback browser access, local checkouts, local artifact directories, and separate SQLite files owned by Chopin and Who-Decides. TraceMap retains its existing scan outputs and index.sqlite. Applications communicate through supported interfaces and reference artifacts by identity and hash.

The acceptance run blocks outbound networking and removes GitHub/App/PAT and hosted-model credentials. Pre-stage dependencies, browser assets, tools, and fixtures before disconnecting. Capture both blocked attempts and successful traffic. Required paths must operate without attempted external calls; unavailable online actions must give explicit local feedback.

The first worker is deterministic and model-free. A local model is a later optional addition. A customer-approved hosted model would be a separately named connected profile. Customer artifacts, source, decisions, backups, and logs stay in customer custody. Public issues and docs contain synthetic or public fixture information only.

## Ownership

- Chopin owns local document/card state, local workspace access, authenticated human and machine identities, and revision-checked mutations.
- Who-Decides owns the operator decision and reliable delivery record. Retain human actor and machine delivery actor as distinct identities.
- TraceMap owns deterministic extraction, provenance, coverage, and explicit gaps.
- A small workflow integration initially housed in Who-Decides associates findings, decisions, artifacts, and worker checkpoints. It derives continuation from persisted records.
- Human approval records an authorized choice. Extraction findings retain their original evidence tier and uncertainty.

## Delivery order

### M0 — reconcile requirements

Record current behavior and planned changes in each repository. The owner's November 24 direction supersedes the earlier bridge-only exclusion of Chopin identity changes for this PoC. Keep historical receipts intact and add scoped supersession pointers. Existing local-owner candidate contracts retain their narrowly declared meaning.

### M1 — independent local foundations

Chopin gets an explicit local-only identity/workspace profile and a SQLite adapter behind existing interfaces. GitHub installation, repository-role, token renewal, repository tools, and publication assumptions need an inventory. Local workspace permissions replace those dependencies in this profile.

Preserve atomic document/decision commits, revision conflicts, idempotent operation IDs, writer exclusion, leases/fencing as applicable, and crash recovery. Define the supported single-host concurrency and backup/restore procedure. The PoC SQLite adapter is implemented and restart-tested; its 64 MiB checkpoint and runtime-version limits remain explicit.

Who-Decides uses its existing SQLite support, authenticated private reads, and local Chopin machine credentials. Use explicit profile selection so historical public demo behavior and the new private profile are accurately documented.

### M2 — first acceptance gate

With outbound networking blocked:

1. Start both applications with separate SQLite files and no GitHub or hosted-model credentials.
2. Authenticate a local operator and register a local checkout with a stable workspace identity.
3. Create a document and one decision card through supported interfaces.
4. Have the local worker read the card and submit a bounded request.
5. Have the human approve or reject it in Who-Decides.
6. Deliver the exact recorded answer to Chopin and read back the settled revision and actor records.
7. Restart both services and the worker. Recover the same decision and continuation state.
8. Inject a lost response and duplicate retry. Confirm one settlement and an honest unknown outcome until readback establishes delivery.
9. Change the reviewed revision and prove the stale answer is refused.
10. Deny unauthenticated state/artifact access, a wrong machine credential, and an out-of-workspace request.
11. Export and restore the local state and confirm the same evidence and decision references.

Record actual human acceptance separately from automated fixture checks. The gate passes when all observations have evidence, recovery succeeds, and the tested required paths have zero external dependency attempts. Keep failure reasons visible.

### M3 — migration flow after M2

The December 3 owner decision selects a portable public fixture for the first local proof. Use the migration notebook for one read/edit/save operation; keep public DNN Web Forms qualification as a separate follow-up. For that follow-up, select one public DNN Web Forms module. Qualify its pinned source, binaries, build, runtime, and license before treating it as the acceptance fixture. Use the existing TraceMap DNN corpus for known partial-analysis cases where useful.

Import a retained scan, project one finding into a card, attach a human review decision, execute one bounded transformation, and capture frontend/backend verification. Restart with a fresh worker and recover pending work. A changed input must flag affected evidence and decisions for reconsideration.

Retain TraceMap JSON, SQLite, Markdown, manifests, and logs as evidence artifacts. Create additional extraction work only for demonstrated gaps. Use existing workspace collection and migration evidence rather than duplicating them.

## Proof and implementation records

Each story records its branch, exact source revision, completed checks, remaining gaps, and next step. Scope each implementation PR to a completed story or reviewed slice. Update task status with evidence. New machine-readable derived receipts must bind generator and input hashes; public exports hash only privacy-projected inputs.

## Upstream maintenance

Chopin and Who-Decides branches start at fresh origin/dev in isolated worktrees. Favor provider interfaces and small changes that survive Chopin upstream merges. Keep existing GitHub/PostgreSQL implementations available for their supported profiles. Add local behavior and test it independently.

## Documentation reconciliation

- Chopin AUTH_MODE=local currently means GitHub device login. Use a distinct explicit profile name for offline behavior and document the difference.
- Chopin retains PostgreSQL and now has an explicitly selected SQLite adapter on the PoC branch.
- Who-Decides private-local evidence reads require operator authentication; the historical demo profile remains separate.
- Who-Decides local-owner continuation candidate authorizes a fixed model-free observation. Reuse suitable primitives without claiming that candidate already permits arbitrary worker execution.
- The earlier C3 identity exclusion is a historical scope decision. Add a scoped supersession note where the original record is located; the owner-supplied excerpt alone does not establish its file location.
- TraceMap's historical Base44 implementation-state header still says review pending while later issue receipts report delivery. Reconcile individual entries against linked PRs, while keeping downstream acceptance gaps explicit.
- Existing one-use grants, prior deployment receipts, and human sign-offs remain scoped to the work they actually covered.

Discuss any broader product-policy deletion or ambiguous historical ruling with the owner before removing it. Routine factual documentation corrections can follow verified implementation and PR evidence.

## Stories

- [x] [chopin #1 — [Local PoC M1] Add local identity, workspace access, and machine authentication](https://github.com/joefeser/chopin/issues/1)
- [x] [chopin #2 — [Local PoC M1] Implement durable SQLite storage with recovery contract tests](https://github.com/joefeser/chopin/issues/2)
- [x] [who-decides #42 — [Local PoC M1] Protect private evidence and deliver decisions with local Chopin credentials](https://github.com/joefeser/who-decides/issues/42)
- [x] [who-decides #43 — [Local PoC M2] Prove offline card decision and restart continuation end to end](https://github.com/joefeser/who-decides/issues/43)
- [ ] [who-decides #44 — [Local PoC M3] Connect findings, decisions, and resumable transformation work](https://github.com/joefeser/who-decides/issues/44)
- [ ] [tracemap #959 — Portable migration notebook pilot](https://github.com/joefeser/tracemap/issues/959)
- [ ] [tracemap #952 — [Local PoC M3 deferred] Qualify a public Web Forms fixture and retained evidence handoff](https://github.com/joefeser/tracemap/issues/952)
- [ ] [tracemap #953 — [Local PoC M0] Reconcile historical specs and current modernization evidence status](https://github.com/joefeser/tracemap/issues/953)

## Branch baseline

Planning branch `codex/local-modernization-poc` starts from `origin/dev` at `81391a51d499e22fa10bea2a0a224ee8f468fd55`. Implementation and bounded M1/M2 qualification are complete on the PoC branch; see [acceptance and limits](local-setup-acceptance.md). The linked tracker holds the shareable plan while this document is under development.


## Implementation checkpoint — November 24, 2026

Private evidence reads, loopback-only bridge transport, and a foreground local supervisor are implemented on this branch. The automated HTTP proof passed pending-decision restart, abrupt crash after a committed answer with its reply lost, exact-payload retry, worker restart, and stopped backup/restore with OS egress denied. The proof uses a synthetic operator, not human acceptance. See [setup and proof commands](private-local-setup.md). Migration stays deferred; lost-response recovery during initial intake is still a follow-up.


## November 30 human acceptance and next gate

Joe completed the fresh local browser walkthrough and reported completion. Readback confirmed an initial Approve, human reopen, and a second Approve, with separate confirmed delivery keys. Chopin retained the attributed previous answer; Who-Decides archived the first run and retained the second as current. Both applications were subsequently restarted against the same data directory; both saved receipt payloads were byte-equivalent before and after, and Chopin retained the same current/previous settlements. No new answer was submitted by the agent.

This closes the human-interaction uncertainty, not every item in M2. The OS-denied synthetic proof establishes backend egress enforcement. It does not by itself establish that every browser/backend path made zero external dependency attempts. Finish a bounded network-attempt audit before closing #43 or beginning #44/#952. Do not relabel the existing synthetic receipt as a human receipt. See [validation](private-local-validation.md).

Next audit requirements: observe both browser tabs and both backend processes during sign-in, card read, decision delivery, reopen observation and restart; test the observer with a deliberate identifiable denied probe; retain destinations/counts/outcomes without credentials or request bodies; distinguish expected probe attempts from application dependencies; bind any derived machine-readable receipt to exact generator and bounded-input hashes. Missing observer coverage remains unknown, not zero. Keep the lab outside collection scope.


## December 1 audit follow-up

See [the bounded network audit](private-local-network-audit.md) for the GitHub avatar defect, repair, repeated zero-external-destination observation, and explicit remaining acceptance gaps. Who-Decides #42 qualifies for closure; Chopin #1/#2 and M2 #43 remain open. No migration is authorized by these results.


## December 3 closeout

[Local setup acceptance](local-setup-acceptance.md) and its sanitized receipt supersede the remaining-check status above. Native socket/DNS observation, workspace denial checks and a real native COMMIT crash proof are complete for the bounded local profile. Browser infrastructure probes remain explicitly reported as blocked; no universal zero-attempt claim is made. The full paired recovery proof passes on the final implementation heads. Migration remains separate.

## Multi-card review sessions (`WD_BRIDGE_MULTI_CARD=1`)

By default, Who-Decides enforces one active run per tenant (`ACTIVE_RUN_EXISTS` HTTP `409` on a second bridge intake). For multi-decision operator workflows (such as reviewing 4–5 AppSignoff or modernization decision cards in one pass), opt into a single-link, single-passcode review session:

- Set `WD_BRIDGE_MULTI_CARD=1` (or `true`) on the Who-Decides server so one server on one loopback port with one `wd_operator_session` cookie can hold multiple active bridge cards concurrently.
- Optional cap: `WD_BRIDGE_MAX_ACTIVE_CARDS` defaults to `50` and is clamped to `1..200`. Exceeding the cap returns HTTP `409` (`BRIDGE_QUEUE_FULL`).
- Atomic deduplication: bridge cards are keyed by `sha256(JSON.stringify([documentId, questionId, revision]))`. Re-submitting an active card with the exact same coordination tuple returns HTTP `409` (`DUPLICATE_BRIDGE_CARD`).
- Native exclusivity is unchanged: a native fixture or AgentCore run cannot coexist with active bridge cards (`ACTIVE_RUN_EXISTS` / `BRIDGE_RUN_ACTIVE`).
- Per-card targeting & safety:
  - `GET /api/state?run=<runId>` inspects a specific active card (returning `404 RUN_NOT_FOUND` for unknown or archived IDs); omitting `?run=` selects the first `decision_required` card in queue order and returns `sessionCards` for the full queue.
  - `GET /api/artifacts/<name>?run=<runId>` scopes artifact reads to that active card and preserves `409 RUN_CHANGED` for stale/archived run IDs.
  - `POST /api/decision` targets `body.runId` (and `ConsoleEngine.submitDecision` fails closed with `RUN_ID_REQUIRED` whenever `expectedRunId` is omitted with more than one active card).
  - Reopening one confirmed card (`POST /api/bridge/reconcile`) archives only that card and inserts its reopened successor without touching sibling active cards.
  - `DELETE /api/state` (reset) continues to fail closed with `BRIDGE_OPS_UNRESOLVED` if any active card still has an unresolved outbox operation.
- Console UX: when `sessionCards.length > 1`, the console renders a dual-theme **Review session** card switcher with deep-linkable `?run=<runId>` URLs, per-card delivery status pills, and a **Next pending card →** button (never auto-selecting or auto-submitting an option).
