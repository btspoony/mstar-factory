---
module: factory-runtime
date: 2026-12-06
last_updated: 2026-12-07
problem_type: architecture_pattern
category: architecture-patterns
severity: high
plan_id: 31-foreman-tool-carrier-foundation
tags:
  - sqlite
  - factory-runtime
  - intent-log
  - permissions
  - invariants
related_components:
  - packages/node/src/workspace/intent-log.ts
  - packages/node/src/domain/pipeline.ts
  - packages/hub/src/dsh/contract.ts
applies_when:
  - A factory and the Hub both need SQLite persistence.
  - A writable database handle is exported across a module boundary.
  - A configuration guard compares untrusted normalized YAML/JSON values.
---

# Factory-owned SQLite state must keep its own authority boundary

## Context

The Hub and a factory both use SQLite, but they do not own the same state. The Hub's `hub-state.sqlite` is opened by `openLeaseDb` and is explicitly Hub-write-only (`packages/node/src/workspace/lease.ts`). Factory business evidence, including the intent log, belongs to the factory and must remain usable without the Hub.

A convenience refactor that adds factory tables to the Hub schema chain removes a second file but introduces the wrong dependency: factory recovery and sleep admission would then rely on a Hub-owned database. File count is not the authority boundary; writer ownership is.

## Guidance

- Keep factory-owned tables in a factory-owned database. `openFactoryNotepadDb` creates `notepad.sqlite`; it does not register schema with `openLeaseDb`.
- Enforce a row invariant at both boundaries when the database handle is exported. The typed writer can return a structured refusal, while the table `CHECK` prevents a direct SQL caller from persisting the same invalid row.
- Compare normalized configuration values as data. A one-element YAML sequence stringifies to its only entry, so `String(value) === "never"` can accept the wrong shape. Compare the normalized field directly and stringify only for diagnostics.
- Acquire a SQLite handle with its lock-wait policy before journal setup, and close it if any initialization statement fails. The caller cannot close a handle that was never returned.
- Test the composition that consumers use. A persisted pending-intent list feeding `requestSleep` is one behavior; testing the query and the pure sleep decision separately does not protect their handoff.
- Controlled actions add claim ownership, fenced effects, duplicate deadlines, and atomic recovery on top of this storage boundary; see [factory-action-claim-and-fenced-effect.md](factory-action-claim-and-fenced-effect.md).

## Why This Matters

A shared database can make two owners look consistent while coupling their failure modes. A schema that relies on every caller to use the typed wrapper leaves the exported connection as a second, unchecked write path. A guard that coerces untrusted shapes can certify a malformed baseline as the expected scalar configuration.

These are contract failures even when the current shipped callers behave correctly. The storage and configuration boundaries are where future callers inherit their guarantees.

## When to Apply

- Adding factory persistence beside existing Hub persistence.
- Exporting a database handle or connection from a module.
- Adding a `CHECK`, uniqueness rule, or state-machine invariant.
- Validating composed dsh profile rows or other normalized YAML/JSON.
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
