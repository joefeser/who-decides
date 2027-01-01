# Private local network audit — December 1, 2026

The bounded browser audit found and fixed a GitHub avatar request in offline mode. The repeated document/reopen/re-answer/restart flow completed with zero non-local destinations observed by the installed observers. This is not an exhaustive OS-level network audit, and M2 remains open.

## Source and isolation

- Chopin fix: `c1a35601` on `codex/local-modernization-poc` (baseline `c416aeb4`).
- Who-Decides audit tooling: `815b4b5` (application baseline `732e6ef`).
- Dedicated disposable Chromium session; synthetic fixture and separate SQLite directory; ports 18798 and 13100. The lab and the owner's November 30 walkthrough database were untouched.
- Both backend processes used the existing macOS loopback-only sandbox. GitHub and hosted-provider credentials were absent from their minimal startup environment. Tool acquisition/build and GitHub story updates are outside the runtime observation window.

## Observations

| Window | Observed application attempts | Non-local attempts | Destinations |
| --- | ---: | ---: | --- |
| Browser before fix | 901 | 10, blocked | PoC loopback ports and github.com |
| Browser after fix | 241 | 0 | PoC loopback ports only |
| Backend, combined windows | 34 | 0 | 127.0.0.1 DNS lookup and port 18798 |

The offline `Face` fallback guessed `https://github.com/<login>.png` for the operator and bridge. Offline sessions now supply an avatar policy that renders initials and suppresses both guessed and cached images. Hosted sessions retain normal avatar behavior. Ten face tests passed, including cached and uncached offline principals; all workspace types and the production build passed. The first implementation pulled face rendering into the initial bundle and failed its size budget; separating the small policy context fixed that without raising the budget. The formatter/linter reports 139 existing warnings, zero errors; unrelated formatting changes were reverted.

The initial browser window covered local sign-in, project selection, document display, Approve, browser Reopen, Who-Decides observation, Reject, and restart. After rebuilding, the same session reloaded the assets, reopened again, recorded a fresh synthetic Approve, and reloaded after both backend processes restarted. The current/previous Chopin snapshot was byte-identical across each restart. These are synthetic audit choices, not additional human approval. The separate November 30 human acceptance remains documented in [validation](private-local-validation.md).

The observers detected two deliberate browser canaries (HTTP and WebSocket) and 39 backend canaries across three pairs of Node/Bun processes. Canaries are excluded from application counts. No service worker was registered in the audit context. Failed local requests during the deliberate restart and the initial incorrect `/d/` navigation are not external requests.

## Scope and limits

Browser interception covers context HTTP requests and WebSockets, including newly opened pages. It does not observe Chromium background-process traffic. The browser itself was not successfully placed under the backend sandbox: its singleton Unix socket was refused. No privileged packet capture was available.

The preload observes fetch, Node net/http/https, selected DNS APIs, WebSocket, and Bun.connect before application imports. It does not intercept every native/FFI/child-process/UDP networking path. The backend OS sandbox denies non-local connections, but its denial-log observer did not calibrate; therefore egress enforcement is not represented as complete attempt observation. Counts are bounded observations, not proof that arbitrary inputs or every feature is offline-safe. Repository tools, hosted machine pairing, publication, and user-authored remote media need their own inventory/negative-path qualification.

Private exports are retained under ignored `output/playwright/network-audit-20261201`. The summary generator projects only destination metadata before hashing; it does not hash raw browser transcripts, credentials, cookies, request bodies, or source content. Receipt generator SHA-256: `a90c55ed749cda1f1d3c2768bdb651a8739f1b82d21921261d658eccb7ee9c76`. Projected bounded-input SHA-256: `27a2b0056e4d4033464023953991cdb27c1c0925f79a2c52667142a15ad611b6`.

## Repeat the bounded audit

1. Pre-stage dependencies and build both apps using the pinned runtimes.
2. Set `POC_NETWORK_AUDIT_DIR` to a private output directory when starting `scripts/private-local-start.mjs`. Without this variable no observer is loaded. Select a separate synthetic data directory.
3. Open a disposable Playwright CLI session on `about:blank`. Run `scripts/network-audit/browser-install.js` before navigating app pages. This blocks page requests outside the two PoC ports and calibrates the HTTP observer. Exercise a deliberate WebSocket canary separately and record its denial.
4. Exercise local login, project/document, answer, reopen, re-answer and retained-state restart. Label synthetic decisions explicitly. Export `page.context().pocAudit` using `run-code`; retain before/after exports as `browser-before-fix.txt` and `browser-after-fix.txt` when comparing a repair.
5. Run `node scripts/network-audit/summarize.mjs <audit-directory>`. This prints a destination-only receipt with generator/input hashes. Review limitations above; a zero count does not waive unobserved paths.
6. Close only the disposable browser and stop only the task supervisor. Preserve private evidence for review.

## Story disposition

- Who-Decides #42: private-read and bridge scope is implemented. Current auth/private-read tests (16), transport tests (33), and bridge/reopen tests (20) pass. Previous full-suite and recovery results remain in the validation record. Suitable for closure on the PoC branch; this does not merge or deploy it.
- Chopin #1: keep open for the full GitHub-path inventory and explicit traversal/symlink/body-identity denial coverage. The avatar defect is repaired, not a waiver of those criteria.
- Chopin #2: keep open. Restart, post-commit crash/lost acknowledgement, writer exclusion and backup/restore are demonstrated; an injected crash inside COMMIT is not.
- Who-Decides #43: keep open for the stronger observation coverage and open foundation criteria above. Migration remains gated. Existing six dev-reproduced Chopin connector fixture failures remain baseline failures, not passes.


## December 3 closeout

[Local setup acceptance](local-setup-acceptance.md) and its sanitized receipt supersede the remaining-check status above. Native socket/DNS observation, workspace denial checks and a real native COMMIT crash proof are complete for the bounded local profile. Browser infrastructure probes remain explicitly reported as blocked; no universal zero-attempt claim is made. The full paired recovery proof passes on the final implementation heads. Migration remains separate.
