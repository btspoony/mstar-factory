# ADR: Factory access to Mindcore: Mindcore delivers an nshm, and the factory consumes no other form

Status: proposed — the delivery form is decided and specified below; the factory carries exactly one Mindcore adapter module, and nothing in this record is built
Date: 2026-12-08
Depends on: `proposed/architecture/2026-12-08-nsh-shell-and-runtime-ownership.md`, `proposed/architecture/2026-12-08-single-process-factory-runtime.md`
Supersedes: `rejected/architecture/2026-12-01-factory-mindcore-delivery-form.md`
Change request: https://github.com/42ch-dev/mindcore/issues/87 — its final form is the contract in this record

## Problem

The application is not a Node process. Its script runtime provides web APIs and not Node's, npm packages resolve to browser builds, and there is no N-API and no `process.dlopen`, so a `.node` addon has no entry point in it. A Node-API binding — published or not — is not a delivery form to this application at all.

The product also needs capabilities a JavaScript-facing binding cannot carry. `deliberate` reasons with a `Reasoner` and other providers "an embedding host injects as Rust trait objects; a JavaScript host cannot supply one" (Mindcore `native-binding.md:22-24`), so `deliberate`, a `DomainLens`, a `PolicyHook`, cell-principal grants and the Knowledge document write path are reachable only from Rust. A form that stops at the script runtime stops short of every one of them.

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
- **The provider traits are async, deadline-bounded and cancellable.** The factory's `Reasoner` reaches a model through a supervised child process, so it is slow, it can fail, and it can be cancelled — `deliberate` takes a deadline and propagates cancellation instead of assuming an in-process provider.

*Durability*

- **An idempotency key on every write.** The factory delivers at least once and replays after a crash; a write that cannot be recognised as a repeat will be applied twice.
- **A schema version with forward migration on `open`.** A revision bump migrates a factory's memory forward and refuses an unknown newer version by name; memory is never dropped to make an upgrade work.
- **Confinement to the store root.** The crate writes only under the root the factory hands it, so the boundary is assertable even though an nshm runs with the application's permissions.

*Boundaries and testability*

- **No network and no credentials.** The crate opens no socket, reads no provider credential and writes no secret; everything external is the host's. The application's credential isolation must not be weakened by a library it links.
- **Testable against a temporary root**, so the application's headless tests exercise the real crate without a real store.

**The factory's side is one module.** A single Mindcore adapter in the application depends on the nshm, and everything else reaches Mindcore through that module's interface. `Reasoner`, `PolicyHook` and `DomainLens` are the factory's Rust code.

## Alternatives considered

- **A published napi-rs npm package.** The right form for a Node host, and the one a JavaScript-facing binding is built for. Lost because this application is not a Node host: no N-API, no `process.dlopen`, browser-build resolution.
- **A Node child process in the application that loads the npm package.** Available — the application already supervises dsh children — and it would make a published npm package usable. Lost on weight: Node would no longer exist only for dsh, and a resident process with its own memory would exist to reach a Rust facade the application can link directly.
- **The application's own crate against Mindcore's Rust crates.** No upstream change at all, and the factory keeps the seam. Lost because it makes the factory the maintainer of Mindcore's provider wiring and of every future capability's adapter, when an nshm is the same Rust code with a registration entry that Mindcore owns and versions.
- **One `mindcore-daemon` per factory.** `DaemonConfig` is `deny_unknown_fields` with no provider or grant field (`crates/mindcore-daemon/src/config.rs:71-94`) and the daemon composes `MindProviders::default()` (`crates/mindcore-daemon/src/serve.rs:1000`), so `deliberate` always answers `reasoner_unavailable` (`docs/serving.md:113`). A second process for a capability the facade has, with the capability missing.

## Acceptance criteria

- One module in the application depends on the Mindcore nshm; a repository-wide search finds no other import of a Mindcore crate, and no `napi`, `cdylib` or `process.dlopen` in factory-owned code. *(Discipline: the import boundary is not enforced by Mindcore; it is carried by a lint rule over the application's own module graph.)*
- Two factories' Minds are open in one process at the same time, and closing one leaves the other unaffected; nothing the crate creates outlives the call that created it except the store files.
- The application opens its own `authority.sqlite3` through the nshm, creates its Mind (`mind_id = "factory:<factory_id>"`), and persists, recalls and settles through it.
- `deliberate` runs with a `Reasoner` the application's Rust code supplies, under a deadline, and a cancelled deliberation leaves no half-written record; a `DomainLens` and a `PolicyHook` are injectable; a cell-principal grant is issued; a Knowledge document is written through the validated gate.
- A write replayed under the same idempotency key creates one record, and the write's returned provenance reconciles with the factory's intent log.
- A revision bump migrates an existing store forward with its memory intact; a store written by a newer version is refused by name.
- The crate writes nothing outside the store root, opens no socket and reads no credential.
- Every read is bounded; the interface reaches the read surface and `deliberate` through the nshm's specifier with declarations generated from its Rust types, and no provider is supplied from the interface.
- The whole surface is exercised on darwin arm64 and the result is recorded.

## Risks

- **It asks Mindcore for a package whose shape is the contract.** The nshm's shape — one registration entry, a versioned export surface, async cancellable providers, idempotency, migration, confinement — is a real ask on their side. This record states it; the change request carries it.
- **Provider injection is a Rust-side seam.** Anything that needs a `Reasoner` is called from the application's Rust code and its result crosses into the interface; a design that expects the interface to reason through Mindcore does not work.
- **A provider that crosses a process boundary makes `deliberate` slow and failure-prone.** The deadline and cancellation in the contract are what keep a hung model from stalling a resident application.
- **An in-process library shares the application's blast radius and its permissions.** Confinement to the store root and the no-network, no-credential boundary are the mitigations, and they are assertions the factory makes about a crate it links.
- **The surface moves with Mindcore.** A bump can change a signature; the pin and the single adapter module bound the blast radius, and the compiler is the check.
- **The providers are the factory's to implement and maintain.** `Reasoner`, `PolicyHook` and `DomainLens` are factory code — the product's differentiator, and its maintenance cost.
- **A Rust hook that reaches a dsh child crosses a process boundary the application already owns.** The supervision contract of `implemented/architecture/2026-12-03-managed-dsh-runtime-supervision.md` applies to that call as it does to every other; a hook that spawns outside it is a defect.
- **Mindcore's own darwin arm64 coverage is not this record's to assume.** The acceptance criterion measures it rather than inheriting a CI claim.
