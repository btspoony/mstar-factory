---
module: factory-runtime
date: 2026-12-06
last_updated: 2026-12-25
problem_type: architecture_pattern
category: architecture-patterns
severity: high
status: current; pre-cutover standalone Node Hub and dsh carrier Historical / Retired
plan_id: 31-foreman-tool-carrier-foundation
tags:
  - sqlite
  - factory-runtime
  - intent-log
  - permissions
  - invariants
related_components:
  - packages/node/src/workspace/intent-log.ts
  - packages/node/src/workspace/factory-notepad.ts
  - packages/node/src/workspace/store-contract.ts
  - packages/node/src/domain/pipeline.ts
  - apps/desktop/src/store-nsh.ts
  - apps/desktop/src/single-process-hub.ts
  - apps/desktop/ext/mstar-store/src/lib.rs
applies_when:
  - A factory and the Hub both need SQLite persistence.
  - A writable database handle is exported across a module boundary.
  - A configuration guard compares untrusted normalized YAML/JSON values.
---

# Factory-owned SQLite state must keep its own authority boundary

**Status: current storage-boundary rule in the single-process NSH runtime; the pre-cutover standalone Node Hub and dsh profile-row carrier are Historical / Retired (deleted).** The single-process NSH cutover landed with PR #108/#109/#112: `apps/desktop/src/single-process-hub.ts` mounts the pure-domain Hub core in-process, `apps/desktop/src/store-nsh.ts` opens `hub-state.sqlite` through `openLeaseDb` with `mstar-store` as the sole application SQLite writer, and the generic factory-owned `notepad.sqlite` intent primitive (`packages/node/src/workspace/intent-log.ts`, `factory-notepad.ts`) has landed as a separate factory-owned database per factory root, opened through the Node-free store contract (`StoreOpener`: `mstar-store` in NSH, `node:sqlite` only in the standalone developer CLI/tests). `packages/hub/src/dsh/contract.ts` and the standalone Node Hub are deleted.

## Context

The Hub runtime and a factory both use SQLite, but they do not own the same state. The application store `hub-state.sqlite` is opened by `openLeaseDb` (`packages/node/src/workspace/lease.ts`) through `apps/desktop/src/store-nsh.ts` and is explicitly written only by the in-process Hub runtime (`mstar-store` is the sole application SQLite writer in the single NSH process). Factory business evidence, including the intent log, belongs to the factory-owned `notepad.sqlite` and must remain usable without the Hub: `openFactoryNotepadDb` creates `notepad.sqlite` under the factory root, and `openFactoryNotepad` owns its single process handle. The retired standalone Node Hub and `packages/hub/src/dsh/contract.ts` are deleted; there is no second Hub process or second application writer.

A convenience refactor that adds factory tables to the Hub schema chain removes a second file but introduces the wrong dependency: factory recovery and sleep admission would then rely on a Hub-owned database. File count is not the authority boundary; writer ownership is. In the single-process runtime `hubActivity()` (`apps/desktop/src/single-process-hub.ts`) exposes `activeWork()`, `drain()` and `resume()` for the updater gate, while the storage split stays exactly as below.

## Guidance

- Keep factory-owned tables in a factory-owned database. `openFactoryNotepadDb` creates `notepad.sqlite`; it does not register schema with `openLeaseDb`.
- Enforce a row invariant at both boundaries when the database handle is exported. The typed writer can return a structured refusal, while the table `CHECK` prevents a direct SQL caller from persisting the same invalid row.
- Compare normalized configuration values as data. A one-element YAML sequence stringifies to its only entry, so `String(value) === "never"` can accept the wrong shape. Compare the normalized field directly and stringify only for diagnostics.
- Acquire a SQLite handle with its lock-wait policy before journal setup, and close it if any initialization statement fails. The caller cannot close a handle that was never returned.
- Test the composition that consumers use. A persisted pending-intent list feeding `requestSleep` is one behavior; testing the query and the pure sleep decision separately does not protect their handoff.
- Controlled actions add claim ownership, fenced effects, duplicate deadlines, and atomic recovery on top of this storage boundary; see [factory-action-claim-and-fenced-effect.md](factory-action-claim-and-fenced-effect.md).

## Why This Matters

A shared database can make two owners look consistent while coupling their failure modes. A schema that relies on every caller to use the typed wrapper leaves the exported connection as a second, unchecked write path. A guard that coerces untrusted shapes can certify a malformed baseline as the expected scalar configuration. In the post-cutover single-process runtime the same boundary separates the application's `hub-state.sqlite` (written only through `mstar-store` by the in-process Hub runtime) from each factory's `notepad.sqlite` (written only through its single owner); merging them would couple factory recovery and sleep admission to the Hub's application lifecycle again.

These are contract failures even when the current shipped callers behave correctly. The storage and configuration boundaries are where future callers inherit their guarantees.

## When to Apply

- Adding factory persistence beside existing Hub persistence.
- Exporting a database handle or connection from a module.
- Adding a `CHECK`, uniqueness rule, or state-machine invariant.
- Validating normalized YAML/JSON configuration values (the retired dsh profile-row carrier is deleted).
- Reviewing a fix that changes only tests or only one half of a producer/consumer contract.

## Examples

### Before

```ts
// Factory state is registered in the Hub schema chain.
connection.exec(FACTORY_INTENT_SCHEMA);

// A sequence containing the expected literal passes the guard.
const approval = bundle["approval"];
if (String(approval) !== "never") refuse();
```

### After

```ts
// The factory owns a separate database and the schema enforces the invariant.
CHECK (cell_id IS NOT NULL OR intent_type = 'tool_call')

// Normalized data is compared directly; only diagnostics stringify.
if (approval !== "never") refuse(JSON.stringify(approval));
```

The behavioral regression records a pending intent, reopens the factory notepad, passes the real pending query to the sleep decision, and verifies both refusal and later eligibility.

## Edit history

| Time (ISO-8601) | Seat | Model | Iteration | Scope |
| --- | --- | --- | --- | --- |
| 2026-12-07T04:49:10+08:00 | project-manager | stepfun-cn/step-5 | iter-8 / 32-factory-tools-core-and-context | cross-link to durable action claim/fencing guidance |
