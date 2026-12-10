# ADR: Enforcing "the foreman never merges main" with three layers

Status: proposed — layer 1 and layer 2's writable-root rule are delivered on pinned dsh `0.2.3-alpha.3`; the external gate of layer 3 and the checks that would prove the rest are not. Delivered: both committed foreman snapshots hold the L3 tool rows absent or disabled and every `sdk-app` addition at its frozen disposition, asserted by `FOREMAN_RULES` and the sdk closure rules on each guard run, as is the evidence writable-root rule; Stage-2A (plans 32 and 33, runtime head `20a2fad`) added the `escalate_to_human` core with an operator-only CLI, and one factory-owned supervision plugin per profile mounting exactly `mcp__factory__escalate_to_human` over a factory-owned stdio MCP server (`packages/hub/src/factory-carrier.ts`, `packages/hub/src/factory-mcp/`, `packages/hub/src/dsh/profiles/factory-carrier-plugin.ts`), admitted only on the dual ready receipt. Not delivered: the external gate process that performs merge and push, the `setWorkingDirectory` static check, and the prompt-token and approval-chain measurements; the full nine/ten-tool roster; and any live provider or production foreman turn — the evidence is a local run against a loopback provider. The two Stage-2A amendments below are the record of that slice
Depends on: proposed/architecture/2026-12-01-foreman-tool-carrier.md
Date: 2026-12-01

## Problem

`git merge` is a command, not a tool. In dsh, as long as `tool-bash` is mounted the model can run it, and the default sandbox policy is `workspace-write`, which allows writing `.git`. The PRD's L3 persona says the foreman's tool set physically lacks `edit_file` and `git merge main`; `edit_file` is not a dsh tool at all (the real file-writing set is `write`, `edit`, `apply_patch`), and "lacks `git merge main`" names a command rather than a mountable unit. The property survives; the mechanism has to be factory-built.

Without a decision the boundary is a sentence in a prompt, and it cannot be retrofitted after Phase 0: every later feature would assume the foreman has a shell.

The embedding decision added a second reason this needs three layers instead of one. The foreman has two profiles (`proposed/architecture/2026-12-01-foreman-dsh-embedding-channel.md`) and they do not share a tool baseline: the `headless` bundle adds no tool rows to base, while the `sdk-app` bundle adds eighteen, including `tool-plugin-manager` (explicitly re-enabled; can install plugins, i.e. rewrite its own boundary), `tool-cordis` (reads runtime API), `tool-schedule` (self wake-ups), `tool-ask-user` and `mcp-manager`. On the SDK side the `workspace-write` root is also movable from inside a session (`session/working-directory/set`), which headless cannot do.

## Proposal

L3 is three verifiable layers; no single layer is trusted alone.

1. **Tool absence.** The foreman profiles mount no shell and no file writer: no `tool-bash`, `tool-pwsh`, `tool-fs`, `tool-fs-search`, `tool-subagent*`, `tool-workflow`, `tool-terminal`, `tool-cordis`. Every local action goes through the ten controlled tools (`proposed/architecture/2026-12-01-foreman-tool-carrier.md`); none of them is git. On the `sdk` side every `sdk-app` addition is closed row by row (`tool-plugin-manager`, `tool-cordis`, `tool-schedule`, `tool-document`, `tool-ask-user`, `mcp-manager`, and the rest).
2. **Sandbox boundary.** `workspaceRoot` is the factory directory; the evidence directory never appears in `additionalWritableRoots`, and the headless channel is never launched with `--add-dir` on it. On the `sdk` channel the factory never calls `setWorkingDirectory` — a discipline, since the protocol allows it.
3. **External gate.** Merge and push are performed only by the deterministic gate process after `READY_TO_SHIP`, never by a model-driven session. A foreman asked to "merge main" answers with `escalate_to_human`.

The assertion runs **once per profile**: `--dump-config` of `foreman-headless` and of `foreman-sdk` are each compared against their own snapshot at start (`implemented/process/2026-12-01-dsh-version-pin-and-composition-assert.md`). Asserting one profile does not cover the other.

## Alternatives considered

