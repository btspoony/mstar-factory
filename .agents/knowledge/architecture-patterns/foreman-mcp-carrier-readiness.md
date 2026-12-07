---
module: packages/hub/src/factory-mcp
date: 2026-12-07
problem_type: architecture_pattern
category: architecture-patterns
severity: high
plan_id: 33-foreman-mcp-carrier-readiness
tags:
  - mcp
  - dsh
  - readiness
  - foreman
  - lifecycle
  - deadline
related_components:
  - packages/hub/src/dsh/profiles/factory-carrier-plugin.ts
  - packages/hub/src/factory-carrier.ts
  - packages/hub/src/dsh/sdk-runner.ts
  - packages/hub/src/dsh/runner.ts
  - packages/hub/src/foreman-resident.ts
applies_when:
  - A model-visible tool is mounted through a pinned runtime that can continue after optional plugin failure.
  - Readiness gates the first prompt or headless task input.
  - A cached resident can outlive an MCP connection.
  - A launch reads a mutable profile or overlay after validation.
---

# Factory MCP readiness requires client proof, not server health

## Context

A stdio MCP server can answer `tools/list` and publish a ready file before the client receives and registers the response. Pinned dsh treats the MCP client as an optional entry: `failOnStartupError` rejects the plugin fiber, but the application can continue. SDK `initialize` returns server identity, not a tool roster. Server health, profile shape, `mcp-manager`, and `startupWaitMs` therefore cannot prove exact-one model-visible readiness.

The same boundary has a second lifetime: a resident SDK process can stay healthy after its only MCP connection is lost. A cached session must not admit another turn merely because the process is alive.

## Guidance

1. **Separate server health, client registration, and closure.**
   - `mcp-ready.json` is written after `tools/list` and proves server health only.
   - `dsh-ready.json` is written by a lifecycle-only DSH plugin after `McpClientHost.mount()` resolves and the exact public tool definition is present in the client registry.
   - `dsh-closed.json` is monotonic invalidation written on startup failure, connection loss, or disposal of an opened generation; a generation disposed before readiness writes no closed receipt, so a reloading fiber cannot poison its replacement attempt. It overrides both ready proofs.

2. **Keep the DSH plugin lifecycle-only.** The plugin executes no tool semantics. It dynamically imports the pinned MCP client from the managed runtime, uses the public host/status/pre-step APIs, and requests bounded exit on unexpected connection loss. Normal disposal closes the generation without requesting exit.

3. **Install the pre-step gate before the first await.** Reject until registration is proved and after closure. The gate is the backstop for a prompt that races disconnect; it must reject before provider admission.

4. **Require dual proof at the Hub.** No SDK prompt or headless task input is written until both ready receipts match exactly, no closed receipt exists, and SDK `initialize` has succeeded. Resample cancellation, child stop, closed state, and the deadline after the final proof read and immediately before hand-off; a verdict the wait admitted by its timely post-link landing proof (`admittedAfterDeadline`) skips only that deadline recheck, because its admission already satisfied the bound.

5. **Use one absolute deadline.** On the SDK channel, `initialize`, proof acceptance, and the first prompt share the original launch-relative monotonic bound; the headless wait hands its bound to the same waiter and measures a bound-time landing proof from its own monotonic start. Pass the absolute deadline to every waiter; never re-anchor from a computed `remaining`. An explicit deadline is authoritative even when `timeoutMs <= 0`; single-check immediate mode applies only when no deadline is supplied.

6. **Bind launch to validated bytes.** Materialize the exact validated overlay per attempt, preserving relative plugin resolution, and derive the SDK provider/model from that same composition. Validate row fields, insertion targets, and declaration order rather than row ids alone. Reject enabled rows outside the recognized boundary while preserving permitted model/config changes and disabled extras.

7. **Invalidate residents on disconnect.** Check carrier health before rotation, idle sealing, and the next claim; watch in-flight turns as well. Record one deduplicated alarm, never replay, and never emit pre-provider no-request copy after provider admission.

8. **Keep failure evidence atomic and typed.** Persist a non-empty partial reply and its aborted outcome as one recoverable unit. Distinguish pre-write carrier refusal, cancellation, and post-provider loss. The authenticated operator projection must fail closed when alarm correlation is unknown instead of fabricating `alarm: null`.

## Why This Matters

Server-only proof admits tool-less turns. Relative deadlines admit late work. Mutable overlay paths create a validation-to-launch race. Cached residents outlive their transport. Separate partial/outcome writes lose crash evidence, and conflating cancellation with carrier loss corrupts both operator copy and audit state.

The negative guarantees are the load-bearing contract: no input before client registration, no prompt after closure, no provider request after a pre-step reject, no replay after disconnect, and no claim that an unrecorded alarm exists.

## When to Apply

- Adding or changing an MCP/model-visible tool carrier.
- Gating first input on runtime readiness.
- Integrating with a runtime whose optional plugins can fail open.
- Caching sessions across transport lifetimes.
- Validating profiles/overlays that are read again after a queue or lease wait.
- Building pinned-runtime evidence for admission, cancellation, or disconnect behavior.

## Examples

### Before

```text
server writes ready inside tools/list
Hub waits for that file
SDK waiter receives timeoutMs: remaining
resident is reused until process exit
partial reply and aborted outcome are separate writes
```

### After

```text
server health receipt + client registration receipt + monotonic closed marker
Hub requires dual proof and resamples terminal state after the final read
one absolute deadline crosses initialize, proof acceptance, and first prompt
pre-step rejects races; disconnect invalidates rotation/idle/next claim
partial reply and aborted outcome are one recoverable archive unit
```

## Related Knowledge

- `{KNOWLEDGE_DIR}/architecture-patterns/dsh-composition-guard-boundaries.md`
- `{KNOWLEDGE_DIR}/architecture-patterns/supervised-dsh-runtime-lifecycle.md`
- `{KNOWLEDGE_DIR}/architecture-patterns/foreman-headless-episode-runtime.md`
- `{KNOWLEDGE_DIR}/architecture-patterns/foreman-cache-stable-layout-probe.md`
- `{KNOWLEDGE_DIR}/architecture-patterns/factory-action-claim-and-fenced-effect.md`
