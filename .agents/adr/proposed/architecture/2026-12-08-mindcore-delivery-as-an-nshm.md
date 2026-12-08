# ADR: Factory access to Mindcore: a published nshm, with the Rust facade as the interim path

Status: proposed — decided, and nothing is built: no Mindcore nshm exists, the interim adapter is not written, and the four capabilities have not been exercised from factory code
Date: 2026-12-08
Depends on: `proposed/architecture/2026-12-08-nsh-shell-and-runtime-ownership.md`, `proposed/architecture/2026-12-08-single-process-factory-runtime.md`
Supersedes: `rejected/architecture/2026-12-01-factory-mindcore-delivery-form.md`
Change request: https://github.com/42ch-dev/mindcore/issues/87 (its four gaps become the nshm's export list, not a blocker)

## Problem

The rejected record chose Mindcore's TypeScript native binding — `crates/mindcore-binding` built with napi-rs into an N-API `.node` library, loaded by Node through `process.dlopen` — and forbade the factory from carrying Rust. It won because the alternative made a Rust toolchain and a cross-platform artifact pipeline a prerequisite on every platform.

That reason is gone: the application is a Rust application. What remains is the binding's own shape, and it is the wrong shape twice over.

**Its surface is short.** `bindings/node/index.d.ts:201-235` declares `MindcoreClient { open, createMind, listMinds, getMind, ensureSubject }` and `MindView { knowledgeGet, knowledgePut, knowledgeList, capture, review, recall, cognitionRead }`, and deliberately exports no `deliberate`, no `absorb`, no `recall_context`, no grants, no spaces and no `knowledge.adopt` (`native-binding.md:19-24`): `deliberate` reasons with a `Reasoner` and other providers "an embedding host injects as Rust trait objects; a JavaScript host cannot supply one", and `crates/mindcore-binding/src/lib.rs` contains no `JsFunction` or `ThreadsafeFunction`. The facade has the seam — `Mind::with_providers(MindProviders)` at `crates/mindcore-runtime/src/mind.rs:190`, `Mind::deliberate` at `:785`, `mindcore-spi::MindWorkflows` at `crates/mindcore-spi/src/lib.rs:520-548`, `MemoryAdapter`'s `grant` at `crates/mindcore-spoke/src/control.rs:663` — and the binding never calls it.

**Its form cannot be loaded here.** A `.node` addon needs Node's N-API and `process.dlopen`. The application's script runtime is the shell's own: the bundler resolves an npm package to its **browser** build, and the runtime provides web APIs (`fetch`, streams, `URL`, `TextEncoder`) and not Node's (`fs`, `Buffer`, `process`). An napi-rs package — published or not — has no entry point there. That is a property of the runtime, not a preference about packaging.

So the four capabilities the rejected record filed as one change request against Mindcore — `deliberate` or an equivalent provider injection point, a serializable `DomainLens`, the cell-principal grant, and the Knowledge document write path — are still missing, and the supply question is not "publish the addon" but "in what form does Mindcore reach an application that is not a Node process".

## Proposal

**Mindcore ships as an nshm.** A Rust module crate with a `#[native_module]` entry: the application links it, its Rust code uses it directly, and the interface imports it by specifier with declarations generated from its Rust types. It is the form Mindcore's own facade already is — Rust trait objects and all — with a registration entry and a version requirement, published to crates.io or a tagged Git repository and added with `nsh add`.

- **The four gaps become the nshm's export list, not a blocker.** `deliberate`, a `DomainLens`, the cell grant and the Knowledge write path are what the nshm exposes; the change request stays open as Mindcore's own roadmap and names the same four items.
- **Provider injection stays on the Rust side.** A trait object cannot cross into the interface's script runtime, so an nshm that exposes `deliberate` to TypeScript must take its `Reasoner` / `PolicyHook` / `DomainLens` from the application's Rust code. The interface calls `deliberate`; the application's Rust supplies who reasons.
- **Supply is one dependency.** The application pins one Mindcore revision in one place. There is no prebuilt addon, no npm package, no loader and no `process.dlopen`, and a revision bump is a dependency change whose compile-time surface is the review artifact.
- **Until the nshm exists, the interim path is the application's own adapter against Mindcore's crates.** One module in the application depends on Mindcore, pinned to a revision, and everything else reaches it through that module's interface. The interim path needs no upstream change, so work starts before Mindcore re-plans.

