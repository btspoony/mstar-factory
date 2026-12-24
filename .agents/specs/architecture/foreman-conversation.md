# Architecture: Natural Foreman conversation

## Scope

This specification covers the lightweight Foreman conversation surface: the Factory-owned conversation projection and turn command/read contract, the bounded resident `agents-hub` session episode and append-only Archive behind it, the current NSH console hull, and the runtime theme/design-contract chain. The removed Tauri IPC and DOM panel are historical and are not current contracts.

The conversation slice is plain text. Live result cards, attachments, voice, screen sharing, model switching UI, new chat, feedback/regeneration, task mode, controlled-tool rendering, token streaming and degraded headless continuation are outside this scope.

## Current state

### Resident episode and Archive

- **Owner-locked target (pending Track B core migration and Track C desktop cutover):** the `agents-hub` multi-driver session carrier below is not yet implemented in the running desktop; today resident conversation runs on the legacy Node `packages/hub` DSH runner, with migration overlap noted below. Once the cutover lands, the Foreman conversation runs on `agents-hub` multi-driver external Harness sessions (`agents-hub-nshm` in-process inside `apps/desktop`). A bounded resident `agents-hub` session then carries consecutive human turns: one episode owns at most one `agents-hub` session handle and at most one in-flight human turn. The first prompt sends a frozen baseline composed from Identity plus a bounded Archive tail; follow-ups send only their own text. Model-call usage counters reported by the driver are recorded for observation and are never treated as instructions, cache guarantees or routing inputs. Sessions apply no Cordis patch, strip no built-in Harness tools and load no Factory host plugin.
- The Factory-owned Archive (schema and append rules in `packages/node/src/workspace/foreman-archive.ts`, bound to `mstar-store` as the sole SQLite writer in the single-process NSH runtime) stores human rows, Foreman reply rows, model-call accounting and controlled outcome rows append-only. A human turn is claimed once by `turnId`: duplicate delivery returns the original sequence without a second `agents-hub` turn; a different turn while one is in flight is refused as `busy`. Restart settlement closes orphaned episode state and writes one controlled aborted outcome per unsettled turn; prior sessions are not implicitly adopted and prompts are not replayed.
- Sealing an episode closes the `agents-hub` session and records `reclaimed` only when teardown returns `ReclaimProof` with `tree_exit == Gone`; an unproven reclamation writes the controlled unsuccessful outcome and raises an operator alarm rather than leaving silent orphans. Event wakes defer behind an open resident episode with claim-scoped deferral deadlines and preempt at safe turn boundaries per [foreman-event-timeline.md](foreman-event-timeline.md). Sleep drain voids deferred wakes with one controlled outcome each.
- Brain-session lifecycle and turn execution are produced by `agents-hub` on the selected external Harness, with zero credential custody by Factory, Hub or `agents-hub`. The legacy DSH `sdk`/`headless` runner in `packages/hub` (`foreman-resident.ts`, `foreman-episode.ts`) is a retiring migration source: its pure-domain admission, bound-measurement and Archive semantics move into `apps/desktop` beside `mstar-store` and `agents-hub-nshm`, and its DSH profile/snapshot glue is not part of the target contract.

### Conversation projection and command/read contract

- Pure-domain projection (`foreman-conversation.ts` logic, migrating from `packages/hub/src/foreman-conversation.ts` into the NSH Factory runtime) maps Archive rows into `ConversationEntry` values: `human` rows map to `human`, `reply` rows map to `foreman`, and aborted outcome rows map to `turn-failed`. Wake and rotation rows are excluded. Projection enforces closed role/outcome allow-lists, secret redaction, real RFC 3339 instants with explicit offsets and ascending `sequence` order. The first malformed row fails the read with a controlled sequence error; stored rows are never partially rewritten or edited.
- Human turn admission (`POST /foreman/messages` `{ turnId, text }` while the HTTP transport remains, or the equivalent in-process Factory command interface) is guarded by Factory's caller/origin checks and accepts only non-empty controlled text. It returns `202` for admitted, `200` for duplicate, `409` for `busy`, `422` for a controlled pre-admission refusal (including `unmeasurable`, `over-bound`, driver/brain-unavailable refusal and the terminal latched state) and `503` for a stopping Factory runtime (`hub-stopping` wire literal preserved for compatibility). Admission returns after the durable SQLite claim; `agents-hub` session open and `turn` execution and post-claim failure settlement complete asynchronously.
- Conversation read (`GET /foreman/conversation` returning `{ factoryName, entries, turn }`, or the equivalent in-process Factory read) runs episode restart accounting before projection so the first read after an abnormal restart includes accounting-written outcomes. Factory name is redacted before crossing the boundary; the read itself writes no conversation row other than idempotent restart settlement.

### Desktop IPC, console hull and verifiable design chain

