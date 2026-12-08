# ADR: Factory access to Mindcore: pure TypeScript binding with TS-side orchestration

Status: rejected — the application is a Rust application, so the constraint that made the TypeScript binding the only form — no Rust crate, no `Cargo.toml`, no binding of the factory's own — no longer holds; the Rust facade reaches `deliberate`, provider injection, a `DomainLens` and cell grants that the binding does not export, and the unpublished addon stops being a supply blocker
Date: 2026-12-01
Superseded by: proposed/architecture/2026-12-08-mindcore-delivery-as-an-nshm.md
Depends on: proposed/architecture/2026-12-08-nsh-shell-and-runtime-ownership.md (Node is installed by the application for dsh; where this TypeScript binding runs is this record's open question)
Change request: https://github.com/42ch-dev/mindcore/issues/87

## Problem

Mindcore ships three delivery forms whose API surfaces differ (Mindcore ADR `2026-11-25-three-delivery-forms.md`; its spec `.agents/specs/architecture/native-binding.md` lists what each form reaches). The TypeScript native binding deliberately does not export `deliberate` and has no JavaScript-to-Rust callback channel: `native-binding.md:22-24` states that `deliberate` reasons with a `Reasoner` and other providers "an embedding host injects as Rust trait objects; a JavaScript host cannot supply one", and `crates/mindcore-binding/src/lib.rs` contains no `JsFunction` or `ThreadsafeFunction`. The Rust facade does have the seam — `Mind::with_providers(MindProviders)` at `crates/mindcore-runtime/src/mind.rs:190` and `Mind::deliberate` at `:785` — but the binding never calls it.

The PRD's mode A states the wanted property as if the dependency provided the mechanism: a TypeScript subprocess loads Mindcore and injects `Reasoner` / `PolicyHook` / `DomainLens`, and Phase 1 exit criterion 4 (`deliberate`, `absorb`, lens, policy) assumes a provider exists. None of that is reachable through the binding. Without a decision each factory either silently degrades to capture and review only, or grows an ad hoc Rust shim per phase — and the shim would be a second napi binding beside Mindcore's own.

Two more facts bound the choice. The binding is not a published package: `crates/mindcore-binding/Cargo.toml:9` is `publish = false`, `bindings/node/package.json:4` is `private: true`, and the crate is not a default workspace member (`Cargo.toml:13-22`), so a consumer pins one Mindcore revision and builds the addon with `cargo build -p mindcore-binding`. Mindcore's CI runs the addon on `ubuntu-latest` only; `bindings/node/index.js:15-16` declares `darwin` as "unexercised by CI".

## Proposal

The factory accesses Mindcore only through Mindcore's own TypeScript native binding and orchestrates every workflow in TypeScript. The factory repository carries no Rust crate, no `Cargo.toml` and no napi binding of its own.

**What the binding exports today.** `bindings/node/index.d.ts:201-235` declares two classes: `MindcoreClient { open, createMind, listMinds, getMind, ensureSubject }` and `MindView { knowledgeGet, knowledgePut, knowledgeList, capture, review, recall, cognitionRead }`. `MindcoreClient.open` takes one `storePath`, one fixed `callerId` and an optional `journalDir` (`native-binding.md:38-45`). Nothing else crosses: no `deliberate`, `absorb` or `recall_context`, no grants, no spaces, no `knowledge.adopt` (`native-binding.md:19-21`).

**TS-side orchestration.** Reasoning is done by the foreman brain in TypeScript; Mindcore does persistence and recall. The mapping is fixed:

- `capture` + `review(promote)` stand in for the persistence half of `absorb`. The default settlement policy without an injected `PolicyHook` holds every draft for human review (`crates/mindcore-spi/src/lib.rs:293-298`, `DefaultPolicy`), so the foreman brain issues the `review` decision itself.
- `recall` stands in for `recall_context`.
- The judgment is appended to the Mind's registry carrier (`ke_carrier`, written by `create`; `crates/mindcore-sqlite/src/minds.rs:68`) through `knowledgePut`, the path `docs/quickstart.md` §6 documents for an embedding host. The verdict itself is computed in TypeScript; Mindcore validates the carrier record on write (`crates/mindcore-sqlite/src/knowledge.rs:1703`, `write_entry`).

**The gaps are not compromised on the factory side.** Four capabilities the PRD names are unreachable and become one change request against `42ch-dev/mindcore`: (1) `deliberate` or an equivalent provider injection point — a JavaScript-side `Reasoner` / `PolicyHook`; (2) a serializable `DomainLens` form loadable from TypeScript; (3) the cell-principal grant operation through the binding; (4) the Knowledge document write path. A fifth item rides in the same request: (5) a published prebuilt addon, the supply prerequisite for a factory that holds no Rust toolchain. The factory does not build a substitute for any of them.

**Phase 1 scope until Mindcore lands them.** Phase 1 exit criterion 4 is cut to the binding's current surface: persistence, recall and a carrier-backed judgment record. `deliberate`, lens, policy and cell grants are recorded as Mindcore dependencies on the Phase 1 plan, each pointing at the change request. No lens or policy semantics are promised; every write runs under the foreman principal; no Knowledge document is written (the write path is `proposed/process/2026-12-01-experience-to-knowledge-write-entry.md`).

**Supply.** "Zero Rust build" means zero Rust source, zero binding of the factory's own and no Rust toolchain on the factory's build path. The addon is a Mindcore-published prebuilt artifact: the factory pins one Mindcore revision in one place and installs the addon package that revision publishes (gap 5 of the change request), loaded through Mindcore's `bindings/node/index.js` loader. Until Mindcore publishes one, no delivered factory build depends on the binding; a local `cargo build -p mindcore-binding` from the pinned revision is a development pre-test, never the supply path.

## Alternatives considered

- **Factory Mind Host — a thin Rust crate.** Implements `FactoryReasoner` / `FactoryPolicy` / `FactoryLens` as Rust trait objects, reaches `mindcore-spi::MindWorkflows` (`crates/mindcore-spi/src/lib.rs:520-548`) through the facade, issues cell grants through `MemoryAdapter` (`crates/mindcore-spoke/src/control.rs:663`, `grant`), and exports its own napi surface. It is Mindcore's first delivery form and would close all four gaps in one crate, and the same crate could carry the Phase 2 serving surface. Lost because it makes a Rust toolchain and a cross-platform artifact pipeline a factory prerequisite on every platform (darwin arm64 is unexercised even by Mindcore's CI), and because the `Reasoner` callback direction would need a `ThreadsafeFunction` bridge that Mindcore's own binding deliberately avoided. It also relocates lens and policy — the Phase 1 differentiator — into factory Rust instead of asking Mindcore for the seam it already has. The cost is accepted: no lens or policy semantics until Mindcore ships gaps 1 and 2.
- **One `mindcore-daemon` per factory plus a TypeScript peer.** Matches Mindcore's daemon form, but `DaemonConfig` is `deny_unknown_fields` with no provider or grant field (`crates/mindcore-daemon/src/config.rs:71-94`), the daemon composes `MindProviders::default()` (`crates/mindcore-daemon/src/serve.rs:1000`) so `deliberate` always answers `reasoner_unavailable` (`docs/serving.md:113`), and it speaks a Unix socket with 4-byte length framing while the SPOKE TypeScript client speaks WebSocket or libp2p. Reaching it from TypeScript needs Rust anyway, so it collapses into the first alternative.
- **A second napi binding in the factory that only re-exports `deliberate`.** Smaller than the Mind Host but still a Rust crate, still a build pipeline, and it forks Mindcore's binding surface. Rejected for the same reasons.

