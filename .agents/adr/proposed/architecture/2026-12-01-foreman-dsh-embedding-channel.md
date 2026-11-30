# ADR: Foreman turn embedding: a mandatory dsh SDK channel, a headless channel, and a deterministic fallback

Status: proposed — awaiting Phase 0 implementation; the credential restoration is fixed by dsh's own headless README, and Phase 0 confirms at run time that the three re-enabled rows resolve a credential
Date: 2026-12-01

## Problem

The PRD requires "wake on demand, persist, sleep, zero token burn" for two structurally different workloads: unattended single-turn event wakes (cell transitions, gate evidence, patrols) and human-in-the-loop multi-turn conversations (hotline, prototype review, insert orders, retrospective). The previous framing treated `dsh --profile headless` and `dsh --profile sdk` as mutually exclusive lifecycles; the PRD names neither.

Four facts make this a real decision rather than an implementation detail.

- The shipped `headless` bundle disables dsh's managed credential store, `authorization` and `deepseek-account`, and its own README gives the way back: "To restore stored authentication, add these rows to `$DSH_HOME/profiles/headless/cordis.patch.yml` or a `--patch` overlay" with each row set to `disabled: false`, and "The restored store uses saved credentials before environment fallbacks" (dsh `packages/bundle/headless/README.md`). Patch application is per-key last-write-wins with no lock on the bundle layer (`vendor/include/src/patch.ts`), the headless runner itself contains no credential or environment-variable code (`packages/bundle/headless/src/`), and credential resolution treats the `credentials` service as authoritative whenever it is present, reading the environment only when it is absent (`packages/credentials/credentials/src/index.ts`, `resolveCredentialRef`). So both channels can draw from dsh's own credential store — `sdk` by inheritance, `headless` through three patch rows. One limit: browser sign-in needs the Host webServer and is not available inside headless (`packages/account/deepseek-account/src/index.ts` raises `PlatformAuthError('protocol')`; its README: "Browser sign-in requires the Host webServer"), so saved grants must already exist.
- The SDK wire has no per-session close and no prompt cancel (`@deepseek-ai/dsh-sdk-protocol` README: "No cancel or session-close methods"); sessions only grow until process shutdown, so a session-per-event design leaks one resident agent per event.
- `headless` is multi-turn capable (`--session-id` adopts a persisted Session, scoped to cwd, ownership and `agentPreset`) at one cold start per message, and has no `--timeout`; its turn outcome is complete only when the process exits 0 **and** the `final` event reports `completed`.
- `--json` output is "a projection, not the log" (strings capped at 8 KiB except `final`), and the SDK `finalResponse` is a fold over an activity interval, not a result causally owned by one prompt. Neither channel's turn outcome can be read from streamed text.

Without a decision the "sleep = exit" claim (`proposed/architecture/2026-12-01-factory-sleep-semantics.md`) cannot be evaluated, the tool-absence boundary (`proposed/architecture/2026-12-01-foreman-no-shell-boundary.md`) has no fixed composition tree to assert against, and unattended wakes would either boot a whole runtime per turn or accumulate resident agents.

## Proposal

Implement the foreman brain behind one `ForemanBrainAdapter` interface with two dsh channels and a fallback, and route per turn.

- **`sdk` — mandatory.** One resident runtime process per human-in-the-loop conversation — the hotline including its first turn, prototype review, insert orders, the retrospective. Turns are activity intervals over `session/prompt` (never `session/query`, which would route slash commands); the factory folds turn results itself. The conversation's end reclaims the process: `closeSession()` is protocol `shutdown`, then stdin EOF, SIGTERM, SIGKILL. The first turn passes an explicit tool-readiness gate before any traffic is accepted (`proposed/architecture/2026-12-01-foreman-tool-carrier.md`).
- **`headless`.** Carries single-turn event wakes (cell transition, gate evidence arrives, patrol, takeover hand-back, pet button immediate action): one process per turn, the turn boundary is the process boundary, timeout is a factory-side kill, the cwd is pinned once per factory. Memory returns when the process exits.
- **`deterministic` — fallback.** Event → template prompt → one bare LLM call → JSON decision persisted by the factory. No dsh process, no composition tree, no MCP handshake, and therefore no model-driven tool calls.

