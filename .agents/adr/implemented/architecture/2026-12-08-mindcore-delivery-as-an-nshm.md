# ADR: Factory access to Mindcore: Mindcore delivers an nshm, and the factory consumes no other form

Status: implemented — the desktop consumes Mindcore through mindcore-nshm and concurrent hc terminals use upstream multi-process access

Date: 2026-12-08
Depends on: `architecture/2026-12-08-nsh-shell-and-runtime-ownership.md`, `architecture/2026-12-08-single-process-factory-runtime.md`
Supersedes: `rejected/architecture/2026-12-01-factory-mindcore-delivery-form.md`
Change request: https://github.com/42ch-dev/mindcore/issues/87 — its final form is the contract in this record
Related: [v0.3 Attention Hub and multi-process Mindcore](2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md) — cross-platform multi-process Mindcore access and 5-point FS boundary record; [Use agents-hub as the external brain runtime inside single-process NSH](../../implemented/architecture/2026-12-24-agents-hub-external-brain-runtime.md) — owns external Harness sessions and Mindcore `pure_reasoning` / `structured_shot` reasoning calls inside the same NSH runtime

## Problem



## Decision

Mindcore delivers one Rust nshm crate, and the desktop consumes that crate through one adapter. `apps/desktop/nsh.json` owns the dependency version and `apps/desktop/nsh.lock` resolves it. The crate links into the single Mach-O, exports its versioned surface from one registration entry and opens no Node-API addon, loader, socket, daemon or network service.

The desktop opens a Hub Mind under `${dataDir}/hub/mind/` and one Factory Mind per factory under `${dataDir}/factories/<id>/mind/`. Minds are isolated tenants with no process-global registry or shared mutable Mind state. Reads are bounded and return stored records; document writes use the validated gate and carry principal, subject, context and provenance. Writes accept idempotency keys, schema migration refuses unknown newer stores, and all filesystem access stays under the supplied store root.

The Hub performs serial administrator convergence: principal grants and revocations, candidate `review`, `absorb`, `ingestStep` and cross-Mind `adopt`. Concurrent `hc orche`/`pm` terminals use upstream pure-Rust `mindcore-mcp` over stdio or `mindcore-cli` with least-privilege `recall`, `knowledge_read` and `capture`. Factory builds no replacement MCP server, CLI, socket bridge or daemon.

Mindcore's host-supplied `Reasoner` routes model generation through `agents-hub` external Harness sessions. Provider traits are asynchronous, deadline-bounded and cancellable; sessions opened for deliberation close with `ExternalBrainReclaimProof`. The Mindcore crate itself reads no provider credential and opens no socket.

## Alternatives considered



## Consequences

The nshm gives the non-Node shell direct access to Rust-only deliberation, policy, lens, principal and document-write capabilities. One adapter bounds upstream API drift, while Cargo feature selection avoids linking unused capabilities.

Provider injection remains a Rust-side seam, and model calls retain latency, failure and cancellation risk. Deadlines and cancellation propagate into `agents-hub`; store confinement, idempotency and provenance are checked at the boundary.

An in-process library shares the application's blast radius and permissions. Tenant isolation, bounded reads, structured errors and the no-network/no-credential crate boundary are the mitigations.
