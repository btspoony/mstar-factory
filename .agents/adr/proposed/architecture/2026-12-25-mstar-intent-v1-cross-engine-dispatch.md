# ADR: mstar-intent v1 — cross-engine Foreman dispatch as one fenced JSON block, owned by the receiver

Status: proposed — the direction is owner-approved and the 2026-12-25 spike parsed nine of nine first turns with zero repairs, but the parser, the intent-before-effect outbox and the `SingleProcessHub` wiring are not built
Date: 2026-12-25
Depends on: `proposed/architecture/2026-12-12-foreman-dsh-hc-boundary.md`, `proposed/architecture/2026-12-02-work-order-dispatch-reliability.md`, `proposed/architecture/2026-12-01-task-leader-git-write-and-commit-ownership.md` (A-13), `proposed/architecture/2026-12-01-foreman-no-shell-boundary.md` (A-10)
Related: `proposed/architecture/2026-12-25-factory-exec-opaque-native-boundary.md` — the only path a `dispatch` intent takes to a worktree or a worker

## Problem

`factory-mcp` is retired and deleted (`proposed/architecture/2026-12-24-agents-hub-external-brain-runtime.md`), so a Foreman turn has no model-callable tool that reaches Factory, and the Foreman owns no shell, no ledger write and no worker terminal (A-10). A dispatch decision still has to cross from a model turn into a Factory-persisted intent, across every external Harness `agents-hub` can drive, with no per-Harness setup.

Three properties pull against each other. Coverage: every engine binding answers an `agentic` turn with text, but `dsh` and `pi-rpc` report `protocol_unsupported` for `ContractView.mcpServers`, and only three bindings support a `structured_shot` profile. Trust: a model echoes identifiers it was not given — in the 2026-12-25 spike `pi` returned a well-formed block naming `cell_id` `c-2` in three of three turns when the prompt said `c-1`. Recovery: an intent that crashes between the ledger write and its effect must neither dispatch twice nor leave a pending row no rule can settle (`proposed/architecture/2026-12-02-work-order-dispatch-reliability.md`).

One measured fact shapes the rest: a worker's permission mode is not a commit barrier. On the host measured, `permissionMode: "denyAll"` and the `workspace-write` sandbox both let a worker commit, so the protocol cannot delegate the commit rule to the Harness (A-13).

## Proposal

**Scheme 1 is the primary protocol.** A dispatch is exactly one fenced block in the `agentic` text, with the info string `mstar-intent`, carrying one JSON object with exactly four keys:

```mstar-intent
{"v":1,"action":"dispatch","cell_id":"c-1","task":"Add a badge to the README."}
```

`v` is the integer `1`; `action` is one of `dispatch`, `reply`, `stop`, `none`; `cell_id` and `task` are non-empty strings. Anything else is rejected: an unknown key, a missing key, a second `mstar-intent` block, a block with another info string, a body that is not one object, or an `action` outside the enum. A rejected turn gets at most one repair message in the same session — the schema restated, once — and a second failure ends the turn as a refused intent; there is no third attempt.

**The receiver owns every identifier.** `foreman-intent.ts` (`packages/hub/src/foreman-intent.ts`, pure TypeScript) is the only reader of the block. It validates every handle and id against the local dispatch context `mstar-store` holds for that Foreman turn — the cells the turn was shown and the open attempt of each — and overrides them from that context; an id a model echoes is never trusted. A `cell_id` or `dispatch_id` that names no open cell of that turn is a mismatch, and a mismatch rejects the intent; it is never corrected into a different dispatch.

**Worker output is data, never instruction.** Text a worker produces is wrapped in explicit delimiters before it enters a Foreman turn, and an embedded closing delimiter in the worker's text is escaped, so a worker cannot end its own block and forge a `mstar-intent`.

**Intent before effect.** A parsed intent is persisted as a `pending` row before any worktree or worker effect is requested from `factory-exec`, and closed by an `applied` or `failed` receipt. A `pending` row is never dispatched twice: the resource side is fenced by the `(dispatch_id, intent_type)` idempotency keys and the replay loop of the dispatch-reliability record, and a restart settles the row instead of dispatching again.

**Default permission mode.** `ContractView.permissionMode` stays at its default `"denyAll"` for every Foreman session: it keeps `acp`, `claude` and `codex` from calling local tools on their own and adds no per-Harness configuration. It is a default, not a security boundary.

**The commit rule is the factory's (A-13).** Measured on 2026-12-25: `permissionMode: "denyAll"` and `workspace-write` are not a commit barrier when the host Codex runs `approval_policy=on-request` with `approvals_reviewer=auto_review` — both a direct `codex exec` and an `agents-hub` session under `DenyAll` escalated and committed. The factory therefore records the worker's base HEAD before dispatch and deterministically enforces the delta when the worker exits: an unchanged HEAD is the only accepted state, and a changed one raises `ESCALATE_ALARM` with code `BASE_HEAD_CHANGED` for the gate to reject or flag. Disabling auto-escalation is an optional hardening, never assumed.

**Reclamation is judged by class, not by one literal state.** A closed `agents-hub` session counts as reclaimed only when `ReclaimProof.class` is `Reclaimed` and `tree_exit` is `gone` or `zombies_only` — the spike returned `gone` for `dsh` and `zombies_only` for `codex` and `pi`, with no `Alive` orphan — and is rejected when the class is `Alive` or the proof is missing or unverified.

