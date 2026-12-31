# ADR: Factory access to Mindcore: Mindcore delivers an nshm, and the desktop bundles a companion stdio MCP binary

Status: implemented — the desktop consumes Mindcore through `mindcore-nshm`, and the companion pure-Rust `mstar-factory-mind` stdio MCP binary is bundled alongside `MorningStarFactory` under `.app/Contents/MacOS/` (strict two-Mach-O allowlist)

Date: 2026-12-08
Depends on: `architecture/2026-12-08-nsh-shell-and-runtime-ownership.md`, `architecture/2026-12-08-single-process-factory-runtime.md`
Supersedes: `rejected/architecture/2026-12-01-factory-mindcore-delivery-form.md`
Change request: https://github.com/42ch-dev/mindcore/issues/87 — its final form is the contract in this record
Related: [v0.3 Attention Hub and multi-process Mindcore](2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md) — cross-platform multi-process Mindcore access and 5-point FS boundary record; [Use agents-hub as the external brain runtime inside single-process NSH](../../implemented/architecture/2026-12-24-agents-hub-external-brain-runtime.md) — owns external Harness sessions and Mindcore `pure_reasoning` / `structured_shot` reasoning calls inside the same NSH runtime

## Problem

Mindcore's TypeScript native binding cannot accept Rust trait-object callbacks (`Reasoner`, `PolicyHook`, `DomainLens`), is not published as a prebuilt package for macOS, and cannot run inside a non-Node Native Shell runtime. At the same time, concurrent `hc` `orche` / `pm` terminals need multi-process-safe access to the same Mindcore stores without introducing a Unix socket, background daemon or local TCP listener inside the desktop app.

Without a clear delivery contract, the desktop would be forced either to lose Rust-only deliberation and policy seams or to run an ad hoc Node/socket bridge alongside the native shell.

## Decision

Mindcore is consumed in two complementary, zero-Node, zero-socket forms:

- **In-process Rust nshm crate (`mindcore-nshm`):** `apps/desktop/nsh.json` owns the dependency version and `apps/desktop/nsh.lock` resolves it. The crate links statically into the main `MorningStarFactory` executable, exports its versioned surface through one adapter (`apps/desktop/src/mindcore-bridge.ts`), and opens no Node-API addon, loader, socket, daemon or network service.
- **Companion stdio MCP binary (`mstar-factory-mind`):** the local Rust crate at `apps/desktop/ext/mstar-factory-mind/` builds a standalone pure-Rust stdio MCP binary bundled alongside the main executable under `.app/Contents/MacOS/mstar-factory-mind`. Release and macOS packaging workflows enforce a strict two-Mach-O allowlist: `{Contents/MacOS/MorningStarFactory, Contents/MacOS/mstar-factory-mind}`, with zero Node, `dsh` or `hc` binaries.

The desktop opens a Hub Mind under `${dataDir}/hub/mind/` and one Factory Mind per factory under `${dataDir}/factories/<id>/mind/`. Minds are isolated tenants with no process-global registry or shared mutable Mind state. Reads are bounded and return stored records; document writes use the validated gate and carry principal, subject, context and provenance. Writes accept idempotency keys, schema migration refuses unknown newer stores, and all filesystem access stays under the supplied store root.

The Hub performs serial administrator convergence: principal grants and revocations, candidate `review`, `absorb`, `ingestStep` and cross-Mind `adopt` (with `MindWriteMutex` serializing writes per `mindId`). Concurrent `hc` `orche` / `pm` terminals invoke the bundled `mstar-factory-mind` stdio MCP binary (or compatible upstream multi-process access) with least-privilege `recall`, `knowledge_read` and `capture`. Factory opens no socket bridge or daemon.

Mindcore's host-supplied `Reasoner` routes model generation through `agents-hub` external Harness sessions. Provider traits are asynchronous, deadline-bounded and cancellable; sessions opened for deliberation close with `ExternalBrainReclaimProof`. Mindcore itself reads no provider credential and opens no socket.

## Alternatives considered

- **Pure TypeScript napi binding (`rejected/architecture/2026-12-01-factory-mindcore-delivery-form.md`).** Cannot inject Rust trait objects (`Reasoner`, `PolicyHook`, `DomainLens`), assumes a Node runtime that Native Shell does not carry, and depends on an unpublished addon. Rejected.
- **Embed a Node/HTTP/Unix-socket daemon inside the desktop app for terminal access.** Violates the zero-socket, zero-daemon, single-process Hub model and makes concurrent terminal memory access fail whenever the desktop restarts. Rejected.
- **Force the main executable to self-reexec as the stdio MCP server.** Couples MCP startup and dependency features into the NSH GUI binary rather than keeping a minimal dedicated companion crate. Rejected in favor of the standalone `mstar-factory-mind` binary under the strict two-Mach-O allowlist.

## Consequences

- **Direct Rust-only capability access:** the nshm gives the non-Node shell access to Rust-only deliberation, policy, lens, principal and document-write capabilities. One adapter bounds upstream API drift, while Cargo feature selection avoids linking unused capabilities.
- **Two-Mach-O packaging allowlist:** shipping `mstar-factory-mind` alongside `MorningStarFactory` replaces the former single-Mach-O rule with a strict two-Mach-O allowlist (`{Contents/MacOS/MorningStarFactory, Contents/MacOS/mstar-factory-mind}`). Release and macOS packaging scripts sign both with hardened runtime (or ad-hoc in CI) and fail closed on missing companion binaries or any extra Mach-O.
- **Decoupled terminal access:** concurrent `hc` terminals keep multi-process access across desktop restarts with zero Unix sockets, daemons or local listeners.
- **Shared blast radius and provider risk:** the in-process library shares the application's blast radius and permissions; model calls retain latency, failure and cancellation risk. Deadlines and cancellation propagate into `agents-hub`, and store confinement, idempotency and provenance are enforced at the boundary.
