# ADR: One factory, one tenant: the Mindcore physical boundary

Status: proposed — awaiting implementation; the layout is fixed now so the Phase 0 factory directory already respects it and Phase 1 opens the store in place
Date: 2026-12-01

## Problem

In Mindcore's end state both the bare git Knowledge repository and the SQLite authority database are per tenant, never per Mind. Mindcore ADR `2026-11-27-bare-git-knowledge-store.md:19` states it: "one bare repository **per tenant**, never one per Mind … A tenant is the physical isolation and backup boundary; a Mind (`space_id`) is not", and its store layer lays tenants out as `<root>/tenants/<tenant>/{authority.sqlite3, knowledge.git}` (`crates/mindcore-sqlite/src/tenants.rs:1-16`). A Mind is only a row and a collection (`mind:<id>`, `crates/mindcore-sqlite/src/minds.rs:82-84`).

The PRD writes "1 Factory = 1 Mind + `mind/specs.git`" — a per-Mind repository. That states a property as if the dependency provided the mechanism; Mindcore provides no per-Mind repository and rejects one (`bare-git-knowledge-store.md:39`, "One bare repository per Mind … Rejected"). Directory copy, backup and cross-factory sharing all depend on where the boundary sits. Get it wrong and "copy the directory to migrate" silently splits one factory's mind across two stores, or two factories share one store and can never be migrated apart.

## Proposal

One factory is one tenant that contains one Mind. `tenant_id = factory_id`; the Mind keeps `mind_id = "factory:<factory_id>"` as its logical identity (the `space_id`), with collection `mind:factory:<factory_id>` and the registry carrier `ke_carrier`.

The factory directory carries the tenant directory at `mind/tenants/<factory_id>/{authority.sqlite3, knowledge.git}`, together with the `-wal` and `-shm` siblings WAL leaves beside every open file (Mindcore ADR `2026-11-20-embedded-sqlite-storage.md:37`). The binding opens the one SQLite file by path (`MindcoreClient.open({ storePath })`, `native-binding.md:38-45`); the bare repository is created by the store's knowledge layer when the first document lands.

**Export happens only after the factory is dormant and checkpointed.** Sleep is drain → checkpoint → exit (`proposed/architecture/2026-12-01-factory-sleep-semantics.md`). The binding has no `close` or `release`: the store pool closes when the client is collected and the process exits (`native-binding.md:252-253`). A factory process that has exited is therefore a quiescent store, and only then is the tenant directory copied. Runtime state — `hc` sessions and worktrees — is never part of an export.

**One writer per file.** `MindStore::open` does not detect a second store on the same file (Mindcore ADR `2026-11-20-embedded-sqlite-storage.md:22`, `:38`), and the binding keeps no process-wide registry (`native-binding.md:249-251`). The factory holds one client per tenant directory for the life of the process, and two factories never name the same file: the tenant layer refuses two tenant directories that resolve to one canonical path or one `(device, inode)` (`tenants.rs:11-26`).

The Mindcore revision the addon was built from is recorded in `factory.toml`, because `open` refuses a database whose applied migrations are not the embedded set (`docs/storage-compatibility.md:25-27`, `VersionMissing` / `VersionMismatch`).

## Alternatives considered

- **Many factories share one tenant, one Mind each.** The tenant's `shared` area gives cross-factory reference for free (`2026-11-27-dual-store-knowledge-boundary.md:41`). Lost because it gives up the PRD's two headline properties — directory-level isolation and "copy the directory to migrate" — and because one tenant means one `authority.sqlite3` with one writer for every factory on the host.
- **One bare repository per Mind.** Not a factory choice: Mindcore's own record rejects it because objects are no longer shared and shared Knowledge would be copied into every Mind (`bare-git-knowledge-store.md:39`).
- **Export while running.** Rejected: WAL siblings are live, the two stores have no joint consistency point (`2026-11-27-dual-store-knowledge-boundary.md:45`), and a copy taken under a live writer is unverifiable.

## Acceptance criteria

- Copying a dormant factory's directory to another machine with the same addon revision opens the Mind without `VersionMissing` / `VersionMismatch`.
- Two factories on one host never open the same `authority.sqlite3`; a second tenant directory that resolves to the first's canonical path or `(device, inode)` is refused by the store, not shared.
- Export is refused while the factory process is alive: the export command reads the Hub's observed state and requires an exited process with a checkpoint receipt; it does not infer dormancy from the pet, the screen or an agent's relay.
- An export contains `mind/tenants/<factory_id>/authority.sqlite3`, `knowledge.git`, the Mindcore revision from `factory.toml`, and no `hc` session and no worktree.
- Discipline: nothing in Mindcore or SQLite stops a copy under a live WAL writer. The "dormant before export" boundary is carried by the Hub's observed-state record and the export command's refusal — a factory discipline, not a guarantee.

## Risks

- **No joint consistency point between the two stores.** A crash between a SQLite write and a document write can leave Facts and Knowledge documents inconsistent (Mindcore ADR `2026-11-27-dual-store-knowledge-boundary.md:45`, `:81`). Borne by the human-confirmed write path (`proposed/process/2026-12-01-experience-to-knowledge-write-entry.md`): documents are written only after the owner confirms, so the window is narrow and recoverable by re-reading both stores.
- **Migration needs the identical addon revision on the target.** Mitigation: the revision in `factory.toml`; export and open refuse on mismatch.
- **The tenant layer is only partially wired today.** `tenants.rs` is reached from the write-entry side; the daemon's `store_path` is still a single file and `crates/mindcore-daemon/src/*.rs` has no tenant handling. Until Mindcore opens a tenant root through the binding, the directory is a factory-side convention over a file path; a Phase 1 pre-test confirms the store creates `knowledge.git` beside the file it opens.