**The npm package is not the factory's path.** A published napi-rs package would be the right form for a Node host; this application is not one. Keeping a Node process alive to load it is a separate decision with its own weight, and it belongs to the runtime record, not here.

## Alternatives considered

- **Mindcore's TypeScript native binding as a published npm package (the rejected record, with the supply gap closed).** Publishes the prebuilt addon, needs no Rust of the factory's own, and its orchestration is ordinary TypeScript. Lost because a `.node` addon cannot be loaded by the application's runtime at all — no N-API, no `process.dlopen`, and npm packages resolve to browser builds — and because the binding still exports none of the four capabilities.
- **A Node child process in the application that loads the npm package.** Technically available: the application already supervises dsh children. Lost on weight and on the runtime decision it contradicts: Node would no longer exist only for dsh, and a second resident process with its own memory would exist to reach a facade the application can link directly.
- **The application's own adapter as the permanent form.** Needs no upstream change ever, and the factory keeps full control of the seam. Lost because it makes the factory the maintainer of Mindcore's provider wiring and of every future capability's adapter, when an nshm is the same Rust code with a registration entry that Mindcore owns and versions.
- **One `mindcore-daemon` per factory plus a peer.** Matches Mindcore's daemon form, but `DaemonConfig` is `deny_unknown_fields` with no provider or grant field (`crates/mindcore-daemon/src/config.rs:71-94`) and the daemon composes `MindProviders::default()` (`crates/mindcore-daemon/src/serve.rs:1000`), so `deliberate` always answers `reasoner_unavailable` (`docs/serving.md:113`). A second process for a capability the facade already has, with the capability missing.

## Acceptance criteria

- One module in the application depends on Mindcore — the nshm, or the interim adapter — and a repository-wide search finds no other import of a Mindcore crate and no `napi`, `cdylib` or `process.dlopen` in factory-owned code. *(Discipline: the import boundary is not enforced by Mindcore; it is carried by a lint rule over the application's own module graph.)*
- The application opens its own `authority.sqlite3` through Mindcore, creates its Mind (`mind_id = "factory:<factory_id>"`), and persists, recalls and settles through it.
- `deliberate` runs with a `Reasoner` the application's Rust code supplies; a `DomainLens` and a `PolicyHook` are injectable; a cell-principal grant is issued through `MemoryAdapter`; and the Knowledge document write path is reachable — so `proposed/process/2026-12-01-experience-to-knowledge-write-entry.md` no longer lists Mindcore's binding as its blocker.
- The interface reaches `deliberate` and the read surface through the nshm's specifier, with declarations generated from its Rust types; the providers are supplied from Rust.
- The Mindcore revision is pinned in exactly one place, and a bump is a dependency change.
- The four capabilities are exercised on darwin arm64 and the result is recorded, whatever Mindcore's own CI covers.

## Risks

- **It asks Mindcore to re-plan.** The nshm is a new delivery form on their side, with a registration entry, a version requirement and an export list. Borne by the interim path, which needs no upstream change and keeps the factory unblocked; the request is an improvement, not a gate.
- **Provider injection is a Rust-side seam, so the interface cannot supply a provider.** Anything that needs a `Reasoner` is called from the application's Rust code and the result crosses into the interface; a design that expects the interface to reason through Mindcore will not work.
- **The facade moves with Mindcore's revision.** A bump can change a trait signature; the pin and the single adapter module bound the blast radius, and the compiler is the check.
- **The providers are the factory's to implement and maintain.** `Reasoner`, `PolicyHook` and `DomainLens` are factory code, which is the differentiator the rejected record deferred to Mindcore — and also the maintenance cost.
- **A Rust hook that must reach a dsh child crosses a process boundary the application already owns.** The supervision contract of `implemented/architecture/2026-12-03-managed-dsh-runtime-supervision.md` applies to that call as it does to every other; a hook that spawns outside it is a defect.
- **Mindcore's own darwin arm64 coverage is unverified here.** The rejected record recorded the addon as unexercised by Mindcore's CI; the crates' coverage is a separate question this record does not answer.
