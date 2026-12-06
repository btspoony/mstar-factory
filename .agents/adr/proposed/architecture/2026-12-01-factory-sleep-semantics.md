# ADR: A factory sleeps only on explicit request, with zero active cells

Status: proposed — accepted Task 2 report/review (head `a5cfae9`) delivers the pending-intent gate: `requestSleep` requires the caller's pending-intent collection and refuses sleep for active cells or pending intents (`packages/node/src/domain/pipeline.ts:89-107`); the layered wake path and its L1/L2 measurements remain pending Phase 1
Date: 2026-12-01

## Problem

"Sleep = graceful process exit" and "a 7×24 reflex arc inside the same process that holds the `hc` subscription, watches preview ports and runs timeout timers" cannot both be true. `hc` terminals live in the core, not in the factory process (herdr-app README: "The window arranges terminals. The core runs them. Closing the window leaves them running"), so a factory that exits with live cells leaves terminals, ports and token burn unsupervised, and nobody is left to push `PROTOTYPE_READY`. Phase 1's exit criterion "sleep does not affect the other factory" has no correct definition of sleep to test.

The wake side has the same shape of problem. The PRD writes wake-up through OSC 7501 as if the terminal produced a state the factory could key on, but `unknown` is not an OSC 7501 status, and a sleeping factory has no running terminals, so there is no OSC producer to listen to.

## Proposal

Sleep is **explicit only** and has one precondition.

- **Precondition**: `active_cells` is empty **and** the intent log holds no pending intent. A sleep request that fails the precondition is refused and logged (it may be downgraded to standby); it is never queued to fire later.
- **Sequence**: drain in-flight turns → checkpoint (SQLite WAL) → exit. After exit no factory process remains and `hc` shows no live terminals labelled with that `factory_id`.
- **Idle standby** is a separate state: the process stays alive, the `hc` subscription is held, timers run slowed, the reasoning brain is not woken. Standby is where the reflex arc lives; sleep is where it does not.
- **No idle auto-sleep.** The factory never decides on its own to sleep.
- **Wake** = a human action (hotline message, pet click) or a timer. The Hub does **not** subscribe to OSC 7501 and does not relay events to sleeping factories; the Hub is a process supervisor with no business state machine.
- The Hub records **desired state** (`running` / `sleeping`) and **observed state** separately; a mismatch is reported, never reconciled by guessing.

Wake is layered and measured, not assumed: L0 pet visible (Hub cache) → L1 Notepad readable (one row under WAL) → L2 reflex arc ready (hc socket, `events.subscribe`, intent reconciliation) → L3 reasoning brain, on demand.

## Alternatives considered

- **Sleep at any time; the Hub supervises subscriptions and timeouts on the factory's behalf.** Requires the Hub to interpret cell status, which violates the "Hub has no business state machine" rule. Rejected.
- **Never sleep, only throttle.** Keeps the reflex arc simple but gives up the "OS reclaims 100%" property the PRD promises. Rejected as the only mode; kept as the standby state.
- **Hub subscribes OSC 7501 and forwards wake-ups to sleeping factories.** Under explicit sleep a sleeping factory has no cells and so no OSC events; the subscription would only re-open the door to "sleep with live cells" and touch the Hub rule. Rejected.
- **Idle auto-sleep after N minutes.** Convenient, but an idle moment mid-conversation or mid-patrol is indistinguishable from a finished one, and a wrong auto-sleep loses the resident state the user expected. Rejected.

## Acceptance criteria

- A sleep request with non-empty `active_cells` or with a pending intent is refused and logged; a sleep request meeting the precondition results in no factory process and no live `hc` terminals for that factory.
- No code path transitions a factory to `sleeping` without an explicit request (static check: the sleep transition has exactly one caller, the request handler).
- In standby the `hc` subscription stays established and timer frequency is observably lower than in `running`.
- Wake L1 (Notepad readable) completes in under 50 ms on the target machine; L2 (subscription re-established plus one reconciliation pass) is measured and recorded.
- The Hub exposes desired and observed state as two fields; a factory killed without a sleep request shows `running` desired, `absent` observed.
- Discipline carrier: the precondition check is a factory discipline over its own intent log; the Hub's non-reading of OSC is a design absence with no code to test, verified by the Hub having no OSC parser.

## Risks

- Standby still costs one process per factory; memory is not reclaimed until the user explicitly sleeps. Accepted in exchange for never losing live state.
- A user who expects auto-sleep finds idle factories resident; the pet shows standby so the state is visible.
- Wake-path readiness beyond L1 is unmeasured; the L2 reconciliation cost on a factory with many historical terminals is a Phase 1 measurement.
- The foreman's resident `sdk` process is reclaimed on sleep through `closeSession()`, which is what makes the SDK channel's zero-residency claim true: drain must include the channel process. An interrupted `headless` session (`proposed/architecture/2026-12-01-foreman-dsh-embedding-channel.md`) must await process exit before `--session-id` resume.
