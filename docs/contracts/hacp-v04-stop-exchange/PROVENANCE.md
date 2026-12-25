# HACP pin and source custody

Upstream repository: `https://github.com/joefeser/hacp`

Pinned commit: `fceeb6c67503d0a16f77ccb65bb24db8eaefb9f5`

The exchange uses the contracts at that exact commit without rewriting their
v0.3 record kinds, schema versions, digest domains, or identifiers.

| Upstream path | Git blob | SHA-256 bytes |
| --- | --- | --- |
| `schemas/v0.4-candidate/README.md` | `87ef361ab73552cea4b28a56cd29a616b694481b` | `5b78b787a4047c59b38f23ddd2a222495d7737d33804542331cb3ce6a5873af1` |
| `schemas/v0.4-candidate/stop-response.schema.json` | `e651d38640d9c895c9ff017299f392e13a66179e` | `e80ed006903909f5786b8476d397eaba59a9de777cdde93995d6b6bc027db7f4` |
| `scripts/validate-v04-stop.mjs` | `e248f485a27a83b05dd40e52f3872ef19ed02ccf` | `d85a249f8b061c91af7f893aa424cc5868fb7039380f7e84fafb334c8fa2ea1d` |
| `schemas/v0.3-candidate/common-defs.schema.json` | `151d08f7ea3e6341088c52a72277999c90cc096e` | `702ce603cf2a3f5bde62296fde230f3a80545a8bcbb61acde853dff784804621` |
| `schemas/v0.3-candidate/task-packet.schema.json` | `3f6fecbfe7afd202481d5a2713e520ed308e051e` | `9b7447bac08afcdb88ca5c275d1f897d6aff8a83f41e068bb79480f185da3dea` |
| `schemas/v0.3-candidate/human-decision.schema.json` | `7d83420a67318ecedce07c4df8246250dd51f3e6` | `ff7dd8031589a91857a10b6b84d82ca6091b9040c17aab52c4002ebe103b5af0` |

HACP prose is CC BY 4.0; schemas and artifacts are Apache-2.0. This repository
does not copy the verifier or schemas for this slice. Verification runs against
the independently pinned upstream tree.

