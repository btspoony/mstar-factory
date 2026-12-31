# ADR: One factory, one tenant: the Mindcore physical boundary

Status: implemented — per-factory and Hub Mind directories under `${dataDir}`, serial `MindWriteMutex` write protection, and the companion `mstar-factory-mind` stdio MCP binary are shipped; the unbuilt sleep-export/inode contract is dropped and logical tenant label debt is noted under Consequences
Date: 2026-12-01
Related: [Attention Hub and multi-process Mindcore](2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md), [Mindcore delivery as an nshm](2026-12-08-mindcore-delivery-as-an-nshm.md), [cross-factory knowledge reference](../../proposed/feature/2026-12-01-cross-factory-knowledge-reference.md)

## Problem

In Mindcore's storage model both the bare Git Knowledge repository and the SQLite authority database are per tenant, never per Mind. A tenant is the physical isolation and backup boundary; a Mind is a logical row and collection. Treating a Mind as its own repository would diverge from the dependency's physical layout.

Directory isolation, backup and cross-factory sharing depend on where the boundary sits. Get it wrong and copying a factory's directory splits its memory across two stores, or two factories share one store and cannot be managed independently.

An earlier single-process ownership assumption would also block concurrent `hc` `orche` / `pm` terminals from reading shared project memory unless Factory introduced a socket or daemon. Multi-process-safe embedded access removes that constraint without removing the directory boundary.

## Decision

One factory maps to one isolated Mindcore directory tree, and the desktop additionally owns one Hub Mind for cross-factory attention and serial convergence.

- **Per-factory and Hub Mind directories:** `apps/desktop/src/mindcore-bridge.ts` and `packages/hub/src/mindcore-port.ts` (`resolveMindDirectory`) open the Hub Mind under `${dataDir}/hub/mind/` and each Factory Mind under `${dataDir}/factories/<factory_id>/mind/`. Both stay strictly inside the existing `${dataDir}` filesystem grant.
- **In-process adapter and serial writes:** `mindcore-nshm` links into the desktop application, and `MindWriteMutex` inside `apps/desktop/src/mindcore-bridge.ts` serializes writes per `mindId`. The Hub owns serial `review`, `absorb`, `ingestStep` and principal/convergence operations.
- **Companion stdio MCP for concurrent `hc` terminals:** the standalone Rust companion binary `mstar-factory-mind` (`apps/desktop/ext/mstar-factory-mind/`, bundled under `.app/Contents/MacOS/mstar-factory-mind`) serves stdio MCP access to the same multi-process-safe Mindcore stores for least-privilege terminal access. Desktop restarts do not terminate those terminals' memory access.
- **No socket or daemon:** none of the access paths introduces a Unix socket, background daemon or local TCP/HTTP port.
- **Model reasoning stays external:** Mindcore's host-supplied `Reasoner` routes through `agents-hub` external Harness sessions. Mindcore reads no provider credential and spawns no direct Harness child. A memory outage degrades recall/capture without breaking orders, gates or approvals.
- **Manifest ownership:** `apps/desktop/nsh.json` and `apps/desktop/nsh.lock` own the `mindcore-nshm` and `agents-hub-nshm` versions. Schema migration refuses unknown newer stores rather than dropping memory.

## Alternatives considered

- **Many factories share one tenant, one Mind each.** Cross-factory reference is cheap, but directory-level isolation and independent directory backup/migration are lost because every factory shares one authority database. Rejected.
- **One bare repository per Mind.** Mindcore's own design rejects it because objects are no longer shared and shared Knowledge would be duplicated across Minds. Not a Factory choice.
- **A Factory-owned socket or daemon for terminal access.** Keeps one process as the only store caller, but adds another lifecycle and listener. Rejected because multi-process-safe embedded access and the companion `mstar-factory-mind` stdio MCP binary cover concurrent terminal access without a socket or daemon.
- **Let concurrent terminals perform administrator convergence.** Avoids routing writes through the Hub, but principal changes, `review`/`absorb` and cross-Mind adoption require serial authority and provenance. Rejected.
- **Keep Mindcore as the Factory business store.** One store to operate, but memory migrations would become production-line migrations and Mindcore has no order/gate/approval semantics. Rejected.

## Consequences

- **Physical isolation with multi-process access:** the Hub Mind and each Factory Mind live under separate roots inside `${dataDir}` and survive desktop restarts with their records intact. Concurrent `hc` terminals reach memory through the bundled `mstar-factory-mind` stdio MCP binary without adding any socket, daemon or TCP listener.
- **Dropped unbuilt sleep-export and inode-dedup contract:** the earlier proposed sleep-gated export command (`sleeping` state check, checkpoint receipt gate) and `(device, inode)` canonical-path duplicate-open refusal were not built in the current runtime. If dormant directory export is reintroduced later, it requires a separate plan and explicit consistency proof because SQLite and Knowledge writes have no joint transaction.
- **Logical tenant label debt:** physical separation is enforced by per-scope directory paths (`hub/mind/` vs `factories/<factory_id>/mind/`), while the current logical tenant/Mind labeling contract does not yet enforce strict `tenant_id = factory_id` validation across every boundary or eliminate all cross-factory label drift. That remains known technical debt to tighten alongside future cross-factory adoption work.
- **Crash recovery window:** SQLite and Knowledge writes have no joint transaction; a crash between them can leave facts and documents temporarily inconsistent until re-read or reconciled.
- **Compatibility and outage tolerance:** store opens refuse unknown newer schema revisions instead of downgrading. A Hub outage can pause serial administrator convergence while terminal recall continues, and a Mindcore failure leaves core Factory operations running.
- **Companion binary packaging cost:** bundling `mstar-factory-mind` moves the macOS bundle allowlist to two Mach-O binaries (`MorningStarFactory` and `mstar-factory-mind`), documented in `docs/release.md` and `docs/architecture.md`.
