# Foreman MCP carrier readiness

## Scope

This page covers trusted factory context, notepad ownership, the exact-one MCP server and DSH supervision plugin, profile composition, dual-ready/closed proof, both-channel admission, deadlines, immutable overlay binding, resident disconnect handling, and process lifecycle. It leaves out alarm/result semantics, the full tool roster, desktop alarm UI, and live-provider behavior.

## Current state

The Hub resolves the canonical factory root before claim and passes trusted context to each dsh child through the guarded environment: `MSTAR_FACTORY_ID`, `MSTAR_FACTORY_DIR`, `MSTAR_FACTORY_MCP_ENTRY`, `MSTAR_FACTORY_READY_DIR`, and `MSTAR_FACTORY_DSH_MCP_CLIENT_ENTRY`; the plugin entry is not a child env var and travels as the profile row's relative `name`, validated by the Hub before claim. Tool arguments cannot override these values.

The notepad has one owner per process and factory. Open, contention, migration, and shutdown behavior is bounded and deterministic. Startup opens and reconciles every registered factory before listener readiness; request paths refuse a live claim without sleeping and allow expiry/takeover on a later request.

The MCP server exposes exactly `escalate_to_human` with the closed `{requestId, reasonCode}` schema and five caller-selectable values. It uses protocol `2025-11-25`. The Hub writes `<readyDir>/attempt.json`; the server writes `mcp-ready.json` after `tools/list` as server-health evidence.

Each Foreman profile mounts one static factory-owned supervision plugin row named `./factory-carrier-plugin.ts`. The plugin uses the pinned public `McpClientHost` API, executes no tool semantics, and writes `dsh-ready.json` only after the exact public tool definition is registered. It writes monotonic `dsh-closed.json` on startup failure or connection loss, and on disposal only after the generation opened; pre-readiness disposal writes no closed receipt. The base `mcp-resources` row is disabled, SDK `mcp-manager` remains disabled, and `startupWaitMs` is `0`.

The plugin installs an `agent/pre-step` listener before its first await. The listener rejects until registration is proved and after closure. Unexpected connection loss requests bounded dsh exit; normal disposal of an opened generation closes it without requesting exit, while pre-readiness disposal writes no closed receipt.

No SDK prompt or headless task input is written until both ready proofs match exactly, no closed proof exists, and SDK `initialize` succeeds. Terminal state, cancellation, child stop, closed state, and the deadline are resampled after the final proof read and immediately before hand-off.

Initialize, proof acceptance, and the first prompt share one absolute monotonic deadline measured from launch. The MCP startup budget sits inside the 15-second Hub admission budget. A supplied deadline is authoritative over `timeoutMs` in every mode; `timeoutMs <= 0` is a single immediate check only when no deadline is supplied. Later resident turns do not inherit the startup deadline.

The actual launched overlay is validated against the complete Foreman boundary. Validation covers row fields, insertion targets, and declaration order; enabled rows outside the recognized boundary are refused, while permitted model/config changes and disabled extras remain allowed. The launch materializes the exact validated bytes in the attempt directory, preserves relative plugin resolution, and derives the SDK provider/model from that same composition. A queued launch cannot consume replacement bytes that were never validated.

A cached resident checks carrier health before rotation, idle sealing, and the next claim, and watches in-flight turns. Disconnect records one deduplicated alarm, refuses before the next prompt, and never replays or emits pre-provider no-request copy after provider admission.

The MCP server exits on stdio EOF. Channel kill and Hub stop reclaim the dsh process group and verify no MCP descendant remains before the Hub closes its notepad owner. Attempt directories are unique per claim; their retention policy remains a separately tracked low residual.

Pinned evidence uses dsh `0.2.3-alpha.3`, local stdio, and a loopback mock provider. CI provisions the pinned runtime and verifies its version. No live provider, production deployment, or fresh live snapshot dump is claimed.

## Invariants

- The model-visible roster is exactly `mcp__factory__escalate_to_human`; no shell or filesystem row is enabled.
- Server health alone never admits input; client registration proof is required.
- A closed proof overrides both ready proofs.
- No prompt or task input crosses the absolute launch deadline or a terminal state.
- A launch reads exactly the bytes that passed validation.
- A resident cannot admit another turn after its carrier is lost.
- A pre-step race rejects before provider admission.
- No MCP descendant outlives its channel, and no raw diagnostic crosses the public boundary.

## Where it lives

- `packages/hub/src/factory-mcp/server.ts`
- `packages/hub/src/factory-mcp/readiness.ts`
- `packages/hub/src/factory-mcp/receipts.ts`
- `packages/hub/src/dsh/profiles/factory-carrier-plugin.ts`
- `packages/hub/src/dsh/profiles/foreman-headless.yml`
- `packages/hub/src/dsh/profiles/foreman-sdk.yml`
- `packages/hub/src/dsh/contract.ts`
- `packages/hub/src/dsh/launch-overlay.ts`
- `packages/hub/src/factory-carrier.ts`
- `packages/hub/src/dsh/runner.ts`
- `packages/hub/src/dsh/sdk-runner.ts`
- `packages/hub/src/foreman-resident.ts`
- `packages/hub/src/serve.ts`
- `tests/e2e/carrier-pinned.e2e.ts`
- `packages/hub/src/dsh/wire-evidence/stage-2a-carrier-0.2.3-alpha.3.json`

## Change obligations

Changes to trusted context, profile rows, plugin lifecycle, receipt fields, admission ordering, deadlines, overlay validation, resident disconnect behavior, or process reclaim must update this page and the pinned/focused evidence in the same change.

Source draft: `stage-2a-runtime-context-and-mcp-readiness.md` in the Stage-2A iteration package.
