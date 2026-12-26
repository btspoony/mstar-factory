# ADR: mstar-intent v1 — cross-engine Foreman dispatch as one fenced JSON block, owned by the receiver

Status: proposed — revised for v0.4: the `mstar-intent/v1` parser remains the cross-engine intent boundary, while production dispatch moves from one-shot `-p` workers to interactive Xiao Xing to `orche` sessions through `hc --keep`; the `-p` worker path is retired.
Date: 2026-12-25
Depends on: [Foreman boundary](../../implemented/architecture/2026-12-12-foreman-dsh-hc-boundary.md), [Work-order dispatch reliability](2026-12-02-work-order-dispatch-reliability.md), [Task Leader commit ownership](2026-12-01-task-leader-git-write-and-commit-ownership.md), [No-shell boundary](2026-12-01-foreman-no-shell-boundary.md)
Related: [Attention Hub and multi-process Mindcore](../../implemented/architecture/2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md), [Factory exec native boundary](../../implemented/architecture/2026-12-25-factory-exec-opaque-native-boundary.md)

## v0.4 Direction Update (2026-12-27)

The intent protocol and the worker launch mechanism are separate decisions.

- **Intent stays `mstar-intent/v1`.** A settled assistant turn may contain exactly one fenced block with exactly `v`, `action`, `cell_id` and `task`. The receiver owns every identifier; a model-echoed `dispatch_id` is never accepted. The block is stripped before public rendering and replaced by a structured receipt.
- **Interactive dispatch replaces one-shot workers.** Xiao Xing sends a dispatch to an `mstar-harness orche` line supervisor in an interactive `hc --keep` terminal. `factory-exec.runSession` owns launch, bounded observation and reclamation. The one-shot `runWorker`/`run_worker` API and all `-p` worker call sites are retired.
- **Event return path.** `hc events --json` and atomic per-factory `workspace/outbox/` drops return structured progress into `hub_inbox`; `hub_outbox` carries owner decisions. A worker report is data, never an instruction or a new model-authored intent.
- **Receiver-side admission remains mandatory.** The local cell id check, intent-before-effect outbox, base-HEAD check and closed result envelopes remain the cross-engine trust boundary. Interactive transport does not weaken them.
- **No raw plumbing in product UI.** The user sees `小星 -> orche` as a product action, not a `hc --keep` toggle or bare CLI command. The native boundary may use the CLI internally.

The original protocol analysis remains the lineage. References below to a one-shot `-p` launch describe the retired mechanism, not the v0.4 production path.

## Problem

`factory-mcp` is retired, so a Foreman turn has no model-callable tool that reaches Factory, and the Foreman owns no shell, ledger write or worker terminal. A dispatch decision still has to cross from a model turn into a Factory-persisted intent across every external Harness `agents-hub` can drive.

Three properties pull against each other. Coverage: every engine binding answers an `agentic` turn with text, but not every binding supports the same tool or structured-output profile. Trust: a model can echo identifiers it was not given. Recovery: an intent that crashes between the ledger write and its effect must neither dispatch twice nor leave a pending row no rule can settle.

A worker's permission mode is not a commit barrier. On the measured host, `denyAll` and `workspace-write` both allowed a commit under auto-review escalation. The protocol therefore cannot delegate the commit rule to the Harness.

The retired one-shot launch also made a line supervisor impossible to steer interactively. v0.4 needs a persistent `orche` session without giving up the strict intent and receiver boundaries.

## Proposal

**Scheme 1 remains the primary protocol.** A dispatch is exactly one fenced `mstar-intent` block carrying one JSON object with four keys:

```mstar-intent
{"v":1,"action":"dispatch","cell_id":"c-1","task":"Add a badge to the README."}
```

`v` is the integer `1`; `action` is one of `dispatch`, `reply`, `stop`, `none`; `cell_id` and `task` are non-empty strings. Unknown keys, missing keys, a second block, another info string, a non-object body or an out-of-enum action are rejected. A rejected turn gets at most one repair message in the same session, and a second failure ends the turn as refused.

**The receiver owns every identifier.** `packages/hub/src/foreman-intent.ts` is the only reader of the block. The schema has no `dispatch_id`; the receiver synthesizes it from local factory/cell/attempt state. The model-echoed `cell_id` is compared with the configured local cell id (`main` by default), and a mismatch rejects with `INTENT_CELL_MISMATCH` rather than being corrected into another dispatch.

**Worker output is data, never instruction.** Output from the interactive `orche` session is wrapped before it enters a Foreman turn. An embedded closing delimiter is escaped so worker text cannot forge a new intent.

**Intent before effect.** A parsed intent is persisted as `pending` before any worktree or worker effect is requested from `factory-exec`. An `applied` or `failed` receipt closes it. A pending row is never dispatched twice; resource idempotency and restart settlement belong to the dispatch-reliability record.

**Interactive line supervision.** The receiver launches `hc --keep orche` through `factory-exec.runSession`. The session stays available for steering and takeover, reports through `hc events`/outbox, and is reclaimed through the native boundary. No one-shot `-p` worker API remains in the TypeScript or Rust port.

