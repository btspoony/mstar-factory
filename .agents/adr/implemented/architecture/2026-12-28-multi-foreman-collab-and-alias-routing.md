# ADR: Multi-foreman collaboration records, alias registry, dual-track capture and alias routing

Status: implemented — collaboration records, explicit adoption, default-on hc label sync, strict dual-track capture and alias routing are part of the single-process Hub

Date: 2026-12-28
Depends on: `architecture/2026-12-25-factory-exec-opaque-native-boundary.md`, `architecture/2026-12-12-foreman-dsh-hc-boundary.md`, `architecture/2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md`, `architecture/2026-12-08-single-process-factory-runtime.md`
Related: [Foreman, agents-hub, HC and Mindcore boundary](../../../specs/architecture/foreman-dsh-hc-boundary.md), [Foreman event timeline](../../../specs/architecture/foreman-event-timeline.md), [factory-exec opaque native boundary](2026-12-25-factory-exec-opaque-native-boundary.md), [Foreman boundary ADR](2026-12-12-foreman-dsh-hc-boundary.md), [Attention Hub](2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md)

## Problem

One Owner runs several Foremen concurrently across repositories inside `hc`, mixed with Factory-managed workers. The Hub had no durable registry of which terminal or Foreman owns an `@alias`, no record of who said what to whom, and no safe way to address a Foreman by alias. Three pressures forced a boundary decision:

- Foreman-to-Foreman collaboration inside `hc` terminals is invisible to the Factory timeline unless it is parsed from terminal output or routed through Factory.
- Writing `mstar.alias`/`mstar.duty` labels to terminals or letting the Hub send by alias touches terminals the Factory does not own and could collide with an owner's takeover window.
- Capture must stay deterministic and zero-LLM: a model call per terminal event or per envelope is both unbounded in cost and non-deterministic in deduplication and classification.

## Decision

### Explicit adoption model

Every actor has an `adoption_mode` of `managed`, `adopted_external` or `readonly_external`. Factory-managed terminals (`factory_id` label or a managed `session_role`) are `managed`. Any other `hc` terminal defaults to `readonly_external`: it is observed through the scene but never written to and never sent to. Only an explicit `adoptExternalActor` claim on an unmanaged terminal creates an `adopted_external` identity. A managed terminal is refused by adoption. Adoption is an owner action, not an automatic inference from terminal presence.

### Alias registry and exchange records in `mstar-store`

`packages/hub/src/actor-collab.ts` owns the schema, CRUD and pure derivation. Both tables live in the single process's `mstar-store` SQLite database; `mstar-store` remains the sole writer.

- `actor_identities(actor_id PRIMARY KEY, address, alias UNIQUE NOT NULL, display_name, duty, adoption_mode CHECK IN ('managed','adopted_external','readonly_external'), machine_id, repo_key, cwd, role, binding_key, last_address, hc_label_synced INTEGER NOT NULL DEFAULT 0, updated_at NOT NULL)` with index `actor_identities_binding(binding_key)`. Aliases are normalized (leading `@` stripped, lowercased, non-`[a-z0-9_-]` folded to `-`, boundary dashes trimmed, length capped) and globally unique; a conflicting alias fails with `ALIAS_TAKEN`. Identity rows survive restarts and rebind by `repoKey|cwd|role` binding key. Derived aliases follow the priority stored alias, `mstar.alias` label, `hc name`, `where`, `cwd` repository directory name, address leaf. `actor_identities` defines no delete API; its lifecycle is `upsertActorIdentity` / identity lookups / `listActorIdentityRows` / binding rebind plus `adoptExternalActor` (no delete interface).
- `actor_exchanges(exchange_id PRIMARY KEY, from_actor_id, to_actor_id, from_alias, to_alias, protocol, kind, summary, body, correlation_id, source, occurred_at_ms, dedupe_hash UNIQUE NOT NULL)` with index `actor_exchanges_occurred(occurred_at_ms DESC)`. `dedupe_hash` is `sha256("to_addr\u0000from_addr\u0000" + sha256(normalizeExchangeBody(body)))`, where normalization collapses whitespace and trims. Summary and body are redacted before persistence. Kinds are deterministic classifications (`verdict`, `question`, `task`, `report`, `memo`, `sync`) over the body; summaries are the first line collapsed and capped.

