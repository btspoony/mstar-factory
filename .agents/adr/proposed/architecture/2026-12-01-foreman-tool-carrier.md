# ADR: Carrier for the ten controlled foreman tools

Status: proposed — the foundation is delivered: both Foreman profiles explicitly default to `factory-workspace-write` (`approval: never`, `sandbox: workspace-write`), the stage-1 empty-roster state is retained as the recorded rollback baseline, and the factory owns a generic `notepad.sqlite` intent primitive; the Stage-2A exact-one slice is implemented, while the shared ten-tool module, the other nine tools and the full stage-2 carrier remain unbuilt, and live pinned dsh/provider execution, a fresh live snapshot dump, prompt-token cost and approval-chain parity remain unmeasured or unverified; amended 2026-12-05 to stage the surface: stage 1 keeps registry infrastructure with no model-visible tools, and this record's carrier is stage 2; amended 2026-12-07 for Stage-2A Plan 32: one `factory-tools` core implements only `escalate_to_human`, beside the trusted factory context and notepad owner, the durable alarm with operator-only read/acknowledgement, and an operator-only CLI, while no model-visible tool, `mcp-client` row, factory MCP server or readiness receipt gate existed at Plan 32 close; the proposal's `startupWaitMs`-raising clause is superseded by the locked Stage-2A contract (iteration source `.mstar/iterations/iter-8/specs/stage-2a-runtime-context-and-mcp-readiness.md`; future readiness requirements restated in `proposed/architecture/2026-12-01-foreman-no-shell-boundary.md`): `startupWaitMs: 0`, `mcp-manager` disabled, attempt-scoped receipt gate), the other nine tools and `mindcore_deliberate`/`cell_relay_leader` remain unbuilt, and every stage-2 acceptance criterion remains unmet; amended 2026-12-07 for Stage-2A Plan 33: both Foreman profiles mount the one static `mcp-factory` `mcp-client` row and close `mcp-resources`, the factory MCP stdio server, the attempt-scoped `mcp-ready.json` readiness receipt gate and the both-channel admission gate implement the carrier for exactly `escalate_to_human`, and `mcp-manager` stays disabled with `startupWaitMs: 0` as a non-gate; live pinned dsh/provider execution, a fresh live snapshot dump, the other nine tools, `mindcore_deliberate`/`cell_relay_leader` and every stage-2 acceptance criterion remain unbuilt, unverified or unmet
Depends on: proposed/architecture/2026-12-01-foreman-dsh-embedding-channel.md
Date: 2026-12-01

## Problem

The PRD lists ten foreman tools (`notepad_update` … `order_mark_ready_to_ship`) with names and semantics but no carrier. The carrier decides the blast radius of every dsh upgrade and whether "a tool is executing" is observable from the factory process. The embedding decision (`proposed/architecture/2026-12-01-foreman-dsh-embedding-channel.md`) made this harder in one specific way: the same ten tools must be reachable from both dsh channels, `sdk` and `headless`, and from `deterministic`, and their readiness behaviour differs.

- `mcp-client` rows are identical in both dsh channels (one row per server, `stdio` or Streamable HTTP, tools named `mcp__<serverName>__<tool>`), so one MCP server serves both.
- Readiness is not identical. `headless` awaits the loader before reading its task, so a server that connects during composition contributes its tools to the first turn. `sdk` waits only `startupWaitMs` (5000 ms in the shipped `sdk-app` bundle) during `initialize` and then succeeds anyway, admitting late servers "when they connect" (`@deepseek-ai/dsh-sdk-server` README). The first turn of an SDK session can therefore run without the factory's tools.
- `deterministic` has no tool surface at all: the model returns JSON and nothing can call a tool on its behalf.

Without a decision, L3 — "the foreman acts only through ten controlled tools" — depends on dsh internals that move on an rc line, and a foreman that cannot see `notepad_update` on its first SDK turn improvises. Deterministic state ("the tool ran") must come from a message the factory process receives, not from the model's narration.

## Proposal

