# ADR: Factory access to Mindcore: Mindcore delivers an nshm, and the factory consumes no other form

Status: proposed — the delivery form is decided and specified below; the factory carries no Mindcore integration, and nothing in this record is built
Date: 2026-12-08
Depends on: `proposed/architecture/2026-12-08-nsh-shell-and-runtime-ownership.md`, `proposed/architecture/2026-12-08-single-process-factory-runtime.md`
Supersedes: `rejected/architecture/2026-12-01-factory-mindcore-delivery-form.md`
Change request: https://github.com/42ch-dev/mindcore/issues/87 — its final form is the export list in this record

## Problem

The application is not a Node process. Its script runtime provides web APIs and not Node's, npm packages resolve to browser builds, and there is no N-API and no `process.dlopen`, so a `.node` addon has no entry point in it. A Node-API binding — published or not — is not a delivery form to this application at all.

The product also needs capabilities a JavaScript-facing binding cannot carry. `deliberate` reasons with a `Reasoner` and other providers "an embedding host injects as Rust trait objects; a JavaScript host cannot supply one" (Mindcore `native-binding.md:22-24`), so `deliberate`, a `DomainLens`, a `PolicyHook`, cell-principal grants and the Knowledge document write path are reachable only from Rust. A form that stops at the script runtime stops short of every one of them.

So the question is not which binding to publish. It is what shape Mindcore takes inside a Rust application whose interface is TypeScript.

## Proposal

**Mindcore delivers an nshm, and the factory consumes no other form.** A Rust module crate — published to crates.io or a tagged Git repository, added with `nsh add`, pinned in `nsh.lock` — with a `#[native_module("<specifier>")]` entry. The application links it, its Rust code uses it directly, and the interface imports it by specifier with declarations generated from its Rust types.

**The change request's final form is this export list.**

- **Client.** `open(storePath, callerId, journalDir)`, `createMind`, `listMinds`, `getMind`, `ensureSubject`.
- **Mind surface.** `knowledgeGet`, `knowledgePut`, `knowledgeList`, `capture`, `review`, `recall`, `cognitionRead` — and the four the product's exit criteria name: `deliberate`, `absorb`, `recall_context`, and `knowledge.adopt` with the Knowledge document write path.
- **Cell principals.** The grant operation, so a cell writes under its own principal rather than the foreman's.
- **Providers, Rust side only.** `set_providers(reasoner, policy, lens)` taking trait objects from the host's Rust code. A trait object does not cross into the script runtime, so the interface never supplies a provider: it calls `deliberate` and reads the result.
- **Versioning.** A version requirement the application can pin, and a declared `nsh-core` version the crate builds with, so `nsh add` refuses a mismatch by name instead of failing at compile time.
- **Not in the package.** No Node-API addon, no npm package, no loader, and no second delivery form for this application.

**The factory's side is one module.** A single Mindcore adapter in the application depends on the nshm, and everything else reaches Mindcore through that module's interface. `Reasoner`, `PolicyHook` and `DomainLens` are the factory's Rust code.

**Supply is one dependency.** One pinned version in one place; a bump is a dependency change whose compile-time surface is the review artifact.

## Alternatives considered

- **A published napi-rs npm package.** The right form for a Node host, and the one a JavaScript-facing binding is built for. Lost because this application is not a Node host: no N-API, no `process.dlopen`, browser-build resolution.
- **A Node child process in the application that loads the npm package.** Available — the application already supervises dsh children — and it would make a published npm package usable. Lost on weight: Node would no longer exist only for dsh, and a resident process with its own memory would exist to reach a Rust facade the application can link directly.
- **The application's own crate against Mindcore's Rust crates.** No upstream change at all, and the factory keeps the seam. Lost because it makes the factory the maintainer of Mindcore's provider wiring and of every future capability's adapter, when an nshm is the same Rust code with a registration entry that Mindcore owns and versions.
- **One `mindcore-daemon` per factory.** `DaemonConfig` is `deny_unknown_fields` with no provider or grant field (`crates/mindcore-daemon/src/config.rs:71-94`) and the daemon composes `MindProviders::default()` (`crates/mindcore-daemon/src/serve.rs:1000`), so `deliberate` always answers `reasoner_unavailable` (`docs/serving.md:113`). A second process for a capability the facade has, with the capability missing.

## Acceptance criteria

- One module in the application depends on the Mindcore nshm; a repository-wide search finds no other import of a Mindcore crate, and no `napi`, `cdylib` or `process.dlopen` in factory-owned code. *(Discipline: the import boundary is not enforced by Mindcore; it is carried by a lint rule over the application's own module graph.)*
- The application opens its own `authority.sqlite3` through the nshm, creates its Mind (`mind_id = "factory:<factory_id>"`), and persists, recalls and settles through it.
- `deliberate` runs with a `Reasoner` the application's Rust code supplies; a `DomainLens` and a `PolicyHook` are injectable; a cell-principal grant is issued; the Knowledge document write path is reachable — so `proposed/process/2026-12-01-experience-to-knowledge-write-entry.md` has no Mindcore blocker.
- The interface reaches the read surface and `deliberate` through the nshm's specifier, with declarations generated from its Rust types; no provider is supplied from the interface.
- The nshm's version is pinned in exactly one place, and a bump is a dependency change.
- The whole surface is exercised on darwin arm64 and the result is recorded.

## Risks

- **It asks Mindcore to re-plan.** The nshm is a new delivery form on their side: a registration entry, a version requirement, an export list, and a provider seam that takes host trait objects. This record states the shape; the change request carries it.
- **Provider injection is a Rust-side seam.** Anything that needs a `Reasoner` is called from the application's Rust code and its result crosses into the interface; a design that expects the interface to reason through Mindcore does not work.
- **The nshm's surface moves with Mindcore.** A bump can change a signature; the pin and the single adapter module bound the blast radius, and the compiler is the check.
- **The providers are the factory's to implement and maintain.** `Reasoner`, `PolicyHook` and `DomainLens` are factory code — the product's differentiator, and its maintenance cost.
- **A Rust hook that must reach a dsh child crosses a process boundary the application already owns.** The supervision contract of `implemented/architecture/2026-12-03-managed-dsh-runtime-supervision.md` applies to that call as it does to every other; a hook that spawns outside it is a defect.
- **Mindcore's own darwin arm64 coverage is not this record's to assume.** The acceptance criterion measures it rather than inheriting a CI claim.