- The Tauri shell, its conversation IPC commands and the former DOM `conversation.ts` panel were removed by the native-shell cutover. No desktop bearer token custody or loopback Node Hub bridge is current; on the NSH desktop, conversation views read Factory state in-process through Factory interfaces. The current console hull (`ReadinessHull.tsx`) renders host readiness, the real shortcut state and unmigrated runtime slices, and claims no Hub connectivity or live Foreman conversation until the in-process conversation surface lands.
- `apps/desktop/theme.json` is the runtime theme derived from `DESIGN.md` and `DESIGN.dark.md`. `apps/desktop/src/design-contract.ts` compares the theme, the hull's token classes and both DESIGN files, prints nonzero counts, rejects unmatched color utilities, raw colors, one-appearance colors and missing dark scalar values, and fails closed on drift. `design:check` runs it; CI invokes the same command. The former tracked HTML baseline, fixture generator and `parity.ts` were deleted with the DOM subject.

## Invariants

> Items naming `agents-hub` sessions and `ReclaimProof` teardown are post-cutover invariants (true once Track B/C cutover lands); Archive append-only, turn dedupe, secret redaction and current console-hull rules hold today.

- One resident episode owns at most one `agents-hub` session handle and at most one in-flight human turn (post-cutover invariant); a factory holds at most one active resident conversation session.
- Archive order is authoritative; `human`, `reply` and `outcome` rows are append-only and protected by storage triggers. The Working Set is disposable and never stored as an Archive table.
- Duplicate or out-of-order delivery cannot create duplicate history, emit a second model turn for a claimed `turnId`, or overwrite newer state. Durable turn claim precedes session prompt execution.
- Replies and human text stored in the Archive are secret-screened and marker-neutralized; raw driver stderr, internal error text and credential shapes never appear in `ConversationEntry` summaries.
- Closing, rotating or cancelling a resident session goes through `agents-hub` and yields `ReclaimProof` (`tree_exit == Gone`) before `reclaimed` is recorded; an unproven reclaim never reports a clean rotation.
- Factory is the sole writer of Archive and episode state through `mstar-store`; conversation projection is a pure read of Archive rows plus idempotent restart accounting.
- The current console hull claims only host readiness, the real shortcut state and explicitly unmigrated runtime slices; it claims no Hub connectivity and holds no model client or second store.
- The runtime `theme.json` and the hull's token classes match `DESIGN.md`/`DESIGN.dark.md`; the design-contract check fails closed on drift.
- Development evidence uses isolated fixtures and scoped checks today; thin TypeScript adapter fakes and `hub.registerAcpAgent()` stdio ACP mocks are **post-cutover target** evidence once Track B/C land — `hub.registerAcpAgent()` has zero occurrences in the code today. Live provider/account/browser/device behavior is not implied.

## Where it lives

| Concern | Authoritative path |
|---|---|
| Pure-domain Archive schema, append rules and turn claims | `packages/node/src/workspace/foreman-archive.ts` (opened via `lease.ts` today; bound to `mstar-store` in single-process NSH) |
| Conversation projection and admission contract | pure-domain `foreman-conversation.ts` migrating from `packages/hub/src/foreman-conversation.ts` into `apps/desktop` |
| Resident episode lifecycle on the brain runtime | `agents-hub-nshm` sessions driven from `apps/desktop`; legacy DSH resident code in `packages/hub/src/foreman-resident.ts` and `foreman-episode.ts` is retiring |
| SQLite single writer binding | `apps/desktop/src/store-nsh.ts` and `apps/desktop/ext/mstar-store/`; store contract in `packages/node/src/workspace/store-contract.ts` |
| Console hull | `apps/desktop/App.tsx`, `apps/desktop/src/components/ReadinessHull.tsx` |
| Design language and runtime theme | `DESIGN.md`, `DESIGN.dark.md`, `apps/desktop/theme.json` |
| Design contract gate | `apps/desktop/src/design-contract.ts`, `apps/desktop/src/design-contract.test.mjs`, root `design:check` script and `.github/workflows/ci.yml` |
| Related specs and ADRs | [foreman-event-timeline.md](foreman-event-timeline.md), [foreman-dsh-hc-boundary.md](foreman-dsh-hc-boundary.md), [external brain ADR](../../adr/proposed/architecture/2026-12-24-agents-hub-external-brain-runtime.md), [continuous timeline ADR](../../adr/proposed/architecture/2026-12-03-foreman-continuous-timeline-and-cache-episodes.md) |

## Change obligations

- Brain runtime adapter or session-turn lifecycle changes update this page and [foreman-event-timeline.md](foreman-event-timeline.md) in the same change; conversation changes never reintroduce DSH profile pinning, a Node stdio tool carrier or credential custody.
- Conversation command/read or projection changes update this specification and its projection/admission tests in the same change, preserving the status codes and controlled summaries above.
- Console hull, readiness or token changes update the affected implementation and `apps/desktop/src/design-contract.ts` check together.
- Archive or resident lifecycle changes must preserve the one-session, one-in-flight-turn, append-only, `turnId` duplicate/restart and `ReclaimProof` invariants.
- A changed architectural route (such as streaming tokens, multi-chat or model-callable tool carriers) requires a new or superseding ADR; this specification records only the resulting current state.