**Staged.** Stage 1 mounts no carrier and exposes no model-visible tool: both foreman profiles keep `tool-registry-native` as runtime infrastructure, assert every model-visible tool row closed, and prove the empty surface on the pinned wire. The delivered foundation is narrower than the carrier: the profiles pin the explicit permission preset (`packages/hub/src/dsh/profiles/foreman-headless.yml:60-75`, `packages/hub/src/dsh/profiles/foreman-sdk.yml:127-142`), and the factory owns the generic intent store (`packages/node/src/workspace/intent-log.ts:45-85,110-179`). The `mcp-client` row, readiness gate and MCP caller now exist for the exact-one Stage-2A slice; the shared ten-tool module and the rest of stage 2 remain unbuilt, triggered when an iteration includes them. The row closures stage 1 performs are work the first criterion below needs anyway.

Carry the ten tools in one factory-owned MCP server over `stdio`, mounted by one `mcp-client` row in both foreman profiles, and make readiness an explicit gate rather than a hope.

- Both foreman profiles mount the same `mcp-client` row with `serverName: factory`, `failOnStartupError: true` and an explicit `startupTimeoutMs`.
- **Tools arrive on time or the turn does not start.** *(Superseded 2026-12-07 by the Stage-2A contract cited in Status: `startupWaitMs: 0`, `mcp-manager` disabled, and an attempt-scoped `tools/list` receipt, not `health()` or a raised wait, are the readiness authority; the remainder of this bullet is the original proposal.)* Late tools are not allowed on any channel. The `sdk` profile raises `sdk-jsonrpc-server.startupWaitMs` above the server's `startupTimeoutMs`, so `initialize` cannot succeed before the factory's tools are discoverable; `health()` asserts tool readiness, not process liveness, before the channel enters the routing table.
- Every tool call is a message the factory process receives, so the intent log (`factory_intent_log`) is written by the server before any side effect, in every channel.
- `deterministic` exposes the same ten operations as in-process functions from the same module: the factory translates the model's JSON decision into a function call. Each action's side effects exist exactly once.

Approval policy is `never` on both dsh profiles, which removes the open question of whether dsh's approval chain covers MCP tools identically to native ones.

## Alternatives considered

- **cordis plugin (`@mstar-factory/dsh-foreman`), in-process.** Zero IPC, but it binds to dsh's plugin API on an rc line, so every upgrade forces a re-review, and it does not exist for the `deterministic` channel. Rejected.
- **Hybrid: read-only tools via plugin, action tools via MCP.** Two carriers to maintain for no confirmed requirement. Rejected.
- **Separate tool implementations for `deterministic`.** Simplest to write, but then the same action has two side-effect paths and the fallback's behaviour can drift from the primary's. Rejected; one module, two callers.
- **Accept "answer first, tools later" on `sdk`.** Keeps the first SDK turn fast when the server is slow, but every foreman turn may produce an action, and an answer produced without tools may be wrong. Rejected: a bounded readiness wait is cheaper than a wrong first turn.
- **CLI plus a Skill manual.** The model reads an orchestration manual on demand and runs the factory's commands in a shell call. Its real advantages: several orchestration commands compose into one Unix pipeline in a single shell call, where every MCP tool call is an isolated round trip; any agent that can run a terminal joins at near-zero integration cost, where MCP needs a mounted client row; and the manual loads only when orchestration happens, where MCP pays the schema tokens on every turn. Rejected: it needs a shell on the foreman profile, which layer one of `proposed/architecture/2026-12-01-foreman-no-shell-boundary.md` removes; a hand-written shell string misremembers flags and quoting, and a tool call under a schema does not; and "the tool ran" would again be the model's narration of a command it typed, where an MCP call is a message the factory process receives.

## Acceptance criteria

