# ADR: mstar-intent v1 — cross-engine Foreman dispatch as one fenced JSON block, owned by the receiver

Status: proposed — owner-approved, built at `05e97d98`, and aligned with v0.3 Attention Hub (`OD-002`): the strict `mstar-intent/v1` parser, receiver-side admission, intent-before-effect outbox, A-13 base-HEAD helpers, and reclamation/repair/wrapping/`structured_shot` helpers are tested exports of `packages/hub/src/foreman-intent.ts`; the hub wires turns into parse, admission, dispatch, and base-HEAD gating. Deferred: turn repair loop, `structured_shot` profile execution, worker-output wrapping at hand-off, `isReclaimedProof` call site at session close, reconciliation sweep, residue cleanup UI, full `dispatch_id` fencing, commit/push/PR automation, takeover polish, and v0.3 interactive `hc` `orche` dispatch.
Date: 2026-12-25
Depends on: `proposed/architecture/2026-12-12-foreman-dsh-hc-boundary.md`, `proposed/architecture/2026-12-02-work-order-dispatch-reliability.md`, `proposed/architecture/2026-12-01-task-leader-git-write-and-commit-ownership.md` (A-13), `proposed/architecture/2026-12-01-foreman-no-shell-boundary.md` (A-10)
Related: [v0.3 Attention Hub and multi-process Mindcore](2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md) — Hub chief assistant, `hub_inbox`/`hub_outbox`, and interactive `hc` `orche` direction; `proposed/architecture/2026-12-25-factory-exec-opaque-native-boundary.md` — the only path a `dispatch` intent takes to a worktree or a worker

## v0.3 Direction Update (2026-12-25)

Under [2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md](2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md):

- **Shipped v0.2 (`05e97d98`) vs proposed v0.3:** today `apps/desktop/src/single-process-hub.ts` dispatches single-cell (`main` default) one-shot `-p` workers through `factory-exec` (`apps/desktop/ext/factory-exec/src/hc.rs`, which already accepts optional `keep: bool` for `--keep`). Proposed v0.3 moves line supervision to interactive `hc` `orche` sessions (automatic `--keep`, Codex `--no-daemon`, `first_message.sent` confirmation) with `hc events --json --label owner_app=mstar-factory` and atomic `${dataDir}/factories/<id>/workspace/outbox/` drops ingested into `mstar-store` `hub_inbox`.
- **`ExternalBrainReclaimProof` contract (exact shipped types):** `packages/hub/src/external-brain-port.ts` exports `ExternalBrainReclaimProof { readonly pgid: number | null; readonly treeState: "gone" | "alive" | "unverified" | null }`. `apps/desktop/src/agents-hub-brain.ts` maps `ReclaimProofView` into that shape (`"gone"` and `"zombies_only"` → `"gone"`, `"alive"` → `"alive"`, anything else → `"unverified"`, `pgid: null`). `isReclaimedProof` in `packages/hub/src/foreman-intent.ts` remains a tested helper whose `ReclaimProofLike` accepts `class` / `tree_exit` and is not yet called at session close.
- **Native module baseline:** `apps/desktop/nsh.json` ships four native dependencies (`updater-native`, `mstar-store`, `agents-hub-nshm` `0.3.0` with `all-drivers`, `factory-exec`). `mindcore-nshm` is planned for Track V1 under the 5-point FS boundary record in the v0.3 master ADR.
- **Cross-reference alignment:** `2026-12-24-agents-hub-external-brain-runtime.md` is now aligned with `ExternalBrainReclaimProof` / `ReclaimProofView`.

The original 2026-12-25 decision text below is preserved for lineage.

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

**The receiver owns every identifier.** `foreman-intent.ts` (`packages/hub/src/foreman-intent.ts`, pure TypeScript) is the only reader of the block. The schema has no `dispatch_id` field, so the receiver never takes one from a model: it synthesizes the `dispatch_id` locally as `<factoryId>/<cellId>/<attemptNo>`, with `attemptNo` one more than the highest attempt among the prior intent rows of that factory and cell. The one id a model echoes, `cell_id`, is compared with the local cell id the receiver is configured with — `main` by default, overridable through `intentCellId` — and any other value rejects the intent with `INTENT_CELL_MISMATCH`; a mismatch is never corrected into a different dispatch. No store-backed open-cell or open-attempt lookup backs that comparison in this track, so it fences the cell id only, and the full `dispatch_id` fencing is deferred.

**Worker output is data, never instruction.** Text a worker produces is wrapped in explicit delimiters before it enters a Foreman turn, and an embedded closing delimiter in the worker's text is escaped, so a worker cannot end its own block and forge a `mstar-intent`.

