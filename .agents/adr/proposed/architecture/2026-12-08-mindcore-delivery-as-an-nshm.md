# ADR: Factory access to Mindcore: Mindcore delivers an nshm, and the factory consumes no other form

Status: proposed — updated for v0.3 Attention Hub (`OD-002`): the NSH desktop main process consumes Mindcore in-process via `mindcore-nshm` (planned for Track V1 under the 5-point FS boundary record in the v0.3 master ADR), while concurrent `hc` `orche`/`pm` terminals connect via upstream pure-Rust `mindcore-mcp` (stdio) or `mindcore-cli`. Nothing in this record is built in `mstar-factory` at `05e97d98`.
Date: 2026-12-08
Depends on: `proposed/architecture/2026-12-08-nsh-shell-and-runtime-ownership.md`, `proposed/architecture/2026-12-08-single-process-factory-runtime.md`
Supersedes: `rejected/architecture/2026-12-01-factory-mindcore-delivery-form.md`
Change request: https://github.com/42ch-dev/mindcore/issues/87 — its final form is the contract in this record
Related: [v0.3 Attention Hub and multi-process Mindcore](2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md) — cross-platform multi-process Mindcore access and 5-point FS boundary record; [Use agents-hub as the external brain runtime inside single-process NSH](../../proposed/architecture/2026-12-24-agents-hub-external-brain-runtime.md) — owns external Harness sessions and Mindcore `pure_reasoning` / `structured_shot` reasoning calls inside the same NSH runtime

## v0.3 Direction Update (2026-12-25)

Under [2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md](2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md), the delivery contract splits cleanly by caller while keeping zero Unix sockets, zero daemons, and zero local TCP/HTTP ports across macOS, Linux, and Windows:

- **NSH desktop main process:** consumes Mindcore exclusively via in-process `mindcore-nshm` linking (`Hub Mind`: `${dataDir}/hub/mind/`; `Factory Mind`: `${dataDir}/factories/<id>/mind/`). It owns administrator actions and serial convergence (`principal` grants/revocations, `review`, `absorb`, `ingestStep`, and cross-Mind `adopt`). Track V1 integration is governed by the 5-point `.agents/AGENTS.md` filesystem boundary record in the v0.3 master ADR.
- **External `hc` `orche` / `pm` terminals:** consume Mindcore directly via upstream pure-Rust **`mindcore-mcp`** (stdio) for MCP-capable Harnesses or **`mindcore-cli`** for non-MCP Harnesses (both owned upstream by `mindcore` `t1tr`, `pm-b-multiprocess`), scoped to least-privilege `recall` + `knowledge_read` + `capture`. Factory does not build a replacement MCP server, CLI, socket bridge, or daemon.
- **Shipped baseline at `05e97d98`:** `apps/desktop/nsh.json` lists four native dependencies (`updater-native`, `mstar-store`, `agents-hub-nshm` `0.3.0` with `all-drivers`, `factory-exec`). `mindcore-nshm`, `ingestStep`, and `adoptionRoute` are not yet present in `apps/` or `packages/`.
- **Teardown proof contract:** `agents-hub-nshm` session close reports `ReclaimProofView`, mapped in `apps/desktop/src/agents-hub-brain.ts` to `ExternalBrainReclaimProof` (`pgid: number | null`, `treeState: "gone" | "alive" | "unverified" | null` in `packages/hub/src/external-brain-port.ts`), where both `"gone"` and `"zombies_only"` map to `"gone"`.

The original 2026-12-08 decision text below is preserved for lineage.

## Problem

The application is not a Node process. Its script runtime provides web APIs and not Node's, npm packages resolve to browser builds, and there is no N-API and no `process.dlopen`, so a `.node` addon has no entry point in it. A Node-API binding — published or not — is not a delivery form to this application at all.

The product also needs capabilities a JavaScript-facing binding cannot carry. `deliberate` reasons with a `Reasoner` and other providers "an embedding host injects as Rust trait objects; a JavaScript host cannot supply one" (Mindcore `native-binding.md:22-24`), so `deliberate`, a `DomainLens`, a `PolicyHook`, cell-principal grants and the Knowledge document write path are reachable only from Rust. A form that stops at the script runtime stops short of every one of them.

Mindcore's model provider also has to fit the external brain cutover: Factory runs no managed dsh child and owns no provider credentials. Model calls made while `deliberate` reasons must go through the same `agents-hub` external brain runtime (`agents-hub-nshm`) that drives the Foreman, rather than through a separate dsh child bridge inside Mindcore's provider hook.

So the question is not which binding to publish. It is what shape Mindcore takes inside a Rust application whose interface is TypeScript, that stays resident all day, hosts every factory at once, and recovers from its own crashes by replaying.

## Proposal