- (stage 2) A foreman turn in either dsh channel sees exactly `mcp__factory__*` and nothing else; `--dump-config` of both profiles shows the closed rows (`proposed/architecture/2026-12-01-foreman-no-shell-boundary.md`).
- (stage 1) A foreman turn in either dsh channel sees no model-visible tool at all (Phase 0 evidence: omitted `tools` or `tools: []` on the first request of each channel).
- (stage 2) Under `startupWaitMs: 0`, neither channel admits a first turn before an attempt-scoped `tools/list` receipt matches factory id, attempt id, server name, protocol version and the exact tool set; the admitted turn's tool table is exactly `mcp__factory__*` (Phase 0 test: clean startup; first turn's tool table inspected).
- (stage 2) A factory MCP server delayed strictly beyond the 10 s startup budget fails closed after claim: no SDK prompt, no headless stdin write, no provider request, and one deduplicated `CARRIER_UNAVAILABLE` alarm (Phase 0 test: server connects after more than 10 s; provider-request count and alarm inspected).
- An MCP server that fails to start blocks the channel (`failOnStartupError`) and raises `ESCALATE_ALARM`; no turn runs without the tool surface.
- The ten tool implementations exist once; the MCP server and the `deterministic` adapter call the same functions.
- An action tool writes its intent to `factory_intent_log` before any side effect in every channel, and "the tool ran" is read from the server's own record, never from the model's text.
- A dsh upgrade within the pinned version that changes no tool row requires no change to the MCP server.
- Discipline carrier: the intent-log-before-side-effect ordering is a factory discipline, not a dsh guarantee; its acceptance test is the ordering assertion in the shared module.

## Risks

- `failOnStartupError: true` turns a slow factory MCP server into a boot failure. Intended: a tool-less foreman is worse than an alarm. The startup budget must exceed the factory's own cold path.
- One MCP handshake per `headless` turn, and per `sdk` turn when degradation routes single-turn wakes there; unmeasured (Phase 0 must-test).
- MCP tools register "as if native"; whether the approval chain covers them identically is unverified. Moot under `never`, which is one more reason to pin it.
- `--patch` replaces a targeted row's whole `config` rather than merging, so a patch that touches the `mcp-client` row must carry its full config.
- The tool schemas are loaded into context up front on every foreman turn, orchestration or not — the cost class a CLI-plus-manual carrier avoids by loading on demand. Phase 0 recorded serialized MCP payload bytes for zero-, one- and synthetic ten-tool rosters; provider prompt-token cost for a real turn remains unmeasured, and `cell_relay_leader` mounts later with `proposed/architecture/2026-12-02-cell-session-continuity.md`. A material result is answered by a smaller surface per turn class, never by a second carrier.
- **The explicit permission preset and the Stage-2A exact-one carrier are delivered; the full stage-2 carrier is not.** Both profiles default to `factory-workspace-write` (`approval: never`, `sandbox: workspace-write`) and the contract rejects preset or default drift (`packages/hub/src/dsh/profiles/foreman-headless.yml:60-75`, `packages/hub/src/dsh/profiles/foreman-sdk.yml:127-142`, `packages/hub/src/dsh/contract.ts:232-267`). This closes the code-level preset precondition recorded as I-000254. The exact-one slice now mounts the row, the MCP server and the receipt gate; the other nine tools, the prompt-token measurement and the MCP approval-chain check remain stage 2. No live provider, fresh live snapshot dump, or production foreman turn is claimed.

## Stage-2A delivery amendment (2026-12-07)

Plan 33 Tasks 1–3 implement the exact-one Stage-2A carrier, and this section records only what that evidence supports. The record stays `proposed`; the stage-2 acceptance criteria above remain unmet.

- Both Foreman profiles mount one static `mcp-factory` `mcp-client` row and disable the base `mcp-resources` row, so the model-visible roster is exactly `mcp__factory__escalate_to_human`.
- The factory MCP stdio server exposes one tool, `escalate_to_human`, over the Plan 32 core. The readiness receipt gate and `startupWaitMs: 0` supersede this proposal's wait-raising clause, and `mcp-manager` stays disabled.
- The Hub writes `<factoryDir>/runtime/<sha256(attemptId)>/attempt.json` before launch and admits no headless task input or SDK prompt before an exact attempt-scoped `mcp-ready.json` receipt (protocol `2025-11-25`, one tool) and, on SDK, successful `initialize`.
- A post-claim pre-provider readiness failure produces one `carrier-unavailable` aborted outcome and one deduplicated `CARRIER_UNAVAILABLE` alarm, with no retry.
- Evidence is the accepted Task 1 pinned spike plus Task 2/3 focused tests, curated in `packages/hub/src/dsh/wire-evidence/stage-2a-carrier-0.2.3-alpha.3.json`. No live pinned dsh/provider execution, fresh live snapshot dump, or production-scale behavior was validated; the other nine tools and `mindcore_deliberate`/`cell_relay_leader` remain unbuilt.
