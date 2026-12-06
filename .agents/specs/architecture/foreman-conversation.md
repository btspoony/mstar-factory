# Architecture: Natural Foreman conversation

## Scope

This specification covers the lightweight Foreman conversation surface: the Hub conversation snapshot and message command, desktop IPC, the DOM-free conversation state model, the compact panel, and the tracked design-baseline/fixture/comparator chain.

The first slice is plain text. Live result cards, attachments, voice, screen sharing, model switching, new chat, feedback/regeneration, task mode, controlled tools, token streaming and degraded headless continuation are outside this scope.

## Current state

### Resident episode and Archive

The Foreman runtime uses a bounded resident SDK episode for consecutive human turns. One episode owns one child process and one SDK session. The first prompt sends a frozen baseline; follow-ups send only their own text. Cache counters are recorded without being treated as instructions.

The node-owned Archive stores human rows, Foreman reply rows, model-call accounting and controlled outcome rows append-only. A human turn is claimed once by `turnId`. Duplicate delivery returns the original sequence without a second prompt; a different turn while one is in flight is refused as busy. Restart settlement closes orphaned episode state and writes one controlled aborted outcome per unsettled turn without adopting the old session.

Event wakes use bounded deferral while a resident episode is open. A deferred wake keeps its own claim-scoped deadline and preempts at a safe turn boundary. Sleep drain voids deferred wakes with one controlled outcome each.

### Hub conversation projection and routes

`packages/hub/src/foreman-conversation.ts` projects Archive rows into `ConversationEntry` values. Human rows map to `human`; reply rows map to `foreman`; aborted outcomes map to `turn-failed`. Wake and rotation rows are excluded. Projection enforces closed role/outcome allow-lists, redaction, real RFC3339 instants and ascending sequence order.

`POST /foreman/messages` accepts `{ turnId, text }` behind the existing bearer/origin/factory guards. It returns `202` for admitted, `200` for duplicate, `409` for busy, `422` for a controlled pre-admission refusal (including the terminal `latched` lease state) and `503` for a stopping Hub (`hub-stopping`). Admission returns after the durable claim; SDK open/initialize and post-claim failure settlement complete asynchronously.

`GET /foreman/conversation` returns `{ factoryName, entries, turn }`. It triggers resident restart accounting before projection so the first read after an abnormal restart includes accounting-written outcomes. Malformed stored rows fail the read with a controlled sequence error.

### Desktop IPC and state model

The Tauri shell exposes `send_foreman_message` and `read_foreman_conversation`. The Hub bearer stays in the shell. Non-2xx responses collapse to one fixed non-interpolating error; raw refusal/provider bodies do not cross IPC.

`apps/desktop/src/conversation.ts` is DOM-free. It owns candidate settlement, admission/read generations, restored-draft state, unseen arrivals and the render plan. Reads capture the admission generation before invocation; only the latest read publishes. Same-ID replays join pending admission rather than racing it.

The panel polls every second while a turn is in flight or a local candidate is unsettled. It reads once on open, after each settled send and on Retry. Closing stops recurring polling; late results may reconcile state but cannot re-arm the timer until reopen.

### Panel states and accessibility

The compact dark panel implements eleven states: empty, loading history, sending, thinking, busy, success, failure before admission, failure after admission, stale, unavailable and reconnect. Copy, control availability, composer editability and focus rules come from the generated fixture.

The panel uses a semantic heading, ordered message list, machine-readable `time` elements, per-fragment language tags, one polite atomic status region, `aria-busy` during load/reconnect and a reduced-motion-safe thinking indicator. Controlled English fragments use `lang="en"`; Archive text is not retagged.

First visible history is placed at the newest message. A visible bottom-follow arrival stays at the bottom; older-history position is preserved. Hidden arrivals remain unseen until owner acknowledgement. New reply is cleared only by an owner scroll-to-bottom gesture or explicit activation in the open panel.

### Verifiable design chain

`apps/desktop/design/foreman-conversation.html` is the tracked, redacted r2 baseline. `fixture.ts` derives copy, controls, states, units, tokens, declarations and breakpoints into `foreman-conversation.fixture.json`. The fixture is never hand-edited.

`DESIGN.md` and `DESIGN.dark.md` summarize the same baseline with matching token names and theme-specific values. `parity.ts` compares structure, appearance and behaviour, prints nonzero counts, and fails on drift or a missing baseline with owed counts. `design:check` runs fixture drift and strict parity; CI invokes the same command.

The comparator preserves at-rule condition text and normalizes only selector text. Conditional comparison is symmetric: implementation declarations absent from the baseline are differences. Host globals and tokens must be available on the unconditional resting host.

## Invariants

- One resident episode owns at most one child and one in-flight human turn.
- Archive order is authoritative; human, reply and outcome rows are append-only.
- Duplicate or out-of-order delivery cannot create duplicate history or overwrite newer state.
- Raw reasoning, provider bodies, credentials and diagnostics never cross IPC or enter the DOM.
- The panel copy and eleven-state matrix are fixture-owned and byte-exact.
- First slice replies are plain text; result cards remain fixture-only.
- Polling is bounded to unsettled work and stops when the panel closes.
- A lost-answer candidate keeps its `turnId` until authoritative settlement or same-ID retry.
- A refused draft is restored only into an empty composer; newer text is never overwritten.
- Hidden arrivals remain unseen until owner acknowledgement.
- The generated fixture is derived from the tracked baseline and never hand-edited.
- Strict parity reports nonzero coverage and fails closed on drift or missing baseline.
- Development evidence uses isolated fixtures, fakes and scoped checks; live provider/account/browser/device behavior is not implied.

## Where it lives

| Concern | Authoritative path |
|---|---|
| Conversation projection and routes | `packages/hub/src/foreman-conversation.ts`, `packages/hub/src/server.ts` |
| Resident episode and Archive | `packages/hub/src/foreman-resident.ts`, `packages/hub/src/foreman-episode.ts`, `packages/node/src/workspace/foreman-archive.ts` |
| Desktop IPC | `apps/desktop/src-tauri/src/commands.rs`, `apps/desktop/src-tauri/src/hub.rs` |
| Conversation state model | `apps/desktop/src/conversation.ts` |
| Panel wiring and markup | `apps/desktop/src/main.ts`, `apps/desktop/index.html` |
| Timeline human kind | `apps/desktop/src/timeline.ts`, `apps/desktop/src-tauri/src/commands.rs` |
| Design baseline and fixture | `apps/desktop/design/foreman-conversation.html`, `apps/desktop/design/fixture.ts`, `apps/desktop/design/foreman-conversation.fixture.json` |
| Design contract | `DESIGN.md`, `DESIGN.dark.md` |
| Strict parity | `apps/desktop/design/parity.ts`, `apps/desktop/design/parity.test.ts` |
| CI gate | `.github/workflows/ci.yml` |

## Change obligations

- Route, projection, IPC or state-machine changes must update this specification in the same change.
- Copy, control, state, focus, accessibility or viewport changes must update the tracked baseline, regenerate the fixture, update the DESIGN documents and run strict parity.
- New conditional CSS must preserve condition/selector boundaries and remain covered by symmetric parity tests.
- Archive or resident lifecycle changes must preserve one-child, append-only, duplicate/restart and controlled-outcome invariants.
- A changed architectural route requires a new or superseding ADR; this specification records only the resulting current state.