**Mindcore delivers an nshm, and the factory consumes no other form.** A Rust module crate — published to crates.io or a tagged Git repository, added with `nsh add`, pinned in `nsh.lock` — with a `#[native_module("<specifier>")]` entry. The application links it, its Rust code uses it directly, and the interface imports it by specifier with declarations generated from its Rust types.

**The change request's final form is this contract.**

*Package and boundary*

- **One crate, one registration entry, one specifier.** Its exported surface is the contract; Mindcore's internal crates are not the factory's API, and semver is promised on that surface rather than on its internals.
- **Cargo features per capability**, so an application that uses persistence and recall does not link deliberation, and a lightweight application pays only for what it calls.
- **A declared `nsh-core` version** it builds with, and a version requirement the application can pin, so `nsh add` refuses a mismatch by name instead of failing at compile time.
- **Not in the package:** no Node-API addon, no npm package, no loader, and no second delivery form for this application.

*Client and Minds*

- `open(storePath, callerId, journalDir)`, `createMind`, `listMinds`, `getMind`, `ensureSubject`.
- **Many Minds in one process, with no global state.** Every factory in this application is a Mind in the same process, so the crate holds no process-global registry, no singleton Mind, no shared mutable state between Minds, and no second async runtime or background thread that outlives a call. Shutdown is the host's.

*Mind surface*

- Reads: `knowledgeGet`, `knowledgePut`, `knowledgeList`, `capture`, `recall`, `cognitionRead`, `recall_context`.
- Writes: `review`, `absorb`, `knowledge.adopt`.
- **Every read is bounded and paginated.** A resident application cannot afford an unbounded scan on the thread that also draws its windows.
- **Reads answer with stored records, never with generated text.** What comes back is what was written; any synthesis is the host's, so the factory's deterministic-state rule holds across the boundary.
- **The Knowledge document write path is the validated one.** A write goes through a document gate that checks format, not through a row writer that accepts any bytes.

*Principals and provenance*

- **The cell-principal grant**, so a cell writes under its own principal rather than the foreman's.
- **Every write carries and returns its provenance** — principal, subject, context, carrier, and the identity of the record it created — so the factory's intent log and Mindcore's records can be reconciled against each other.

*Deliberation*

- `deliberate`, with `set_providers(reasoner, policy, lens)` taking trait objects from the host's Rust code. A trait object does not cross into the script runtime, so the interface calls `deliberate` and reads the result; it never supplies a provider.
- **The provider traits are async, deadline-bounded and cancellable.** Factory's `Reasoner` reaches a model through `agents-hub` inside the NSHM runtime — Mindcore reasoning calls (`pure_reasoning` and `structured_shot`) and, where a reasoning flow needs an external Harness session, `agents-hub` multi-driver session turns — so it is slow, it can fail, and it can be cancelled. `deliberate` takes a deadline and propagates cancellation into the `agents-hub` call (turn `cancel` and session `close`), never into a bespoke dsh process bridge.
- **Zero credential custody and `ExternalBrainReclaimProof` on teardown.** `agents-hub` hosts external Harness credentials without exposing them to Factory or Mindcore; Mindcore's store and nshm never read provider keys. Any `agents-hub` session opened on behalf of `Reasoner` is closed with `ExternalBrainReclaimProof` (`treeState === "gone"`, mapped from `ReclaimProofView` where `"gone"` and `"zombies_only"` normalize to `"gone"`) on completion, deadline, cancellation or drop.

*Durability*

- **An idempotency key on every write.** The factory delivers at least once and replays after a crash; a write that cannot be recognised as a repeat will be applied twice.
- **A schema version with forward migration on `open`.** A revision bump migrates a factory's memory forward and refuses an unknown newer version by name; memory is never dropped to make an upgrade work.
- **Confinement to the store root.** The crate writes only under the root the factory hands it, so the boundary is assertable even though an nshm runs with the application's permissions.

*Boundaries and testability*

- **No network and no credentials in the Mindcore crate.** The Mindcore nshm crate itself opens no socket, reads no provider credential and writes no secret; external model calls are delegated by the host's `Reasoner` trait object to `agents-hub`, outside the Mindcore crate's own authority. The application's credential isolation must not be weakened by a library it links.
- **Testable against a temporary root**, so the application's headless tests exercise the real crate without a real store.

**The factory's side is one module.** A single Mindcore adapter in the application depends on the nshm, and everything else reaches Mindcore through that module's interface. `Reasoner`, `PolicyHook` and `DomainLens` are the factory's Rust code, and `Reasoner` is the single seam that connects Mindcore deliberation to `agents-hub` (`pure_reasoning` / `structured_shot` and `agents-hub` sessions) rather than opening its own Harness child processes.

## Alternatives considered

