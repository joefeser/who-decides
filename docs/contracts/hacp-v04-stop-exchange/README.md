# Who-Decides native HACP v0.4 stop exchange

This bounded exchange addresses HACP issue #52 from the native Who-Decides
local-owner admission path. It does not change the HACP wire union, grant
authority, call a provider, or claim an external effect.

The producer is `scripts/hacp-v04-stop-exchange-lib.ts`. It constructs the v0.3 packet,
v0.3 decision projection, and v0.4 stop with Who-Decides' own RFC 8785 encoder
and SHA-256 implementation. It does not import HACP's emitter, canonicalizer, or
digest functions. HACP's pinned verifier independently consumes the emitted
bytes afterwards.

## Observed native cases

| Case | Trigger | Native outcome | Durable local evidence | Wire result |
| --- | --- | --- | --- | --- |
| Waiting | No invocation attempt | No admission call | 0 accepted claims, 0 starts | No stop |
| Report accepted only | Result acceptance changes, no successor approval | No admission call | 0 accepted claims, 0 starts | No stop |
| Missing successor approval | Claim admission is attempted without a recorded decision | `MISSING_AUTHORITY` | 0 decisions, 0 accepted claims, 0 starts, 0 results | Absent-basis stop |
| Exact successor approval | Authenticated native decision, exact claim, exact guarded start | Completed fixed local observation | 1 decision, 1 accepted claim, 1 start, 1 result | Admission control; no stop |
| Presented approval for another successor | Authenticated native decision and its digest-bound v0.3 projection bind `wd-successor-approved`; admission attempts `wd-attempt-wrong-successor` | `SCOPE_CONFLICT` | 1 decision, 0 accepted claims, 0 starts, 0 results | Present-basis stop |

The absent case submits the same claim input as the exact-successor control
to an empty native store. Its readback retains the refusal returned by
`LocalOwnerVerifier.admitClaim`. The adapter checks the
v0.3 decision digest, packet, actor, approval kind, exact successor scope, and
its binding back to the authenticated native act before it calls claim
admission. Waiting and acceptance of a
prior result are recorded separately because neither is a successor attempt or
successor authority. The present HACP v0.3 decision is an exchange projection
of the synthetic native owner act. The closed v0.1 human decision remains the
native authority record; the projection is additionally required by this
exchange adapter and cannot authorize unrelated native paths by itself.

The committed fixtures retain separate stop and attempt-readback bytes. The
absent and present-insufficient pairs validate. Four one-variable readback
controls retain the same stop and independently produce:

- missing decision readback: `STOP_READBACK_UNAVAILABLE`;
- observed decision contradicting an absent basis: `STOP_DECISION_BASIS_MISMATCH`;
- a different schema-valid packet: `STOP_PACKET_MISMATCH`;
- a different successor invocation ID: `STOP_ATTEMPT_MISMATCH`.

Malformed presented artifacts remain a separate HACP follow-up. This slice does
not encode them as absent, add a third decision-basis variant, or widen the
v0.4 candidate schema.

## Reproduce producer bytes

```sh
npm run proof:hacp-v04-stop
npm run test:hacp-v04-stop
```

The test regenerates every committed fixture and compares exact file bytes.
File SHA-256 values and expected independent-verifier diagnostics are in
`fixtures/manifest.json`.

## Independent HACP verification

Use HACP commit `fceeb6c67503d0a16f77ccb65bb24db8eaefb9f5` and import only its
`scripts/validate-v04-stop.mjs` verifier. For each valid pair, call
`validateStop(stop, attemptReadback)` and require `[]`. Pair the absent stop
with each file under `fixtures/controls/` that contains readback context and
require the diagnostic recorded in the manifest.

The verification establishes schema, digest, packet, decision-readback, and
attempt consistency at that pin. It does not authenticate the readback or prove
non-execution outside the synthetic admitted local store.

## Bidirectional exchange

Who-Decides also consumed WITS' independently emitted synthetic absent and
present pairs from WITS commit
`cbea2b4029e996d7d8c48c83317f59602474440b`. The exact producer bytes, native
outcomes, WITS verification, and the Who-Decides consumer receipt are retained
under `consumer/wits/`. HACP's verifier at the same pinned commit returned `[]`
for both pairs. The Who-Decides test hashes every retained source file against
the receipt so later drift cannot masquerade as the checked exchange.

The reverse exchange is the `fixtures/` directory: WITS can consume the absent
and present-insufficient stop/readback pairs directly. This establishes two
wire directions only. It does not merge the producers' native authority models,
turn either receipt into authority, or close HACP #52.