**Intent before effect.** A parsed intent is persisted as a `pending` row before any worktree or worker effect is requested from `factory-exec`, and closed by an `applied` or `failed` receipt. A `pending` row is never dispatched twice: the resource side is fenced by the `(dispatch_id, intent_type)` idempotency keys and the replay loop of the dispatch-reliability record, and a restart settles the row instead of dispatching again.

**Default permission mode.** `ContractView.permissionMode` stays at its default `"denyAll"` for every Foreman session: it keeps `acp`, `claude` and `codex` from calling local tools on their own and adds no per-Harness configuration. It is a default, not a security boundary.

**The commit rule is the factory's (A-13).** Measured on 2026-12-25: `permissionMode: "denyAll"` and `workspace-write` are not a commit barrier when the host Codex runs `approval_policy=on-request` with `approvals_reviewer=auto_review` — both a direct `codex exec` and an `agents-hub` session under `DenyAll` escalated and committed. The factory therefore records the worker's base HEAD before dispatch and deterministically enforces the delta when the worker exits: an unchanged HEAD is the only accepted state, and a changed one raises `ESCALATE_ALARM` with code `BASE_HEAD_CHANGED` for the gate to reject or flag. Disabling auto-escalation is an optional hardening, never assumed.

**Reclamation is judged by class, not by one literal state.** A closed `agents-hub` session counts as reclaimed only when `ReclaimProof.class` is `Reclaimed` and `tree_exit` is `gone` or `zombies_only` — the spike returned `gone` for `dsh` and `zombies_only` for `codex` and `pi`, with no `Alive` orphan — and is rejected when the class is `Alive` or the proof is missing or unverified. The `tree_exit` is read in either form `agents-hub` returns it, a string or an object with a `state` field, and `zombies_only` counts as `gone`.

**Scheme 3 is an optional upgrade.** On a binding that supports the `structured_shot` profile, Factory may send the same turn as a `StructuredShotTask` with an `outputSchema` of exactly the four keys (`additionalProperties: false`, all four required), so the engine enforces the shape itself. The upgrade is optional and falls back to scheme 1 automatically when a binding does not support the profile or the call fails; the receiver does not depend on which of the two produced the object.

**Nothing else is introduced.** `ContractView.mcpServers` is not configured, and no `factory-mcp` or other Node MCP carrier is revived; this decision adds no MCP server.

**Why scheme 1 covers every binding.** It asks only that a binding return text from an `agentic` turn, which all twenty-six bindings do. Scheme 2 would reach about twenty-four and at the cost of a sidecar process, and scheme 3 reaches three.

**Spike evidence (2026-12-25).** Three engines — `codex` and `dsh` over `native_sdk`, `pi` over `pi-rpc` — each ran three turns against the same prompt: nine of nine parsed on the first attempt, zero repairs, every `action` `dispatch`. `codex` under its current `xhigh` reasoning configuration took about 118 seconds per turn, against roughly six for `dsh` and two for `pi`.

**What is built.** `packages/hub/src/foreman-intent.ts` exports, each covered by its own tests: the strict parser (`parseMstarIntent`), receiver-side admission (`admitIntent`), the intent-before-effect outbox (`runIntentOutbox` over the `pending`, `applied` and `failed` rows), the A-13 base-HEAD helpers (`recordBaseHead`, `readBaseHead`, `enforceBaseHeadDelta`), `isReclaimedProof`, `wrapWorkerOutput`, the repair prompt (`buildRepairPrompt`, `planIntentRepair`) and the `structured_shot` helpers (`structuredShotSchema`, `intentFromStructuredShot`, `shotModeFor`). `packages/hub/src/foreman-resident.ts` puts the protocol instruction into the Foreman prompt, and `apps/desktop/src/single-process-hub.ts` wires the settled turn into that path — its reply text is parsed and admitted, a `dispatch` block is dispatched through `dispatchIntent`, and any other action is recorded as an applied intent with no effect — and runs the base-HEAD gate (`verifyWorkerHead`) from the worker panel's status and reclaim actions, which raises `BASE_HEAD_CHANGED` when the worktree HEAD has moved from the recorded base.

**What is deferred to a later track.** Four seams have a tested helper and no caller: the turn repair loop (the hub passes no `repair`, so a rejected block ends the turn without the one repair message), `structured_shot` profile execution (no session is opened with the profile), worker-output wrapping at the Foreman hand-off (`wrapWorkerOutput` is not called there) and `ReclaimProof` judging at `agents-hub` session close (`isReclaimedProof` is not called there). For those four the rules above are the contract the helpers already implement, not behaviour the product exercises yet.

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