Routing by the shape of the turn:

| Turn class | Route |
| --- | --- |
| Consecutive messages inside one human conversation | `sdk`, resident, reclaimed when the conversation ends |
| Single-turn event wake | `headless`, one process per turn |
| Turn a template can fully express (gate decision, threshold-only patrol, state advance) | `deterministic` |

Degradation is part of the routing rule, not an exception path:

- A failed version or composition assertion (`proposed/process/2026-12-01-dsh-version-pin-and-composition-assert.md`), or an unusable `dsh` binary → every turn runs `deterministic` and the factory raises `ESCALATE_ALARM`.
- The `headless` profile failing its assertion → single-turn wakes move to `sdk`, one process per turn (spawn → turn → reclaim), or to `deterministic`. The `sdk` profile failing → conversation turns move to `headless` continued with `--session-id`. Both failing → `deterministic` with one alarm.
- Turns whose input a template fully expresses go `deterministic` without starting dsh.

`closeSession()` is documented honestly as "reclaim the channel process": both dsh channels cancel at process granularity only, and the interface exposes no per-session or per-prompt cancel. It offers no `approve()`; the foreman's approval policy is pinned to `never` in both profiles.

There is no fourth "zero-LLM passthrough" channel. Pure state advances (`order_mark_ready_to_ship`, `cell_run_deterministic_gate`, `escalate_to_human`) are a skip-the-model branch inside `deterministic.turn()`.

Deterministic state comes only from the process exit code plus the `final` event (headless) or the folded `finishReason` (sdk); never from screen text or the model's relay. One `wakeId` never produces two turns, including after a factory restart.

Credentials flow only through dsh's own mechanism — its managed credential store / `dsh account`. The factory and the Hub never touch a key value (`proposed/architecture/2026-12-01-hub-node-runtime-distribution.md`). On `sdk` this holds as shipped. On `headless` the foreman profile patch re-enables `credentials`, `authorization` and `deepseek-account` (`disabled: false`) exactly as the shipped headless README instructs; the restored store is then authoritative and uses saved credentials before any environment fallback. Known limit: a headless process cannot open a browser sign-in, so the grant must already exist — created at onboarding and renewed after a rejection through the console's sign-in entry, which hosts dsh's own account service in a dedicated sign-in profile and is the only sign-in surface the factory offers (`proposed/architecture/2026-12-01-onboarding-foreman-account-sign-in.md`). There is no path by which the factory obtains a token and supplies it to a dsh process. When the stored grant is rejected, the turn fails with `ACCOUNT_TOKEN_INVALID` and the next with `ACCOUNT_SIGN_IN_REQUIRED`; the router serves that turn `deterministic` with exactly one `ESCALATE_ALARM`, as for an unusable `dsh`, and the console shows the sign-in entry again.

## Alternatives considered