- **A published napi-rs npm package.** The right form for a Node host, and the one a JavaScript-facing binding is built for. Lost because this application is not a Node host: no N-API, no `process.dlopen`, browser-build resolution.
- **A Node child process in the application that loads the npm package.** Available in principle and would make a published npm package usable. Lost on weight: it would reintroduce a Node runtime process and its memory beside `agents-hub` external Harness sessions, just to reach a Rust facade the application can link directly — and that link path is exactly what `agents-hub-nshm` already proves inside the NSHM runtime.
- **Let `Reasoner` spawn a dedicated dsh child process per deliberation.** Gives Mindcore an isolated process per call, but reintroduces a dsh-managed child lifecycle, owned Node/supervision assumptions and per-call cold-start cost alongside `agents-hub`. Rejected in favor of `agents-hub` `pure_reasoning` / `structured_shot` and `agents-hub` sessions with `ReclaimProof` teardown.
- **The application's own crate against Mindcore's Rust crates.** No upstream change at all, and the factory keeps the seam. Lost because it makes the factory the maintainer of Mindcore's provider wiring and of every future capability's adapter, when an nshm is the same Rust code with a registration entry that Mindcore owns and versions.
- **One `mindcore-daemon` per factory.** `DaemonConfig` is `deny_unknown_fields` with no provider or grant field (`crates/mindcore-daemon/src/config.rs:71-94`) and the daemon composes `MindProviders::default()` (`crates/mindcore-daemon/src/serve.rs:1000`), so `deliberate` always answers `reasoner_unavailable` (`docs/serving.md:113`). A second process for a capability the facade has, with the capability missing.

## Acceptance criteria

- One module in the application depends on the Mindcore nshm; a repository-wide search finds no other import of a Mindcore crate, and no `napi`, `cdylib` or `process.dlopen` in factory-owned code. *(Discipline: the import boundary is not enforced by Mindcore; it is carried by a lint rule over the application's own module graph.)*
- Two factories' Minds are open in one process at the same time, and closing one leaves the other unaffected; nothing the crate creates outlives the call that created it except the store files. Each factory's Mind store stays confined to its own tenant root under `mind_id = "factory:<factory_id>"`.
- The application opens its own `authority.sqlite3` through the nshm, creates its Mind (`mind_id = "factory:<factory_id>"`), and persists, recalls and settles through it.
- `deliberate` runs with a `Reasoner` the application's Rust code supplies, under a deadline, and a cancelled deliberation cancels its `agents-hub` work and leaves no half-written record; a `DomainLens` and a `PolicyHook` are injectable; a cell-principal grant is issued; a Knowledge document is written through the validated gate.
- `Reasoner` routes model generation through `agents-hub` (`pure_reasoning` / `structured_shot` or `agents-hub` external Harness sessions) and never spawns a direct dsh child process; tests at the Rust seam use a fake `agents-hub` transport (the TypeScript adapter AC separately covers `hub.registerAcpAgent()` pointed at a trusted local stdio ACP mock script).
- Every `agents-hub` session opened for deliberation is closed with `ExternalBrainReclaimProof` `treeState === "gone"` (mapped from `ReclaimProofView` in `apps/desktop/src/agents-hub-brain.ts`) on success, timeout and cancellation, and the crate writes nothing outside the store root, opens no socket and reads no credential file.
- A write replayed under the same idempotency key creates one record, and the write's returned provenance reconciles with the factory's intent log.
- A revision bump migrates an existing store forward with its memory intact; a store written by a newer version is refused by name.
- Every read is bounded; the interface reaches the read surface and `deliberate` through the nshm's specifier with declarations generated from its Rust types, and no provider is supplied from the interface.
- The whole surface is exercised on darwin arm64 and the result is recorded.

## Risks

- **It asks Mindcore for a package whose shape is the contract.** The nshm's shape — one registration entry, a versioned export surface, async cancellable providers, idempotency, migration, confinement — is a real ask on their side. This record states it; the change request carries it.
- **Provider injection is a Rust-side seam.** Anything that needs a `Reasoner` is called from the application's Rust code and its result crosses into the interface; a design that expects the TypeScript interface to reason through Mindcore does not work.
- **Model calls through `agents-hub` cross into external Harness sessions.** They are slow, can fail and can be cancelled; the deadline and cancellation contract (wired to `agents-hub` `cancel`/`close` and `ReclaimProof`) is what keeps a hung model or Harness child from stalling a resident application or leaking processes.
- **An in-process library shares the application's blast radius and its permissions.** Confinement to the store root and the no-network, no-credential boundary of the Mindcore crate itself are the mitigations, and they are assertions the factory makes about a crate it links.
- **The surface moves with Mindcore.** A bump can change a signature; the pin and the single adapter module bound the blast radius, and the compiler is the check.
- **The providers are the factory's to implement and maintain.** `Reasoner` (over `agents-hub`), `PolicyHook` and `DomainLens` are factory code — the product's differentiator, and its maintenance cost.
- **Mindcore's own darwin arm64 coverage is not this record's to assume.** The acceptance criterion measures it rather than inheriting a CI claim.
