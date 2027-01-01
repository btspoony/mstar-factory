# ADR: `TAKING_OVER` is a factory state, not an `hc` lock

Status: implemented — `takingOverKeys` persist in the `hub_takeover_keys` table of the Hub SQLite store (`apps/desktop/src/single-process-hub.ts:1004-1036`), reload on Hub open (`:3981-3984`) and are written by `setTakingOver` (`:7033-7064`) and `herdrFocus` (`:7085-7118`); verified by `apps/desktop/src/single-process-hub.test.ts:10853` (`takingOverKeys persist across hub restart and suppress auto-send and label sync until cleared`). Takeover is an explicit `herdr-app do agent.focus` action represented by `TAKING_OVER`, suppressing automatic sends and scene progression until hand-back.
Date: 2026-12-01
Depends on: [HC session isolation](../../implemented/architecture/2026-12-01-hc-session-isolation-model.md), [Factory sleep semantics](../../rejected/architecture/2026-12-01-factory-sleep-semantics.md), [Factory exec native boundary](../../implemented/architecture/2026-12-25-factory-exec-opaque-native-boundary.md)

## v0.4 Direction Update (2026-12-27)

Takeover is a first-class owner action in the node drawer and scene, not a terminal lock and not a model-inferred state.

- **Enter.** The owner chooses takeover; `console-state-ports.ts` calls the Herdr focus port, which reaches `herdr-app do agent.focus` through `factory-exec.herdr_focus`. On success the console sets `TAKING_OVER` and the scene shows the same state.
- **Suppress.** While `TAKING_OVER` is active, Factory issues no automatic `terminal.send`, and automatic scene progression does not move the taken-over actor. The owner's terminal remains the source of process truth.
- **Observe.** `hc` terminal state and events remain observable. Factory does not read pane text to guess what the human typed and does not claim a turn result from screen content.
- **Leave.** The explicit hand-back action clears `TAKING_OVER` after the current terminal state has been observed. A later automatic action rechecks the live labels/state instead of assuming the pre-takeover picture is still valid.
- **Finished during takeover.** A terminal that finishes while the owner is in control follows normal recovery; it is not a crash or a gate failure.

The courtesy-send and hand-back-counter mechanics in the original proposal are not the v0.4 implementation. The current contract is focus, suppression, observed hand-back and normal recovery.

## Problem

The PRD names `TAKING_OVER` a "write lock" held on the terminal. The `hc` terminal service offers no such mutual exclusion: any same-UID client can attach and type, and a blocked send is not an access boundary. The desired property — the human types while automatic Factory actions stay silent — survives; the assumed lock does not.

Without a decision, takeover can be "detected" by reading pane text or by trusting an agent's account. Both violate deterministic state. A hand-back that assumes the old terminal picture is still current can send the first post-takeover action against stale state.

## Decision

`TAKING_OVER` is a Factory-owned per-cell state. Entering it means automatic sends and automatic scene progression stop; leaving it means Factory re-observes the terminal before resuming.

The v0.4 entry point is the explicit Herdr focus action. Factory calls `herdr-app do agent.focus` through the opaque native boundary and records `TAKING_OVER` only after the focus result confirms the target. It does not acquire a nonexistent `hc` lock and does not expose raw terminal commands in product UI.

The transition is represented in Factory state and scene projections. The owner can see which actor is taken over, and automatic paths check that state before acting. A `finished` event during takeover follows the normal recovery path. Hand-back is an explicit action followed by observation, not a timer or a model's claim that the human is done.

The generic intent log remains the durable record for Factory-side transitions where an entry is written. The current takeover UI state and `hc` events are observation evidence; neither a missing visible output nor an agent's narration proves that no automatic send occurred.

## Alternatives considered

- **Keep looking for an `hc` lock and hold it for the takeover duration.** Rejected: `hc` provides no mutual exclusion and a blocked send is not an access boundary. A Factory-side fiction would turn that into a false guarantee.
- **The human detaches manually and notifies the factory.** Honest semantics, but adds an explicit announcement to every takeover and makes silence depend on the human remembering both events. Lost to the explicit focus/hand-back UI.
- **A separate read-only observer terminal whose writes are relayed by Factory.** Gives Factory control over what reaches the cell, but gives up direct takeover in Herdr and makes Factory a relay in the human's keystroke path. Lost on product grounds.
- **Infer takeover from terminal output or an agent message.** No explicit UI action. Rejected because screen text and narration are not deterministic state.
- **Resume automatically after a fixed timeout.** Simple hand-back. Rejected because a long human action would be interrupted and the terminal's current state would not be re-observed.

## Consequences

- The owner enters takeover through the explicit Herdr focus action, and `TAKING_OVER` appears in both node detail and scene only after the focus result succeeds.
- While `TAKING_OVER` is active, zero automatic `terminal.send` calls and zero automatic scene-progression actions occur for that actor.
- Factory reads no pane text to infer takeover or completion and accepts no agent message as takeover evidence.
- Hand-back is explicit, clears the state only after the current terminal state is observed, and does not restore a stale pre-takeover picture.
- A `finished` event during takeover follows normal recovery and produces no crash or gate failure.
- The PRD describes `TAKING_OVER` as a Factory state, never as an `hc` write lock.

## Risks

- A same-UID third-party client can still type into the terminal. `hc` does not enforce an access boundary; Factory treats unexpected observed activity as human activity rather than trying to prevent it.
- A failed focus call must not light `TAKING_OVER`. The UI reports the failure and leaves the prior state unchanged.
- A lost hand-back update can leave the actor suppressed until reconciliation. The explicit state and observed terminal events make that visible; a sweep may reconcile it without guessing.
- An automatic action racing the state transition can still act on stale information. Live-label/state rechecks at the native boundary bound that race; they do not turn labels into a security boundary.