## Acceptance criteria

- The factory repository contains no Rust crate, no `Cargo.toml` and no native binding of its own; a repository scan for `cdylib` or `napi` in factory-owned code finds nothing.
- A factory process on Node 24 opens its own `authority.sqlite3` through `MindcoreClient.open`, creates its Mind (`mind_id = "factory:<factory_id>"`), and the foreman brain persists and recalls through `capture` / `review` / `recall` and lands a judgment record on the carrier through `knowledgePut`; the published addon loads on macOS arm64 under Node 24 and the load is recorded as a passed pre-test.
- Every Phase 1 scope item that needs one of the four API gaps, or the published addon, is listed on the Phase 1 plan as a Mindcore dependency pointing at the change request; no factory code path implements a substitute.
- Phase 1 exit criterion 4 reads as the binding's current surface (persistence, recall, carrier-backed judgment), not as `deliberate` / `absorb` / lens / policy.
- The five gaps are filed as one issue on `42ch-dev/mindcore`; the issue text names the Mindcore paths and lines that show each gap.
- Discipline: the only module that imports the binding is the factory's Mindcore adapter. That boundary is not enforced by Mindcore (any TypeScript can `process.dlopen` the addon); it is carried by an import-boundary lint rule that fails on any other import of `bindings/node`.

## Risks

- **No lens or policy semantics until Mindcore ships gaps 1 and 2.** Phase 1's "one factory, one mind" is persistence, recall and TypeScript-side reasoning only. Borne deliberately; the dependency is on the Phase 1 plan, not hidden.
- **Cells cannot hold their own principal.** Until gap 3 lands, every write is admitted under the foreman principal; per-cell attribution is a factory discipline carried by the `subject` / `context` coordinates on each `capture` and by the intent log, not by Mindcore's grant model.
- **No Knowledge document can be written.** `knowledgePut` reaches the SQLite row writer with no format validation (`2026-11-27-machine-owned-knowledge-writes.md:12`); the controlled document gate is proposed in Mindcore and `port.knowledge.*` is unreleased through the binding. The experience-to-Knowledge path waits on gap 4.
- **Addon supply.** No npm package exists — `bindings/node/package.json` is `private`, the crate is `publish = false`, and neither the release workflow nor `docs/semver.md`'s publish scope names the binding; the crates.io `0.1.0` predates the Mind registry and the knowledge module, and darwin is unexercised by Mindcore CI. Mitigation: gap 5 is the first item the factory needs from Mindcore. Until a prebuilt package is published, Phase 1 cannot both start on the binding and honour zero Rust build; that dependency is recorded on the Phase 1 plan rather than resolved by adding a toolchain to the factory.
- **Runtime lock-in.** napi-rs treats Bun as best-effort and Mindcore's CI is Node 24 on Linux only; this record inherits the Node 24 runtime from the Hub and node runtime decision. A later move to Bun re-opens the load path.