`getSceneSnapshot` projects pairs (`SceneExchangePairIR`, aggregated over up to 200 rows) as `exchanges`, the latest 50 rows as `recentExchanges`, `collapsedShellCount` for shell-noise external terminals, and the current `hcLabelSyncEnabled` flag. Optional fields are emitted only when present so existing snapshot consumers keep their shape. The chief prompt injects a `### Live Foremen & Aliases` roster from the projected actors.

### Hybrid dual-track zero-LLM capture

- **Track 1 — Factory-mediated:** every accepted message the Factory routes or dispatches (`chief_route`, `steer`, `outbox`) is recorded in `actor_exchanges` after delivery succeeds and emits `exchange_observed`. Rejected routes write nothing.
- **Track 2 — unmanaged external observation:** an independent `hc events` subscription started with `unfiltered: true` and no `AttentionGate` watches all terminals read-only. Only `turn`/`status` activity events for non-managed addresses trigger `read_hc_terminal_tail` (Hub requests 120 lines; the native cap is 200). Returned text passes the strict `<hc from="...">` parser; each accepted envelope is redacted, classified, deduplicated by hash and inserted with protocol `hc_envelope` and source `hc_read`. Only a new insert emits `exchange_observed`. Per-address in-flight guards prevent reentrant reads. No model call is made anywhere in capture, parsing, classification, deduplication, aggregation or projection.

### Default-on `hc label` sync with off switch

Writing or claiming an identity writes `mstar.alias` and `mstar.duty` to the terminal through `set_hc_terminal_labels` by default (`preferences.syncHcLabels` absent means enabled) only for `managed` and `adopted_external` actors and only outside `TAKING_OVER`; a `readonly_external` upsert persists locally with zero terminal writes, and a takeover suppresses automatic label writes. A no-alias upsert preserves the stored alias unless an explicit alias renames it, and persisted `displayName`/`duty` and projected roster text are redacted. A persisted `syncHcLabels: false` disables the write-back; `getHcLabelSyncEnabled`/`setHcLabelSyncEnabled` expose the toggle for the settings surface. A failed label write records `hcLabelSynced: false` and never blocks identity persistence.

### `sendToAlias` four-path routing

`sendToAlias` resolves the normalized alias, then routes deterministically:

1. Unknown or empty alias, or no persisted identity, fails with `UNKNOWN_ALIAS`. More than one live non-finished terminal whose `mstar.alias` label normalizes to the alias fails with `AMBIGUOUS_ALIAS`.
2. A `readonly_external` identity fails with `UNADOPTED_EXTERNAL` before any send or write.
3. A target under `TAKING_OVER` (by actor id, address or live `taking_over` status) fails with `TAKING_OVER` with zero sends and zero writes.
4. A `managed` target sends through the seven-label `sendToWorker`; an `adopted_external` target sends through `sendToAdoptedTerminal`. Only a confirmed send writes `actor_exchanges` (`protocol: "chief_route"`, source `chief_route`, from `hub-chief`/`@chief`) and emits `exchange_observed`.

The result type `AliasRouteResult<T>` is a code superset of `FactoryExecResult`'s closed `FactoryExecCode` with the four alias codes `UNADOPTED_EXTERNAL`, `TAKING_OVER`, `UNKNOWN_ALIAS`, `AMBIGUOUS_ALIAS`, structurally compatible with the existing result envelope.

### Controlled `factory-exec` boundary extension

The Rust native module gains only bounded, closed operations and keeps its twenty-code error set, single Mach-O, and `${dataDir}` capability ceiling:

- `read_hc_terminal_tail(address, lines?)` — read-only `hc read`, default 120 lines, clamped to 200, rejects non-positive or non-integer values; no factory label requirement.
- `set_hc_terminal_labels(address, labels)` — `hc label`, only `mstar.alias` (1–64 chars) and `mstar.duty` (1–200 chars), non-empty and free of control characters; any other key including `herdr.*` is `LABEL_INVALID`.
- `send_to_adopted_terminal(address, text, onlyIfStatus?, expectedAlias?, expectedCwd?)` — requires `state == "live"` (otherwise `WORKER_NOT_FOUND` and zero sends) plus at least one of `expectedAlias` (exact `mstar.alias` label, passed when `hcLabelSynced === true`) or `expectedCwd` (exact top-level `cwd`, passed whenever the adopted identity has a persisted `cwd`); neither provided is `INVALID_INPUT`, and any mismatch is `LABEL_MISMATCH` with zero sends. `onlyIfStatus` is `idle` or `working`.
- `start_hc_events` accepts `unfiltered: true` to omit the `owner_app` filter for read-only observation, with a 4 MiB event line bound.

The existing seven-label `send_to_worker` validation is unchanged.

### Strict `<hc from="...">` parser

`parseHcEnvelopes(text, { toAddr, redact? })` scans lines, tracks fenced code blocks (`` ``` ``/`~~~` with up to three leading spaces) and ignores everything inside them. An opening tag must be anchored at column 0 as `<hc ` with double-quoted attributes; only `from` (required) and optional `reach` are admitted. `from` must match `^((?:[a-z0-9_-]+\/)?t[0-9a-z]+)(?:\s+([^"]+))?$` where the optional suffix is a normalized alias hint; `reach` must be non-empty and control-free. Inline backticks, leading text, placeholder or unknown attributes, single quotes, non-address senders, self-addressed envelopes and unclosed blocks are rejected. Single-line and multi-line bodies are supported; nested tags are not parsed; the redacted body must be non-empty.

## Alternatives considered

- **Poll-only `hc read`:** reading every external terminal on a fixed timer without events would either burn calls constantly or miss envelopes between polls; driving reads from `turn`/`status` activity events bounds work to moments where output changed.
- **LLM parsing of terminal output:** unbounded token cost, non-deterministic dedupe and classification, and no deterministic guarantee against prose false positives; the strict anchored parser gives repeatable, zero-cost records.
- **Auto-writing `mstar.alias` to unadopted terminals:** would mutate terminals the Factory does not own and collide with takeover; explicit adoption keeps external terminals read-only until claimed.
- **Frontend-only in-memory roster:** loses aliases across restart, cannot enforce global uniqueness, and cannot route by alias from the chief; persistence in `mstar-store` preserves bindings and dedupe.
- **Automatic adoption from `hc` presence:** removes the owner's control over which terminals the Factory may write to; explicit claim keeps the boundary narrow.

## Consequences

- Collaboration history is durable, queryable and projected into the scene without adding a model loop or a second store.
- `sendToAlias` fails closed on every unsafe path; unadopted and taking-over terminals receive zero writes, and failed routes leave no exchange rows.
- Track 2 depends on `hc` emitting `turn`/`status` events and on terminal tails remaining readable; envelopes scrolled past the tail window between polls are missed, and upstream `hc` may add native message events later to replace read-based capture. The `SceneExchangeProtocol` enum reserves slots for `steer`, `outbox` and `hc_doc` without changing the record schema.
- `hc` label trust remains a same-UID discipline: any local process under the same user can write `mstar.alias`, so alias routing is a coordination mechanism, not an authentication boundary.
- `hc label` write-back is default-on and best-effort; a failed sync leaves the identity intact with `hcLabelSynced: false`, and the owner can disable sync through preferences.
- The single Mach-O, closed capability ceiling and seven-label `send_to_worker` contract remain unchanged; the native surface grows only by the bounded operations above.