- **Drop `headless` entirely and run on SDK only.** One channel to pin and assert, but it gives up the one channel whose process exits after every turn: each unattended wake would boot a whole runtime (composition tree plus the tool-readiness wait) and each conversation message on headless would pay a cold start instead. `headless` restores stored authentication by its own documented three-row patch, so nothing is gained by dropping it. Rejected.
- **Headless one-shot only** (the original recommendation). Simplest lifecycle, but every conversation message pays a cold start, and headless cannot open a browser sign-in. Rejected for human-in-the-loop turns; kept for single-turn wakes.
- **Keep `headless` by having the factory obtain a token through `dsh account` and inject it into the launch environment, scrubbing it afterwards.** Unnecessary once the three-row patch restores the store, and it would make the factory a party to the key value. Rejected: credentials flow only through dsh's own mechanism.
- **Resident `sdk` with one `sessionId` per event inside a long-lived process.** No cold start, but one agent stays resident per `sessionId` until process exit, so event-driven wakes accumulate memory and "zero residency" is lost. Rejected; what survives is one process per turn, reclaimed.
- **A resident `sdk` process for the hotline with the first turn on headless, promoted on the second message.** Saves one SDK process when a conversation is a single message, at the cost of two coupled lifecycles per conversation. Rejected: the SDK channel takes the whole conversation.
- **A fourth zero-LLM passthrough channel.** Saves one LLM call for pure state advances at the cost of a second routing table and a second assertion set. Rejected.

## Acceptance criteria

- With `credentials`, `authorization` and `deepseek-account` re-enabled, a `headless` turn resolves a model credential from dsh's own store, with no key in the factory's spawn environment (run-time confirmation in Phase 0).
- `headless` single-turn cold start and `--session-id` resume latency are measured on the target machine, and adoption failures (cwd mismatch, unknown id, subagent session, preset mismatch) raise `ESCALATE_ALARM` and are never retried with a fresh session.
- Both dsh adapters report `cancelGranularity: 'process'`, and `cancel()` is implemented and documented as process termination.
- A `sdk` turn exceeding `max_cell_minutes` leaves no `dsh` child after `closeSession()` resolves, and the Notepad records the turn as aborted.
- One `wakeId` redelivered (including after a factory restart) produces exactly one `session/prompt` or one `headless` spawn.
- A conversation of N messages starts exactly one `sdk` process and reclaims it at the end, verified by process accounting; a single-turn event wake leaves no `dsh` process once its turn ends.
- The first `sdk` turn of a conversation does not start before the tool surface is ready.
- With the `headless` profile failing its assertion, single-turn wakes are served by per-turn `sdk` processes or `deterministic`, and no `headless` process starts.
- With the pinned binary replaced by any other version, every turn routes to `deterministic` and exactly one alarm is raised.
- Discipline carrier: turn outcomes are persisted by the factory from exit codes and protocol events only; the intent log is the audit record, never the `--json` stream.

## Risks

- `headless` cannot open a browser sign-in. The grant is created at onboarding and renewed after a rejection through the console's sign-in entry, which hosts dsh's own account service in a dedicated sign-in profile (`proposed/architecture/2026-12-01-onboarding-foreman-account-sign-in.md`); until a human re-signs in, unattended turns degrade as above. The factory itself never re-authenticates.
- The `sdk` channel keeps one agent per `sessionId` until process exit; a router that opens a session per event without reclaiming leaks memory. Borne by opening `sdk` sessions only for conversation-class turns and per-turn wakes under degradation, always through `closeSession()`.
- Each dsh profile must be pinned and asserted independently (`proposed/process/2026-12-01-dsh-version-pin-and-composition-assert.md`): `headless` inherits the base tool roster, `sdk` inherits base plus the `sdk-app` additions.
- Re-enabling the three credential rows changes the `headless` composition tree the version-pin snapshot asserts.
- `deterministic` cannot invoke the ten controlled tools; the factory translates the JSON decision into in-process calls (`proposed/architecture/2026-12-01-foreman-tool-carrier.md`), so its acceptance tests exercise a different code path than the dsh adapters.
- Headless background jobs may not settle in persisted history, so a foreman profile that mounts `jobs` can end a turn with unreadable job outcomes. The foreman profiles do not mount `jobs`.
- SDK permission and extra writable roots have no launch-time entry point (`initialize` carries none), so the SDK side is constrained only at the profile layer.
- dsh 0.2.3 is on the alpha line today and moves to rc before the first release; its SDK states it may change before its first stable release. The pin follows per `proposed/process/2026-12-01-dsh-version-pin-and-composition-assert.md`.