**Scheme 3 is an optional upgrade.** On a binding that supports the `structured_shot` profile, Factory may send the same turn as a `StructuredShotTask` with an `outputSchema` of exactly the four keys (`additionalProperties: false`, all four required), so the engine enforces the shape itself. The upgrade is optional and falls back to scheme 1 automatically when a binding does not support the profile or the call fails; the receiver does not depend on which of the two produced the object.

**Nothing else is introduced.** `ContractView.mcpServers` is not configured, and no `factory-mcp` or other Node MCP carrier is revived; this decision adds no MCP server.

**Why scheme 1 covers every binding.** It asks only that a binding return text from an `agentic` turn, which all twenty-six bindings do. Scheme 2 would reach about twenty-four and at the cost of a sidecar process, and scheme 3 reaches three.

**Spike evidence (2026-12-25).** Three engines — `codex` and `dsh` over `native_sdk`, `pi` over `pi-rpc` — each ran three turns against the same prompt: nine of nine parsed on the first attempt, zero repairs, every `action` `dispatch`. `codex` under its current `xhigh` reasoning configuration took about 118 seconds per turn, against roughly six for `dsh` and two for `pi`.

## Alternatives considered

- **Scheme 2: a local stdio MCP server through `ContractView.mcpServers`.** An engine-enforced tool schema. Lost on coverage and cost: `dsh` and `pi-rpc` report `protocol_unsupported`, `codex` accepts stdio only, and the server needs a sidecar or a self-reexec subcommand with stdio IPC, which risks the single Mach-O and recreates the lifecycle `factory-mcp` was retired for.
- **Scheme 3 alone (`structured_shot`).** Native schema enforcement. Lost because only three of twenty-six bindings support the profile; kept as an optional upgrade with automatic fallback.
- **Revive `factory-mcp`.** Already built once. Lost because its retirement is a first-principles decision in the external-brain record, and one dispatch shape does not justify a Node sidecar.
- **Trust the identifiers the model writes.** No receiver context needed. Lost on evidence: `pi` drifted `cell_id` to `c-2` in three of three well-formed blocks.
- **Correct a drifted id instead of rejecting it.** Accepts more turns. Lost because a correction guesses which cell the model meant; the turn is refused and asked again.
- **Repair until the block parses.** Maximizes accepted turns. Lost because an unbounded loop spends turns on a model that is not converging; one repair was enough in the spike (none were needed) and bounds the cost.
- **A line protocol instead of JSON.** Less for the model to get wrong. Lost because the JSON block already parsed nine of nine; a simpler grammar solves a problem the spike did not observe.
- **Rely on `DenyAll` or `workspace-write` to keep a worker from committing.** No receiver code. Lost on measurement: the host `auto_review` escalation committed under both (A-13).

## Acceptance criteria

- A turn with exactly one `mstar-intent` block whose object has exactly `v` (`1`), `action` (in the enum), `cell_id` and `task` (non-empty strings) is accepted; an unknown key, a missing key, a second block, another info string, a non-object body or an out-of-enum `action` is rejected.
- A rejected turn receives at most one repair message; a second rejection ends the turn with a refused intent and no effect.
- The receiver validates every handle and id against the `mstar-store` dispatch context of the turn and overrides them from it; an id naming no open cell rejects the intent, and no handle or id a model echoed reaches `factory-exec`.
- The `pending` row is written before any worktree or worker effect is requested, and an `applied` or `failed` receipt closes it; a crash between the write and the effect leaves a row the restart settles without a second dispatch.
- Worker text enters a Foreman turn wrapped in delimiters, and an embedded closing delimiter is escaped.
- Every dispatch records the worker's base HEAD before the worker starts; a HEAD that differs after exit raises `BASE_HEAD_CHANGED` and the gate rejects or flags the delta, on a host whose Codex uses `approval_policy=on-request` with `approvals_reviewer=auto_review` as well as on one that does not.
- `ContractView.permissionMode` is `"denyAll"` for every Foreman session; no session configures `mcpServers`; no `factory-mcp` carrier exists in the tree.
- On a binding with `structured_shot` the same turn can be sent with the four-key `outputSchema`, and an unsupported binding or a failed call falls back to scheme 1 without a refused intent.
- A closed `agents-hub` session counts as reclaimed only when `ReclaimProof.class` is `Reclaimed` with `tree_exit` `gone` or `zombies_only`; `Alive`, a missing proof or an unverified one is rejected.

## Risks

- **A well-formed block can still be wrong.** The spike's `cell_id` drift passed every structural check; the receiver-side context check is the mitigation, and it rejects rather than corrects.
- **The slowest engine sets the pace.** About 118 seconds per `codex` turn under the current `xhigh` configuration; timeouts, the repair budget and UI expectations are sized for it, and the per-turn cost is visible to the owner.
- **The permission default is not a boundary.** On a host with `auto_review`, a worker can commit; the base-HEAD check is what catches it (A-13).
- **One repair is one more turn.** A rejected first parse costs a full model turn on the slowest engine. Accepted: none were needed in the spike, and the alternative is a refused dispatch.
- **`zombies_only` rests on an upstream classification.** Accepting it relies on `agents-hub` classifying a `zombies_only` tree whose cleanup is done as `Reclaimed`; `Alive` is still rejected, and a recurrence is reported upstream.
- **Two earlier records say `tree_exit == Gone` literally.** `proposed/architecture/2026-12-12-foreman-dsh-hc-boundary.md` and `proposed/architecture/2026-12-24-agents-hub-external-brain-runtime.md` were not revised here; their criterion holds under the class reading, and aligning their wording is a follow-up.
