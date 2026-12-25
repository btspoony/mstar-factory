# ADR: `TAKING_OVER` is a factory state, not an `hc` lock

Status: proposed — decided; the per-cell state machine exists and carries takeover as a switch (`enterTakeover` on a `READY` cell, `leaveTakeover`, `TAKEOVER_GUARD` otherwise) with the no-turn rule held only as a `ForemanPort` discipline. The generic factory-owned intent primitive (`packages/node/src/workspace/intent-log.ts`) has landed, and the single-process NSH cutover landed with PR #108/#109/#112 (`mstar-store` sole application SQLite writer, `agents-hub-nshm` in-process, Rust crates `updater-native` and `mstar-store`); the PRD still describes `TAKING_OVER` as an `hc` "write lock", and the three `hc` courtesy primitives, the hand-back rescan and the takeover enter/leave intent-log entries remain pending.
Date: 2026-12-01
Depends on: none. Related: `proposed/architecture/2026-12-01-hc-session-isolation-model.md` (A-8), `proposed/architecture/2026-12-01-factory-sleep-semantics.md` (A-18)

## Cutover status

**Landed with PR #108/#109/#112:** the single-process NSH runtime with `mstar-store` as sole application SQLite writer, `agents-hub-nshm` linked in-process, `updater-native` and `mstar-store` as the application's Rust nshm crates, the pure-domain Hub core mounted by `apps/desktop/src/single-process-hub.ts`, and the generic `packages/node/src/workspace/intent-log.ts` intent primitive (factory-owned `notepad.sqlite`, separate from the application `hub-state.sqlite`). The per-cell takeover switch (`enterTakeover`/`leaveTakeover`/`TAKEOVER_GUARD`) exists.

**Still pending:** the three `hc` courtesy primitives (`if:"idle"`, `draft_wait`, `blocked` handling), the hand-back rescan over `turn` and `status_ms`, the `TAKING_OVER` enter/leave intent-log entries, and the version-gated `hc` write surface (`terminal.send`/`terminal.list`) they depend on.

## Problem

The PRD names `TAKING_OVER` a "write lock" held on the terminal and lists it as a Phase 0 item to "measure". The herdr-core (`hc`) terminal service offers no such thing: any same-UID client can attach and type, and its own security documentation states that a `blocked` send status "is not an access boundary against another client". The desired property — the human types in the cell's terminal while the foreman stays silent — survives; the mechanism the PRD assumed does not exist.

Without a decision, Phase 0 spends its measurement budget hunting for an `hc` mutex, and after hand-back the foreman resumes sending into a terminal whose state it never re-read, so the first post-takeover turn runs on a stale picture of the cell. Deterministic state must come from the protocol or a process exit code, never from screen text or an agent's relay; a takeover that is "detected" by reading the pane is exactly the kind of state the factory cannot trust.

## Proposal

- `TAKING_OVER` is a state in the factory's own per-cell state machine. Entering it means the foreman stops issuing `terminal.send`; leaving it means the factory rescans the cell. It is not a lock and the PRD wording is corrected to say so.
- The `hc` side uses only three courtesy primitives:
  - `terminal.send` with `if:"idle"` — a send that finds the terminal busy is refused instead of queued.
  - `draft_wait` (default 60 s, configurable) — while the human is composing in the draft window, the foreman's send waits for the draft to clear rather than interleaving.
  - `blocked` refusal — a refused send is consumed as a signal, never retried blindly.
- Hand-back is a rescan, not an assumption: the first foreman turn after `TAKING_OVER` clears reads the terminal's current `turn` and `status_ms` counters, compares them with the values recorded at entry, and surfaces a changed `turn` as "the human ran something" so the foreman reasons over what actually happened.
- A `finished` event arriving while the cell is `TAKING_OVER` (the human closed the pane) follows the normal cell recovery path; it is not a crash and not a gate failure.
- The transition discipline is carried by the intent log: the generic `packages/node/src/workspace/intent-log.ts` primitive has landed, and every enter and leave of `TAKING_OVER` will be an intent-log entry (those takeover entries remain pending); "the foreman sent nothing during takeover" is proven from that log, not from the absence of visible output.

## Alternatives considered

- **Keep looking for an `hc` lock and hold it for the takeover duration.** Rejected: `hc` provides no mutual exclusion and documents that `blocked` is not an access boundary; any implementation would be a factory-side fiction the PRD would then describe as a guarantee.
- **The human detaches manually and then notifies the factory.** The most honest semantics and no new `hc` usage, but it adds an explicit human step to every takeover and makes the factory's silence depend on the human remembering to announce both the start and the end. Lost because the courtesy primitives already give the factory the signal without the extra step.
- **A separate read-only observer terminal (`attach observe`) for the human; the human's writes are relayed by the factory.** Gives the factory full control over what reaches the cell, but gives up the "take over in herdr-app" promise and makes the factory a relay in the human's keystroke path. Lost on product grounds.

## Acceptance criteria

- While a cell is `TAKING_OVER`, the foreman issues zero `terminal.send` calls; the intent log is the evidence.
- After hand-back, the first foreman turn's input carries the current `turn` and `status_ms`; a changed `turn` is surfaced as "the human ran something" in that turn.
- A `finished` event during `TAKING_OVER` triggers the cell recovery path and produces no crash and no gate failure.
- The PRD no longer describes `TAKING_OVER` as a lock; it describes it as a factory state with the three courtesy primitives above.

## Risks

- `draft_wait`'s 60 s default may be short for long human drafts; raising it is possible but a longer wait blocks the foreman's turn. Borne as a per-factory configuration choice, not a code change.
- Courtesy semantics mean a third-party same-UID `hc` client can still type into the terminal during takeover. This is the same-UID boundary `hc` does not enforce; the factory treats an unexpected `turn` change as human activity and surfaces it, it does not try to prevent it.
- Hand-back detection depends on the intent-log entry that records the leave; if that entry is lost, the cell stays `TAKING_OVER` until a sweep reconciles it. The sweep is part of the intent-log discipline, not a separate mechanism.