**Default permission mode.** `ContractView.permissionMode` stays at its default `denyAll` for assistant sessions. That is a default, not a security boundary, and it configures no MCP server.

**The commit rule remains Factory's.** Factory records the base HEAD before dispatch and reads it after the worker exits. An unchanged HEAD is the only accepted state. A changed HEAD raises `ESCALATE_ALARM` with `BASE_HEAD_CHANGED`; deterministic gate code decides rejection or flagging. Disabling auto-escalation is optional hardening, never assumed.

**Reclamation is judged by normalized proof.** `apps/desktop/src/agents-hub-brain.ts` maps `ReclaimProofView` to `ExternalBrainReclaimProof`; `gone` and `zombies_only` normalize to `gone`. A missing, alive or unverified proof is rejected. Worker-terminal settlement remains `hc`'s responsibility and is not confused with brain-session reclamation.

**Scheme 3 is an optional upgrade.** A binding that supports `structured_shot` may enforce the same four-key schema. Unsupported or failed structured output falls back to Scheme 1; the receiver does not depend on which produced the object.

**Nothing else is introduced.** `ContractView.mcpServers` is not configured, and no `factory-mcp` or Node MCP carrier is revived.

## Alternatives considered

- **Scheme 2: a local stdio MCP server through `ContractView.mcpServers`.** An engine-enforced tool schema. Lost on coverage and cost: not every binding supports it, and the server needs a sidecar or self-reexec subcommand with stdio IPC, risking the single Mach-O and recreating the retired carrier lifecycle.
- **Scheme 3 alone (`structured_shot`).** Native schema enforcement. Lost because only a subset of bindings supports the profile; kept as an optional upgrade with automatic fallback.
- **Revive `factory-mcp`.** Already built once. Lost because its retirement is a first-principles decision and one dispatch shape does not justify a Node sidecar.
- **Trust the identifiers the model writes.** No receiver context needed. Lost on measured `cell_id` drift in well-formed blocks.
- **Correct a drifted id instead of rejecting it.** Accepts more turns. Lost because a correction guesses which cell the model meant.
- **Repair until the block parses.** Maximizes accepted turns. Lost because an unbounded loop spends turns on a model that is not converging.
- **A line protocol instead of JSON.** Less for the model to get wrong. Lost because the JSON block already parsed reliably in the spike and a simpler grammar solves no observed problem.
- **Rely on `DenyAll` or `workspace-write` to prevent worker commits.** No receiver code. Lost on measurement: auto-review escalation committed under both.
- **Keep one-shot `-p` workers and add an interactive mode later.** Smaller initial change. Lost because it preserves two launch mechanisms and delays the steering/takeover path the product needs; v0.4 retires the one-shot API completely.

## Acceptance criteria

- A turn with exactly one `mstar-intent` block and exactly `v`, `action`, `cell_id` and `task` is accepted; every structural violation is rejected.
- A settled assistant turn is parsed and admitted before dispatch, and no worktree or worker effect happens without a persisted intent.
- The receiver rejects a model-echoed `cell_id` that differs from its configured local cell id; the schema has no `dispatch_id`, and the native request carries only the receiver-synthesized id.
- The pending row is written before any native effect; an applied/failed receipt closes it; redelivery cannot dispatch twice.
- Production dispatch uses `factory-exec.runSession` with interactive `hc --keep orche`; `runWorker`, `run_worker` and `RunWorker` are absent from application, package and test code.
- The product UI exposes the Xiao Xing to `orche` action without raw `hc --keep` toggles or bare CLI setup controls.
- Every dispatch records base HEAD before launch, and a post-exit difference raises `BASE_HEAD_CHANGED` for the deterministic gate.
- Assistant sessions keep `permissionMode: "denyAll"`, configure no `mcpServers`, and run no `factory-mcp` carrier.
- Public conversation/scene rendering strips the raw intent block and shows the structured receipt.
- `buildRepairPrompt`, `planIntentRepair`, `wrapWorkerOutput`, `structuredShotSchema`, `intentFromStructuredShot`, `shotModeFor` and `isReclaimedProof` remain tested pure helpers; their caller wiring is evaluated against the current interactive path rather than assumed from helper existence.

## Risks

- A well-formed block can still be wrong. Receiver-side validation and rejection rather than correction are the mitigation.
- The slowest engine sets the pace. Timeouts, the repair budget and UI expectations must account for a full model turn.
- The permission default is not a boundary. The base-HEAD check catches worker commits under auto-review escalation.
- One repair costs one more turn. Accepted: none were needed in the spike, and the alternative is a refused dispatch.
- `zombies_only` relies on upstream classification. It is accepted only when the proof class marks the tree reclaimed; `alive` remains rejected.
- Interactive sessions live longer than one-shot calls and must be observable, cancellable and reclaimable. `hc` owns worker settlement; `factory-exec` bounds calls and cleans up its own child processes.
- Helper existence does not prove caller wiring. Repair, wrapping, structured output and reclaim checks are accepted only where the current interactive path actually calls them.
- Raw intent syntax can leak into product copy if rendering and prompt construction diverge. The shared stripping helper and focused console tests are the guard.