**Built**

- A turn with exactly one `mstar-intent` block whose object has exactly `v` (`1`), `action` (in the enum), `cell_id` and `task` (non-empty strings) is accepted; an unknown key, a missing key, a second block, another info string, a non-object body or an out-of-enum `action` is rejected.
- A settled Foreman turn is parsed and admitted before any dispatch, and no worktree or worker effect happens without a persisted intent; the settled-reply cases in `apps/desktop/src/single-process-hub.test.ts` cover a reply with a `dispatch` block, one with no block, and one whose action is `reply`.
- The receiver compares the model-echoed `cell_id` with its configured local cell id (default `main`, overridable through `intentCellId`) and rejects any other value with `INTENT_CELL_MISMATCH`; the schema has no `dispatch_id` field, and the `dispatch_id` that reaches `factory-exec` is the one the receiver synthesizes as `<factoryId>/<cellId>/<attemptNo>` from the prior intent rows of that factory and cell, never one a model echoed. No store-backed open-cell lookup backs the comparison; the full `dispatch_id` fencing is deferred.
- The `pending` row is written before any worktree or worker effect is requested, an `applied` or `failed` receipt closes it, and a `pending` row is never dispatched twice (`INTENT_PENDING`); `apps/desktop/src/single-process-hub.test.ts` and `apps/desktop/src/hc-worker.integration.test.ts` observe that row, and the recorded base HEAD, inside `createWorktree` and `runWorker`.
- Every dispatch records the worker's base HEAD before the worker starts, and the base-HEAD gate raises `BASE_HEAD_CHANGED` when the worktree HEAD differs afterwards, on a host whose Codex uses `approval_policy=on-request` with `approvals_reviewer=auto_review` as well as on one that does not; what the gate then does with that delta is defined by A-13.
- `ContractView.permissionMode` is `"denyAll"` for every Foreman session; no session configures `mcpServers`; no `factory-mcp` carrier exists in the tree.

**Built as tested library exports; their seams are deferred to a later track**

- `buildRepairPrompt` and `planIntentRepair` produce the one repair message a rejected turn is allowed; no turn loop sends it yet, so a rejected block ends the turn with a refused intent and no effect.
- `wrapWorkerOutput` wraps worker text in the delimiters and escapes an embedded closing delimiter; the Foreman hand-off does not call it yet.
- `structuredShotSchema`, `intentFromStructuredShot` and `shotModeFor` implement the scheme 3 request and its fallback to scheme 1; no session runs the `structured_shot` profile yet.
- `isReclaimedProof` accepts `class == Reclaimed` with `tree_exit` `gone` or `zombies_only` and rejects `Alive`, a missing proof or an unverified one; `agents-hub` session close does not call it yet.
- `pendingIntents` lists a `pending` row left by a crash, and the outbox refuses to dispatch it twice; no restart loop settles it yet, which is the replay loop of `proposed/architecture/2026-12-02-work-order-dispatch-reliability.md`.

## Risks

- **A well-formed block can still be wrong.** The spike's `cell_id` drift passed every structural check; the receiver-side cell-id check is the mitigation, and it rejects rather than corrects.
- **The slowest engine sets the pace.** About 118 seconds per `codex` turn under the current `xhigh` configuration; timeouts, the repair budget and UI expectations are sized for it, and the per-turn cost is visible to the owner.
- **The permission default is not a boundary.** On a host with `auto_review`, a worker can commit; the base-HEAD check is what catches it (A-13).
- **One repair is one more turn.** A rejected first parse costs a full model turn on the slowest engine. Accepted: none were needed in the spike, and the alternative is a refused dispatch.
- **`zombies_only` rests on an upstream classification.** Accepting it relies on `agents-hub` classifying a `zombies_only` tree whose cleanup is done as `Reclaimed`; `Alive` is still rejected, and a recurrence is reported upstream.
- **Earlier record alignment:** `proposed/architecture/2026-12-24-agents-hub-external-brain-runtime.md` previously stated `tree_exit == Gone` literally and has been aligned to `ReclaimProofView` → `ExternalBrainReclaimProof` (`treeState === "gone"`, normalizing `"gone"` and `"zombies_only"`).
- **Four seams are helpers without callers.** Until the turn repair loop, the `structured_shot` profile, the worker-output wrapping and the session-close `ReclaimProof` judging are wired, a malformed block ends the turn unrepaired, worker text reaches the Foreman unwrapped, and a closed `agents-hub` session is not judged by `isReclaimedProof`. Each helper exists and is tested, so closing a seam is a call-site change, not new logic.