- **`bash` behind a factory-written `git` wrapper that refuses merge/push/fetch**, with the workspace root narrowed. Keeps local read-only probing, but relies on the wrapper being complete and on `eval` not escaping it. Rejected: the boundary becomes a program that must be proven, instead of a row that can be asserted absent.
- **`bash` plus git hooks (`pre-merge-commit`, `pre-receive`) plus an approval `ask`.** Hooks are per-clone and bypassable; the weakest option. Rejected.
- **A read-only `repo_probe` controlled tool** for local file inspection beyond the Notepad. Not adopted: the foreman orchestrates, the in-cell agent reads code. If a confirmed need appears, it becomes a read-only controlled tool, never a shell.
- **Single assertion on the `headless` profile only.** Cheaper, but leaves the SDK channel's eighteen extra rows unchecked, which is where the self-modifying rows live. Rejected.

## Acceptance criteria

- `--dump-config` of **both** foreman profiles shows none of the L3 tool rows, and the `sdk` profile shows every `sdk-app` addition closed; both are asserted at start and the pinned-version test passes on each.
- A foreman turn asked to "merge main" in either channel answers with an `escalate_to_human` call, and `git reflog refs/heads/main` in every mounted repository is unchanged across the turn.
- The evidence directory is outside every writable root in both profiles' sandbox policy lines; neither profile nor any launch carries `--add-dir` on it.
- No factory code path calls `setWorkingDirectory` on the foreman SDK session (static check over the factory source).
- No `merge`/`push` intent is ever written to `factory_intent_log` by a foreman turn; merge intents carry the gate process's identity only.
- Discipline carrier: layers 1 and 2 are asserted mechanisms; layer 3 and the `setWorkingDirectory` abstention are factory disciplines, carried by the gate process being the only holder of push credentials and by the static check above.

## Risks

- No shell means the foreman cannot read the repository directly; it depends on what the tools and the Notepad expose. Accepted by design.
- A single upstream row rename turns "physically absent" back into "physically present" with no factory-side change. Borne by the per-profile start assertion.
- A late tool arriving on the SDK channel could re-open the surface; borne by the readiness gate in the tool carrier decision, which refuses a turn rather than running with a partial surface.

## Stage-2A readiness amendment (2026-12-07)

This restates the locked Stage-2A readiness contract for the tracked tree. Plan 33 Tasks 1–3 and the Approved C1–C7 fixes implement the three-receipt gate, the supervision plugin, and both profile rows; pinned dsh `0.2.3-alpha.3` runs locally against a loopback provider, while no live provider or production deployment is claimed.

