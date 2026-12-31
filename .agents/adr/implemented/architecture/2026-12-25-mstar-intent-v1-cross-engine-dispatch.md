# ADR: mstar-intent v1 — cross-engine Foreman dispatch as one fenced JSON block, owned by the receiver

Status: implemented — the 4-key `mstar-intent/v1` parser/admission boundary, receiver-owned ID synthesis, interactive `hc --keep` `factory-exec.runSession` dispatch and `ReclaimProof` checks are shipped; overturned `BASE_HEAD_CHANGED` and zero-MCP claims are removed because `mstar-harness` owns commits and the companion `mstar-factory-mind` stdio MCP binary exists
Date: 2026-12-25
Depends on: [Foreman boundary](2026-12-12-foreman-dsh-hc-boundary.md), [Work-order dispatch reliability](../../rejected/architecture/2026-12-02-work-order-dispatch-reliability.md), [Task Leader commit ownership](../../rejected/architecture/2026-12-01-task-leader-git-write-and-commit-ownership.md), [No-shell boundary](../../rejected/architecture/2026-12-01-foreman-no-shell-boundary.md)
Related: [Attention Hub and multi-process Mindcore](2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md), [Factory exec native boundary](2026-12-25-factory-exec-opaque-native-boundary.md)

## Problem

`factory-mcp` is retired, so a Foreman turn has no Factory-mutation MCP tool and owns no shell, ledger write or worker terminal. A dispatch decision still has to cross from a model turn into a Factory-persisted intent across every external Harness `agents-hub` can drive.

Three properties pull against each other: coverage across diverse engine bindings that all return text but differ in structured-output/tool support; trust against model-echoed or drifted identifiers; and recovery so a crash between ledger persistence and native effect never dispatches twice.

In addition, earlier one-shot `-p` worker launches prevented interactive steering and takeover of a line supervisor. The runtime needs a persistent `orche` session without weakening the strict intent and receiver boundaries.

## Decision

The cross-engine dispatch boundary uses one fenced `mstar-intent/v1` JSON block parsed and admitted exclusively by the receiver, paired with interactive `hc --keep` session dispatch.

- **Closed four-key intent schema:** a settled assistant turn may carry at most one fenced `mstar-intent` block containing exactly `v` (integer `1`), `action` (`dispatch`, `reply`, `stop` or `none`), `cell_id` and `task` (non-empty strings):
  ```mstar-intent
  {"v":1,"action":"dispatch","cell_id":"c-1","task":"Add a badge to the README."}
  ```
  Unknown keys, missing keys, multiple blocks, wrong info strings, non-object bodies and out-of-enum actions are rejected. The raw block is stripped before public rendering and replaced by a structured receipt.
- **Receiver owns every identifier:** `packages/hub/src/foreman-intent.ts` is the sole parser and admission module. The schema omits `dispatch_id`; the receiver synthesizes it locally from factory/cell/attempt state. A model-echoed `cell_id` that mismatches the configured local cell id rejects with `INTENT_CELL_MISMATCH` rather than being auto-corrected.
- **Intent before effect:** parsed intents are persisted as `pending` before any worktree or worker effect is requested through `factory-exec`, then closed with `applied` or `failed`. Redelivery never dispatches a pending row twice.
- **Interactive `hc --keep` dispatch:** production dispatch launches interactive `hc --keep` `orche` sessions via `factory-exec.runSession`. The retired one-shot `runWorker` / `run_worker` `-p` worker API is removed. Worker output is wrapped as data (escaping embedded closing delimiters) so worker text cannot forge a new intent.
- **Commit ownership belongs to `mstar-harness`:** Factory no longer claims or enforces `BASE_HEAD_CHANGED` alarms against normal `mstar-harness` orchestrator commits. `hc` owns multi-machine terminals, labels and message channels; `mstar-harness` owns plans, worktrees, checkpoints, `pm`/`mgr`/`drt` dispatch, commits and PRs.
- **Reclamation proof:** `apps/desktop/src/agents-hub-brain.ts` normalizes `ReclaimProofView` into `ExternalBrainReclaimProof`, mapping `gone` and `zombies_only` to `gone`. Missing, `alive` or unverified proofs are rejected.
- **Permission default and optional structured output:** assistant sessions default to `ContractView.permissionMode: "denyAll"`. Bindings supporting `structured_shot` may emit the same four-key object and fall back to the fenced JSON block.
- **Companion Mindcore MCP distinction:** `factory-mcp` remains retired and no Factory-dispatch MCP server is mounted in `ContractView.mcpServers`. Separately, the companion pure-Rust `mstar-factory-mind` stdio MCP binary exists under `.app/Contents/MacOS/mstar-factory-mind` to provide multi-process memory access (`recall`, `knowledge_read`, `capture`) for concurrent `hc` terminals.

## Alternatives considered

- **Mount a Factory-dispatch stdio MCP server in `ContractView.mcpServers`.** Gives an engine-enforced tool schema, but not every engine binding supports it and it recreates the retired `factory-mcp` dispatch carrier lifecycle. Rejected.
- **Use `structured_shot` exclusively.** Native schema enforcement, but only a subset of bindings supports the profile. Kept as an optional upgrade with automatic fallback to `mstar-intent/v1`.
- **Trust or auto-correct model-written identifiers.** Accepts more malformed turns, but measured `cell_id` drift makes guessing which cell the model meant unsafe. Rejected.
- **Unbounded repair loop.** Maximizes parse success, but spends turns on non-converging output. Rejected in favor of at most one repair turn before refusal.
- **Keep one-shot `-p` workers alongside interactive mode.** Preserves two launch mechanisms and delays steering/takeover support. Rejected; `factory-exec.runSession` replaces it.
- **Enforce `BASE_HEAD_CHANGED` in Factory.** Overturned because `mstar-harness` orchestrators legitimately own worktree commits and PRs; raising commit alarms against normal orchestrator work produced false positives. Rejected.

## Consequences

- **Uniform cross-engine dispatch trust boundary:** every engine binding drives dispatch through the same four-key `mstar-intent/v1` contract with receiver-owned IDs, intent-before-effect persistence and public-rendering stripping.
- **Interactive supervision and reclamation:** `factory-exec.runSession` keeps `orche` sessions steerable and observable via `hc events` and `workspace/outbox/`, while `ReclaimProof` gates brain-session teardown.
- **Clear separation between dispatch and memory MCP:** no Factory-mutation MCP server is configured on assistant sessions (`ContractView.mcpServers` remains unused), while concurrent `hc` terminals retain least-privilege Mindcore access via the bundled `mstar-factory-mind` stdio MCP binary.
- **No false commit-ownership alarms:** moving commit gating to `mstar-harness` eliminates the overturned `BASE_HEAD_CHANGED` assumption from Factory's receiver layer.
- **Ongoing obligations:** helper existence (`buildRepairPrompt`, `planIntentRepair`, `wrapWorkerOutput`, `structuredShotSchema`, `intentFromStructuredShot`, `shotModeFor`, `isReclaimedProof`) must remain wired in the interactive path and covered by tests, and `zombies_only` acceptance relies on accurate upstream process-tree classification.
