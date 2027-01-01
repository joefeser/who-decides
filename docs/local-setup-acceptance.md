# Local setup acceptance — December 3, 2026

The three remaining local-setup proofs are complete for the bounded, single-host PoC: native network observation, workspace escape/identity refusals, and process death inside SQLite COMMIT. This qualifies local setup; it does not start migration, merge branches, deploy a service, or claim unrestricted browsers never attempt external traffic.

## What changed

Chopin now rejects noncanonical workspace roots, including traversal, relative paths, final symlinks and symlinked ancestors. Decision intake rejects body-supplied identity/scope/path overrides. Hosted AI account and proxy routes return `offline-unavailable` before provider access. The native SQLite test kills a child stopped inside SQLite's commit callback, verifies the prior checkpoint and integrity, and proves durable replay. Production storage has no fault-injection flag.

The [Chopin acceptance record](https://github.com/joefeser/chopin/blob/codex/local-modernization-poc/docs/local-setup-acceptance.md) inventories startup, sessions, browser avatars, WebSockets, MCP, repository metadata, machines, publication and hosted providers. Registered workspace metadata is not a generic file-read or execution grant. Future extraction/connector paths need their own qualification.

## Network coverage and observations

The audit adds macOS dyld interposition below JavaScript for `connect`, `connectx`, `sendto`, `sendmsg` and `getaddrinfo`. A separately compiled canary exercises every entry point; Node and Bun denied probes also pass. Per-process load markers establish observation in backend/worker and disposable Chromium process trees, including Chromium's network service. Both backends additionally run under the existing OS non-loopback deny policy. The native observer denies non-loopback sockets before the original function is invoked.

The system Chrome binary did not load the interposer; it was rejected as an unqualified audit browser. The cached Playwright headless Chromium executable loaded it in eight processes. The browser was disposable, had no preexisting service workers or user profile, and used synthetic data. Page HTTP and WebSocket interception remained active as a second layer. No lab process or user's browser was instrumented.

The browser flow recorded **505 application HTTP/WebSocket attempts and zero external application destinations**, covering sign-in, project selection, document/card display, answer, reopen, re-answer and reload after restart. Both apps retained the identical current/previous Chopin snapshot across restart. Native server observation recorded no non-local attempts.

Native browser observation also found **19 blocked IPv6 reachability probes** to `2001:4860:4860::8888:443`, plus the deliberate TEST-NET canary. Chromium NetLog identifies `HOST_RESOLVER_MANAGER_IPV6_REACHABILITY_CHECK` events. These are browser network-stack checks, not application dependency requests. They remain in the receipt, not subtracted to manufacture a universal zero. The entire flow succeeds with them denied. Chromium's resolver implementation describes the [IPv6 reachability handling](https://chromium.googlesource.com/chromium/src/net/+/f9b812119ac4aff7171d4523a9279ec2d1b3766c/dns/host_resolver_manager.cc).

The paired API recovery proof observes the supervisor, both backends and worker/reopen subprocesses through native APIs. Its one non-local attempt is its explicit `1.1.1.1:443` egress-denial canary; no external application dependency is observed. Counts and exact source identities are in [the sanitized receipt](local-setup-network-receipt.json).

This is complete observation of the tested standard socket/DNS paths, not a kernel packet capture or proof against malicious raw syscalls, arbitrary native extensions, unrelated host services or future runtime changes. Authored external media is not a PoC dependency; it is blocked by the isolated browser's routing/native controls, not claimed safe in an unrestricted user browser. The native guard is audit instrumentation, not a substitute for deployment egress policy.

## Recovery and tests

- Chopin auth, hosted AI and SQLite/shared contracts: **462 passed**, zero failures. This includes strengthened root and body-identity regressions. Workspace types passed.
- Who-Decides full default suite: **222 passed**, zero failures.
- Native SQLite COMMIT test passed repeatedly against the production adapter and the same system SQLite used by pinned Bun. The parent checks SIGKILL, previous committed value, health and durable replay. This is a process crash before durable commit completion, not power-cut simulation or every WAL write boundary.
- Paired proof: pending restart, encrypted session restart, kill after remote commit, lost acknowledgement, exact retry, duplicate no-redispatch, stale answer refusal, invalid machine, foreign workspace, approve/reject, reopened-cycle restart, worker restart and stopped backup/restore pass. Four answer attempts yield three settlements.
- The November 30 owner walkthrough remains the independent human acceptance record in [validation](private-local-validation.md). December 3 browser/API decisions are synthetic and confer no implementation approval.
- Repository-wide Chopin `bun run ci` still flags six preexisting formatting files outside this change. `bun run fix` reported 139 existing warnings and zero errors; unrelated formatting was reverted. The prior six dev-reproduced connector test failures remain recorded. This local acceptance is not an all-green repository CI claim.

## Reproduce and retain evidence

Use the existing [startup/recovery runbook](private-local-setup.md). Pre-stage dependencies. Select a fresh synthetic data directory and preserve prior walkthroughs.

Compile `scripts/network-audit/native.c` with `clang -dynamiclib -Wall -Werror`, and `calibrate.c` with `clang -Wall -Werror`. Set `POC_NATIVE_AUDIT_FILE` and `DYLD_INSERT_LIBRARIES` only for the task processes. The supervisor restores these explicit test variables after `sandbox-exec`, whose protected executable otherwise strips dyld variables. The paired proof propagates them to its own children. Verify process-load markers and denied canaries before accepting any count.

Use Playwright CLI with a disposable session and cached `chrome-headless-shell`, passing the two observer variables in `browser.launchOptions.env`. Set a private Chromium `--log-net-log` destination; do not publish raw NetLog because it can contain request details. Install `scripts/network-audit/browser-install.js` before app navigation. Exercise both directions of the decision flow and restart, export only the observer events, then close that session.

`node scripts/network-audit/summarize-native.mjs <audit-directory> <proof-result>` generates the linked receipt. It projects destinations and selected recovery fields before hashing; it never hashes private NetLog, passcodes, request bodies or cookies. It records generator, native observer and bounded projected-input SHA-256 identities. Retain raw evidence under ignored `output/playwright/network-audit-20261203` and task-specific `.tmp` directories with local custody.

Run `bun scripts/local-proof/commit-crash.ts` in the Chopin PoC checkout for the native COMMIT test. It uses disposable files and cleans up its child. No lab database, listener, container or configuration participates.

## Story disposition

Chopin #1 and #2 and Who-Decides #43 qualify for closure against this evidence; #42 was already closed. Parent #41 remains the multi-stage modernization plan, with migration/public-fixture work still outstanding. No new human choice is needed to rerun these synthetic proofs.