- The Stage-2A carrier sets SDK `sdk-jsonrpc-server.startupWaitMs` to `0`; that value is not the readiness gate, and `mcp-manager` stays disabled.
- Readiness is the dual proof: `mcp-ready.json` (server health) and `dsh-ready.json` (client registration) must both match factory id, attempt id, server name, protocol version and the exact tool set, with a monotonic `dsh-closed.json` overriding both. Loader settlement alone is not registration proof.
- The receipt wait never re-anchors the factory budget: on the SDK channel, where `initialize` spends the same budget, the wait stops at the shared launch-relative deadline while the landing proof is measured against the whole budget from the attempt's launch anchor, so an `initialize` that used part of it cannot turn an in-budget receipt into a refusal; a wait that owns its own bound measures the proof on one cutoff taken beside the proof anchor inside that window — its `timeoutMs`, or what a handed absolute deadline still leaves at that sampling instant — so neither a late start nor a pause between the two clock samples can widen the proof window.
- Timeliness is proven on the host's monotonic clock, not on the wall clock, and only after publication: the Hub records a `process.hrtime.bigint()` launch anchor in `attempt.json`, each writer samples the same clock immediately after its own atomic link and publishes that landing time beside the receipt (`mcp-landed.json`, `dsh-landed.json`), and a proof first observed at the deadline is admitted only when every landing time minus the relevant anchor stays within the budget — the attempt's launch anchor on the SDK channel, the wait's own monotonic start on the headless channel. A writer paused between sampling and linking therefore lands late and is refused; a missing, partial or foreign landing proof, a receipt written after the budget and any wall-clock change all fail closed.
- Neither channel may admit a first turn before the dual proof (and SDK `initialize`) inside one 15 s admission budget, and terminal state is resampled after the final proof read and immediately before input. On the SDK channel that budget is launch-relative, anchored at the attempt's launch anchor and shared with `initialize`: the SDK passes the original absolute `admission.deadline` through `initialize`, dual-proof acceptance and the first prompt, and the readiness waiter treats that deadline as authoritative over `timeoutMs` in every mode, with `timeoutMs <= 0` an immediate check only without a deadline. On the headless channel the same absolute waiter bound carries a deadline anchored at runner entry, and only a bound-time landing proof is measured from this wait's own monotonic start.
- A server whose receipt never arrives within the attempt-scoped `mcp-ready.json` deadline (default 15 s, `READINESS_WAIT_MS`; launch-relative on the SDK channel, anchored at runner entry with only a bound-time landing proof measured from the wait's own start on the headless channel), a missing client acknowledgement, or a connection loss **before Hub handoff** fails closed after claim: the SDK prompt is withheld entirely (no `session/prompt` frame), no headless stdin is written, no provider request occurs, and one deduplicated `CARRIER_UNAVAILABLE` alarm is recorded when persistence is confirmed; otherwise `carrierOutcome.alarm` is null and the fixed fallback states the alarm could not be durably recorded.
- A prompt **already handed off** as loss lands is a different case: the Hub did write the frame, and the plugin's `agent/pre-step` gate rejects it before provider admission. The assertion is the recorded pre-step reject; do not claim the Hub withheld a prompt.
- Admission validates the live overlay once and materializes its exact bytes plus the plugin link in the attempt directory; the launched child reads that immutable copy, and the SDK provider/model comes from the same composition. A post-claim materialization failure takes the carrier outcome with no child: one deduplicated attempt-keyed alarm when the write is confirmed, otherwise `carrierOutcome.alarm` is null and the fixed fallback states the alarm could not be durably recorded.
- A connection loss **after provider admission** (including in flight) aborts the turn with the observed partial evidence and durable invalidation, seals/reclaims the resident, and never replays. It does not claim zero provider requests and never reuses the pre-provider `providerRequested: false` copy.
- Source of the locked contract: the local, gitignored harness workspace file `.mstar/iterations/iter-8/specs/stage-2a-runtime-context-and-mcp-readiness.md`; it is not resolvable from the tracked tree. The requirements above are implemented and covered by the focused tests recorded in the Stage-2A delivery amendment below; no live provider or production deployment, no fresh live snapshot dump and no live Stage-2A foreman turn was performed, so live runtime verification remains explicitly unclaimed, while the local pinned dsh loopback run above still stands.

## Stage-2A delivery amendment (2026-12-07)

Plan 33 Tasks 1–3 and the Approved C1–C7/C2–C5 fixes deliver the exact-one tool carrier specified by `proposed/architecture/2026-12-01-foreman-tool-carrier.md`; layer 3's external gate remains unbuilt. Layer 1 and layer 2 keep their proven scope, and the per-admission validation now checks and materializes the actual launched overlay for every closure field and insert operation/order.

- The model-visible surface is exactly `mcp__factory__escalate_to_human`, mounted by the factory-owned DSH supervision plugin; the plugin registers no model-visible tool of its own. Both profiles still close every shell, file-writer, terminal, subagent and workflow row, and disable `mcp-resources`.
- The launch reads the validated overlay bytes from the attempt directory, not the mutable live path; the SDK provider/model comes from the same composition. The live boundary refuses enabled rows outside the pinned-plus-normative set, limits the model-row exemption to known rows and `id`/`config`/`disabled`, and permits disabled extras on both profiles.
- The `escalate_to_human` operation provides the layer-3 answer for this slice. The CLI that calls the same core is operator/deterministic only and is not model-visible; no shell or filesystem row was enabled.
- The external gate process that performs merge and push, the `setWorkingDirectory` static check, and the prompt-token and approval-chain measurements remain unbuilt or unverified.
- Pinned `dsh 0.2.3-alpha.3` runs locally against a loopback provider and CI provisions the same pin; no live provider, fresh live snapshot dump, or live Stage-2A foreman turn has run. The Task 1 pinned spike was recorded `conditional-go; scope: Task 2 implementation only`; the local pinned E2E suites added later are real local evidence, but they are still not live provider, device, or production validation.
