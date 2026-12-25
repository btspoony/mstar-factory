# Architecture: Foreman event timeline

## Scope

One factory-owned Foreman path: wake admission, Archive and Identity state, Working Set composition and measurement, the bounded resident `agents-hub` session episode beside isolated one-shot `agents-hub` episodes, and the read-only timeline projection with its read-view contract. It covers episode producers and reclaim evidence on the `agents-hub` Foreman brain and keeps the Archive, Working Set, projection and timeline read-view invariants stable.

The governing decision records are:

- [ADR: v0.3 Attention Hub, unified assistant persona, 4-card work templates, and cross-platform multi-process Mindcore](../../adr/proposed/architecture/2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md)
- [ADR: One continuous foreman timeline per factory, executed in cache-stable bounded episodes](../../adr/proposed/architecture/2026-12-03-foreman-continuous-timeline-and-cache-episodes.md)
- [ADR: Use agents-hub as the external brain runtime inside single-process NSH](../../adr/proposed/architecture/2026-12-24-agents-hub-external-brain-runtime.md)

Non-goals of this page: the hotline route and UI, cell session continuity/repair, model-callable tool carriers, write-ahead offloading implementation details beyond what the Archive stores, automatic credential-rejection recovery, distribution, and live provider/account/browser/device/signing/updater validation. Composition of earlier reply/outcome history into the wake replay projection (replay stops at the episode's opening `event` row) is also outside this page.

## Current state

### Runtime producer and migration status

> **Cutover status:** The single-process NSH cutover has landed: `agents-hub-nshm` runs in-process in `apps/desktop`, the pure-domain episode service in `packages/hub/src` produces Foreman episodes over `ExternalBrainPort`, and Factory writes business state through `mstar-store` as sole SQLite writer. The legacy DSH producer and standalone Node Hub are deleted. Production UI wiring of the timeline view and streaming passthrough remain open; `hub.registerAcpAgent()` has landed in the mock-ACP probe (`apps/desktop/src/agents-hub-nshm.probe.test.ts`).

- The Foreman brain producer is `agents-hub` (`agents-hub-nshm` running in-process in `apps/desktop`), driving multi-driver external Harness sessions: session `openSession`/`open`, streaming `turn`, `cancel` and `close`. One active Foreman brain session per factory is the concurrency rule; a **resident `agents-hub` session** carries a multi-turn human episode, and an **isolated one-shot `agents-hub` session** carries a single-turn event-wake episode (or a per-turn degraded episode where enabled by the episode service).
- `agents-hub` sessions apply zero Cordis patches, strip no built-in Harness tools and load no Factory host plugin. Driver-owned system preambles and runtime context belong to the Harness/driver and are covered by Factory's reserved Working Set margin; Factory never injects a loop-reordering plugin. Composition-snapshot row assertions, `foreman-headless.yml`/`foreman-sdk.yml` profile patches, managed `dshHome` home descriptors, `DshRunner` stdout framing and Phase 0 request-count snapshots are retired DSH producers and are no longer episode evidence.
- Pure-domain Archive/Identity schema and append operations live in `packages/node` (`packages/node/src/workspace/foreman-archive.ts`, `factory-registry.ts`); timeline projection lives in `packages/hub/src/foreman-timeline.ts`. Factory writes them through `mstar-store` as sole SQLite writer in the single-process NSH runtime, mounted by `apps/desktop/src/single-process-hub.ts`. The legacy DSH episode code and DSH compatibility layer are deleted; the pure-domain episode service in `packages/hub/src/foreman-episode.ts` and `foreman-resident.ts` is the current producer.
- Episode evidence comes from the `agents-hub` turn result (final reply text, terminal status/reason, and optional usage report) plus session close evidence: a clean `ReclaimProof` with `tree_exit == Gone`. Raw child stdout/stderr and free-text driver diagnostics are never stored, emitted or logged.
- The current desktop console hull (`ReadinessHull.tsx`) renders the post-setup Hub landing, the selected driving engine and Settings; it renders no live Foreman timeline until production UI wiring of the timeline view lands.
- `hub.registerAcpAgent()` has landed in the mock-ACP probe (`apps/desktop/src/agents-hub-nshm.probe.test.ts`, registering `apps/desktop/tests/mock-acp.mjs`) and exercises `probeFor`, `openSession`, streaming `turn`, `cancel` and `close` → `ReclaimProof`. Production UI wiring and streaming passthrough of turn frames to the console remain open.

### Factory registry

**Owner and storage.** `packages/node/src/workspace/factory-registry.ts` owns the `factories` table on the application SQLite store (`<stateDir>/hub-state.sqlite` lineage, opened through the host's store connection). Schema creation and migration are idempotent, so a store that never registered a factory reads an empty registry. Factory via `mstar-store` is the sole writer in the single-process runtime.

**Schema.** One row per factory, ordered by an explicit monotonic creation key `seq INTEGER PRIMARY KEY AUTOINCREMENT`, with `factory_id TEXT NOT NULL UNIQUE`, carrying `name`, `charter_path` and `run_state`, where `run_state` is `running` or `sleeping`. `writeFactory` upserts on `factory_id` and never rewrites `seq`, so a rename keeps the row's creation position. `readFactories` returns every row in creation order (`ORDER BY seq`), the order they were published, independent of physical row order; `seq` orders reads and is not part of the domain `Factory`.

**Legacy table upgrade.** A `factories` table written before `seq` existed has no creation key, so store open rebuilds it in one transaction: it creates the current table beside the legacy one, copies every row's `factory_id`, `name`, `charter_path` and `run_state`, and assigns each copied row its `seq` in legacy `rowid` order, so every factory and its registration order survive the open. A database whose `factories` table already carries `seq` is left unchanged.

**Durability and startup hydration.** `putFactory` writes the row before it updates the in-memory map, so a factory is durable before it is published and announced. Store construction (`createStore`) reads every row into the map once; the registry a read sees after startup is the file, not process memory. Registry status reads and the timeline read use that same hydrated map, and a new registration writes both.

**Restart read.** Reopening one state directory after a restart reopens the same SQLite file; the hydrated registry answers with the same `id`, `name`, `charterPath` and `runState`, and that factory's Archive rows remain readable through the timeline read.

**Secret boundary.** The registry stores `name` as supplied; registry state crossing a read boundary (status or timeline) passes every factory name through `redact(factory.name)` before serializing, so a credential-shaped name is stored but never exposed.

### Archive and Identity contract

**Owner and storage.** `packages/node/src/workspace/foreman-archive.ts` owns the Archive/Identity schema, append rules and replay projection. Storage is the single Factory SQLite database on the shared store connection (opened by the host's store setup, creating the Foreman tables idempotently). The module opens no second connection and no second database file: there is one writer (Factory) and no Hub/node dual write.

**Schema.** Seven append-only tables, one per data record below; the Working Set is never stored.

| Table | Key | Other columns | Rule |
|---|---|---|---|
| `foreman_wake_claims` | `(factory_id, wake_id)` | `identity_version`, `claimed_at` | Insert once; the row is the deduplication fact. |
| `foreman_identity_versions` | `(factory_id, version)` | `archive_after`, `snapshot`, `created_at` | Immutable; `version` is `MAX(version) + 1` per factory, `snapshot` is the frozen JSON, `archive_after` is the Archive high-water mark at freeze. |
| `foreman_episode_transitions` | `(factory_id, wake_id, attempt, step)` | `transition`, `at` | Append-only; `step` is `MAX(step) + 1` per episode; `transition` is one of `opened`, `admitted`, `refused`, `sealed`, `reclaimed`. |
| `foreman_archive` | `(factory_id, sequence)` | `wake_id`, `attempt`, `kind`, `occurred_at`, `text` | Append-only; `sequence` is `MAX(sequence) + 1` per factory; `kind` is `event`, `reply`, `outcome` or `human`. |
| `foreman_turn_claims` | `(factory_id, turn_id)` | `episode_id`, `human_sequence`, `claimed_at` | Insert once, with its `human` row in one transaction; the row is the turn's deduplication fact and names that row's `sequence`. |
| `foreman_episode_processes` | `(factory_id, episode_id)` | `pgid`, `launched_at` | Insert once per launched process group/session record; retained schema column, never reclaim proof on the `agents-hub` path. |
| `foreman_model_calls` | `(factory_id, episode_id, turn_id, call_index)` | `input_tokens`, `cache_read_tokens`, `cache_write_tokens`, `output_tokens`, `recorded_at` | Append-only; a count the `agents-hub` driver did not report is stored as NULL, never as zero. |

`BEFORE UPDATE`, `BEFORE DELETE` and same-key `BEFORE INSERT` triggers on all seven tables abort, so append-only is a storage invariant rather than a convention; a correction is a new row. The insert guard blocks `INSERT OR REPLACE` from deleting a conflicting row without firing the DELETE trigger. It is schema-local: it changes no `recursive_triggers` setting and no store pragma. No `DomainErrorCode` is added: the only refusal is `NOT_FOUND` from the replay read.

**Pre-`human` upgrade.** An Archive table created before the `human` kind existed is rebuilt by `migrateForemanArchive` during store open. A table whose `sqlite_master.sql` already names `human` is left untouched. An older table is rebuilt in one `BEGIN IMMEDIATE`: the current table is created beside it, every row is copied ordered by `sequence`, the old table is dropped and the new one renamed, and the current trigger set is re-created in the same transaction. Any failure rolls back to the old table, rows, sequences and triggers unchanged.

**Human turns, episodes and model calls.** `claimHumanTurn` is one `BEGIN IMMEDIATE` that appends the `human` row and inserts its `turn_claims` row together, so a redelivered `turnId` answers `duplicate` with the first claim and writes nothing; `findHumanTurn` is the pre-open read that detects the duplicate. The `human` row's `wake_id` is the episode id and its `attempt` is the turn's ordinal in that episode, starting at `1`. `openEpisode` freezes a new Identity version and appends the episode's `opened` transition (`attempt 0`) in one transaction; its open instant is strictly after every recorded Identity version, which pairs the episode with its version in `listOpenEpisodes`. `recordEpisodeProcess` writes the session/launcher record once (on the legacy path `pgid`; schema compatibility only, never treated as proof of process death). `listOpenEpisodes` returns every episode with `opened` and no `reclaimed`, with its frozen version, cutoff and recorded process field or `null`. `appendModelCall` stores what `agents-hub` reported per call (normalized from driver usage fields by the thin adapter), storing an absent count as NULL. `listArchiveTail` selects whole rows before `beforeSequence`, newest first, until the next row's UTF-8 `text` bytes would cross the budget, and returns the selection oldest first; a partial row is never returned.

**Wake claim and Identity versioning.** `claimWake` is one `BEGIN IMMEDIATE` transaction that inserts the wake claim and freezes the next Identity version together. Redelivery of a claimed wake — in the same process or after a restart — returns `duplicate` with the original claim and writes nothing, so no second turn is created. A restart reopens the same SQLite file; every row survives.

**Replay projection.** `replayProjection({ factoryId, identityVersion, throughSequence })` returns the immutable Identity version plus that factory's Archive entries whose `sequence` is greater than the version's `archive_after` and less than or equal to `throughSequence`, in ascending `sequence` order. `throughSequence` is required: an episode passes the `sequence` of its own `event` row, so its admitted input is exactly the rows admitted up to its opening and no later wake can change it. It is a pure read of stored rows, so the same Archive plus the same recorded version and cutoff rebuilds the same projection. `claimWake` freezes `archive_after` at the factory's current `MAX(sequence)` and replay ends at the episode's own opening `event` row, so a replayed timeline is exactly that row and a Working Set carries no earlier reply or outcome history.

**Framing boundary.** Archive entries are structured rows with one column per field, so the storage layer has no text delimiter to collide with. Serialization framing of the Working Set is defined in [Working Set admission contract](#working-set-admission-contract); Archive text rules and the secret boundary in [Archive framing and secret boundary](#archive-framing-and-secret-boundary). The timeline projection consumes the same Archive `text` rules and screens a reply with the same `redact` boundary.

### Foreman episode runtime contract on `agents-hub`

**Owner and shape.** The pure-domain episode service (`packages/hub/src/foreman-episode.ts`, mounted in-process by `apps/desktop/src/single-process-hub.ts` beside `mstar-store` and the thin `agents-hub` adapter) exposes `wake(input: WakeInput): Promise<WakeResult>` and `stop(): Promise<void>` for event wakes, with `turn({ factoryId, turnId, text })` and `conversationState(factoryId)` for human turns. `WakeInput` is `{ factoryId, cellId, event: "cell.ready" }`. `WakeResult` is a controlled union — `duplicate`, `refused` with `unmeasurable`, `over-bound` or `carrier-unavailable`, `aborted` with `carrier-unavailable`, `sealed`, or `unsuccessful` with controlled reason (`completed`, `no-final`, `incomplete`, `turn-failed`/`runner-failed`, unproven-reclaim reason, `carrier-unavailable` or `hub-stopping` wire literal) — and never carries raw child output or a free-text driver diagnostic. The service holds no Archive SQL of its own beyond the Archive module's operations.

**Wake identity and landing trigger.** Factory's cell-landing transition (`cell.ready`) is the supported wake source. The landing path invokes `wake` asynchronously after the landed cell is stored (fire-and-forget with both synchronous throw and asynchronous rejection caught so the landing result is unchanged and nothing becomes an unhandled rejection). The wake id is derived, never caller-supplied: `wakeId = "cell.ready:" + cellId`, and the claim key is `(factory_id, wake_id)`. Re-entering `wake` with the same `(factoryId, cellId, event)` in the same process or after a restart derives the same id; `claimWake` answers `duplicate` and the service writes no transition, no Archive row and opens no `agents-hub` session.

**Identity snapshot.** The frozen snapshot handed to `claimWake` is `JSON.stringify({ standing: FOREMAN_STANDING })` from the constant Factory standing text. Only `archive_after` moves between versions, so a version is the replay starting point and the baseline carries no dynamic value.

**One active brain session per factory and queue discipline.** One episode service owns at most one active Foreman brain session per factory, coordinated through one drain over a wake queue (`draining` flag, one playing wake), a per-factory resident episode slot and a shared reclaim latch. `wake` checks `stopped` first: once stopping or stopped it resolves `unsuccessful` (`hub-stopping` wire literal) before `claimWake` and writes no row. Otherwise `wake` claims and appends `opened` plus the `event` row immediately — before the wake is enqueued or played — keeping that row's `sequence` as the episode's replay cutoff, then enqueues the claimed wake unless that factory's resident episode is open or its deferred queue already holds an older claim (in which case it defers). A wake arriving while another brain session of the same factory holds the slot waits in the drain. Every claimed wake has an opening record, even when `stop()` or a latched service later refuses it; a duplicate writes nothing. Drain loop re-checks the queue after clearing `draining` so no wake enqueued between the last empty check and clear is stranded. `stop()` refuses queued wakes (transition `refused`, outcome row `episode refused before process start`), closes new admissions before awaiting any resident drain, cancels (`agents-hub` `cancel`) and closes in-flight sessions with `ReclaimProof`, and resolves only after in-flight admissions settle.

**C1 deferral.** A wake claimed while its factory's resident episode is open never enters that episode and starts no competing session: it joins that factory's `deferred` queue with its `queuedAt`, and one timer per factory is armed for the oldest `queuedAt + deferralBoundMs` (`EPISODE_BOUNDS.deferralBoundMs`, strictly above the idle bound). When a factory's timer fires, the service hands that factory's deferred wakes to the drain before sealing the resident with `deferral-expired` — the seal waits for a turn in flight to reach its boundary — so the wake's drain position is registered ahead of a human admission that has not opened its replacement episode. When another drain already owns the next slot, the expired claim retains its preemption and is spent only when that exact claim reaches the drain or is refused. A resident sealed by any other cause releases that factory's deferred wakes at reclaim, once a turn in flight has ended; a human turn whose admission reached the resident before the bound expired runs its episode, while an already-expired wake keeps its preemption at the replacement episode's first turn boundary. Later wakes of the same factory join a non-empty deferred queue rather than overtaking an older deferred claim. One factory's expiry seals and releases only that factory's state. `stop()` clears every timer and voids every deferred wake through the `hub-stopping` refusal with one controlled refusal outcome each.

**Session serialization and latch.** One drain plays claimed wakes one at a time, and a factory's resident episode holds its own session; a wake claimed while that resident is open joins the deferred queue instead of starting a competing session. An unproven or failed `ReclaimProof` latches the service (`latched`) for the rest of the process lifetime: every later wake is refused `unreclaimed` before any session opens, and an unproven resident reclaim latches the whole service, so an unproven brain process tree stops new launches rather than stacking a second session beside an orphan. A wake claimed after `stop()` began is refused `hub-stopping` without launching. The episode takes the factory's slot before sending the `agents-hub` turn and releases it once `close()` and `ReclaimProof` settle.

**Session open and zero-friction binding.** Production opens episodes through `agents-hub` `openSession` on the selected external Harness driver and compatible binding (verified via `probeFor` / binding inspection as adopted). No `dshHome` managed home open, Cordis patch, profile snapshot assertion or composition dump is part of open. A driver/session incompatibility or model-catalog incompatibility reported by `agents-hub` replaces the legacy composition-assertion failure and seals or refuses the episode with controlled unavailable evidence plus one deduplicated alarm where applicable.

**Outcome evidence.** Reply evidence is the terminal reply text delivered by the `agents-hub` `turn` stream result, and terminal outcome uses the driver's reported completion reason from that turn result. A turn seals as completed only when the `agents-hub` turn completes cleanly and its close returns `ReclaimProof` (`tree_exit == Gone`). Raw driver stderr/stdout diagnostics and internal error strings are never stored in the Archive, emitted on the bus or logged.

**Reclaim sequence.** After a one-shot turn finishes (or after a resident seal), the service calls `agents-hub` session `close()` and evaluates the returned `ReclaimProof`. `reclaimed` is appended only when `ReclaimProof` proves `tree_exit == Gone` (clean close, or a failed turn whose tree is nevertheless proven gone). An unproven proof (`alive`/`unverified` or missing proof) leaves the episode without `reclaimed`, writes the unsuccessful outcome row, latches the service for the process lifetime so no later wake starts a session, and raises one deduplicated alarm. A `close()`/`turn` call that throws is treated as `unverified` and also latches. Every queued or later wake then records `refused` transition and the controlled refusal outcome row until restart. Late `reclaimed` may be appended once a previously unproven tree is subsequently proven gone; the unsuccessful history rows are never rewritten.

**Write order (admission order).** For a wake: `opened` transition and `event` row `cell.ready → episode opened`; then either `refused` transition and outcome row `episode refused before process start` (pre-session-open refusal), or `admitted` transition, the `agents-hub` turn, the `reply` row when the verdict is completed, the `sealed` transition, `reclaimed` when `ReclaimProof` proves `tree_exit == Gone`, and finally the outcome row. `admitted` is appended only once the drain takes the wake and immediately before the `agents-hub` turn is sent, so a wake refused by a latched service or `stop()` records `opened → refused` and never claims admission. Outcome row copy uses only the presentation contract's controlled `outcome` strings below.

### Resident episode runtime contract on `agents-hub`

**Owner and wiring.** The resident episode module (`packages/hub/src/foreman-resident.ts`, created per factory by `createForemanEpisodeService` in `packages/hub/src/foreman-episode.ts`) owns one factory's resident `agents-hub` session: `{ submit, state, isOpen, seal, drain }`. `apps/desktop/src/single-process-hub.ts` builds the service in-process over the thin `agents-hub` adapter (`apps/desktop/src/agents-hub-brain.ts`), coordinating residents with one-shot wakes through the shared wake queue and reclaim latch, and checks session/driver availability through `agents-hub` rather than Cordis snapshot contracts. `stop()` closes new admissions, drains residents before the one-shot wake queue, cancels and closes open sessions with `ReclaimProof`, and waits for pending admissions to settle.

**Admission ends at the claim.** `submit` serializes the whole admission, so `busy` covers another admission in progress as well as a turn in flight. It decides in this fixed order, each step before any row: `hub-stopping` (wire literal) after `drain`; `latched` while the service reclaim latch is latched; `busy` while another admission or a turn is in flight; `unmeasurable`, or `over-bound` on a fresh baseline, from `measureEpisodeWorkingSet`; `carrier-unavailable` when `agents-hub` binding/session availability check fails and no episode is open (raising one deduplicated `CARRIER_UNAVAILABLE` alarm; `sdk-unavailable` remains in the closed refusal list only as wire compatibility and has no current producer); `duplicate` from `findHumanTurn`; then, when the candidate overflows only the open episode's projection, the `growth-bound` seal and a re-measure against the fresh baseline, otherwise a seal decided by `sealDecision` (growth or idle) with its own re-measure, `openEpisode` when none is open, `claimHumanTurn`, and the first or follow-up `agents-hub` `turn`. Every wait — a growth or idle seal — is followed by a stopping recheck before the claim, and a drain that began while waiting closes its opened episode with no claim or turn. Once the claim succeeds the turn is admitted: a session-open or prompt failure after that point is durable in its aborted outcome, never reported as a pre-admission refusal. Human text is measured as delivered (so a marker collision is refused `unmeasurable` rather than rewritten into a pass) and then `neutralizeMarkers(redact(text))` is stored.

**Composition.** The baseline is `composeEpisodeBaseline({ standing, tail })`: the frozen standing text, `STANDING_END`, then each tail row as `timeline <sequence> <kind>: <text>` with continuation lines re-prefixed. The first turn message of an episode is `composeFirstInput({ baseline, turn })`; every follow-up sends only its own text. Within an episode the baseline bytes are never re-sent or replaced by Factory, and a new episode re-freezes them from a fresh Identity version and tail. Driver-owned preambles are not part of Factory's baseline.

**Measure and bounds.** `measureEpisodeWorkingSet` measures Factory's would-be-resent projection — baseline, admitted texts and the candidate — as `Buffer.byteLength(JSON.stringify({ baseline, admitted, candidate }), "utf8")`. It reads no usage or cache counter. A marker collision or empty standing text is `unmeasurable`; a payload over `EPISODE_WORKING_SET_LIMIT_BYTES` (the growth bound plus the reserved margin) is `over-bound`. `sealDecision({ now, lastAdmittedAt, projectedBytes, trigger })` is the seal rule: an outside trigger first, then `projectedBytes + reservedMarginBytes >= growthBoundBytes`, then `now - lastAdmittedAt >= idleBoundMs`. Outside seal triggers on `agents-hub` also include explicit driver evidence that context was compacted or replaced mid-episode and driver-reported session/model-catalog incompatibility; both map to the existing `assertion-failed` seal reason (replacing the retired DSH composition-assertion trigger, and distinct from a turn-deadline abort which seals with `turn-failed`), so the `{reason}` enumeration and the controlled rotation copies below stay unchanged. The numeric bounds below are seeds (measured by fake clock unless noted), not manifest versions:

| Bound | Seed | Measured |
|---|---|---|
| `turnDeadlineMs` | 300 000 | fake clock only |
| `idleBoundMs` | 600 000 | fake clock only |
| `deferralBoundMs` | 900 000 (> idle bound) | fake clock only |
| `growthBoundBytes` | 524 288 | fake clock only |
| `reservedMarginBytes` | 32 768 | not measured |
| `tailBudgetBytes` | 16 384 | fake clock only |
| `processLifetimeMs` | 86 400 000 (≤ 2 147 483 647) | not measured |
| `initializeTimeoutMs` | 60 000 | not measured |

**Seal and reclaim.** A seal waits for the turn boundary and calls `agents-hub` `close()`; `drain()` cancels a turn in flight via `agents-hub` `cancel`, seals with `drain`, and resolves only after the interrupted admission has settled and the session close/`ReclaimProof` path has run. The episode appends `sealed` and, only when `ReclaimProof` proves `tree_exit == Gone`, `reclaimed` (both at attempt 0) plus the controlled rotation copy; an unproven proof writes the unsuccessful copy instead, latches the service reclaim latch and raises one alarm. A turn past `turnDeadlineMs` is cancelled via `agents-hub` `cancel` and closed, writes one `OUTCOME_TURN_ABORTED` row and seals with `turn-failed`; a failed/aborted turn's session is not reused for later turns and is closed with the same reclaim check. An open that fails closes according to its returned proof (or `unverified` if none). A submission that finds the service already latched writes `sealed` without `reclaimed` and the unsuccessful copy, never the rotation copy. The idle timer is scheduled when a turn settles, so an idle episode is sealed and closed without a further submission, and the timer is cancelled at every seal, drain and new turn.

**Usage.** Each `agents-hub` turn usage report (normalized by the thin adapter into uncached input, cache-read, cache-write and output token counts) becomes one `appendModelCall` row in order as reported; a field the driver did not report is stored as NULL, never zero. Usage from an aborted/refused-after-claim turn still records the counts reported so far. No routing, sealing, admission or escalation decision reads usage or cache counters.

**Restart accounting.** Before the first episode launch in a new process, one idempotent recovery pass settles open episodes recorded without `reclaimed` for all factories sharing the store, before any resident session is constructed or wake launched — so a live episode owned by the current process is never settled as an orphan. Restart reclamation closes tracked sessions and verifies process-tree absence through `ReclaimProof`/driver session state rather than trusting a recorded `pgid` alone; `gone` (`tree_exit == Gone`) closes the episode with `sealed`, `reclaimed` and the `restart` rotation copy, while an `alive`/`unverified` result closes `sealed` only, writes the unsuccessful copy, latches the service reclaim latch and raises one alarm. Every `human` row that neither a `reply` row nor an `OUTCOME_TURN_ABORTED` row settled gets one `OUTCOME_TURN_ABORTED` row. Settlement is idempotent (marked by its attempt-0 outcome row), so repeated recovery writes nothing twice; an episode left open by an unproven reclaim gains only its late `reclaimed` transition once the tree is proved gone. A recovery that throws latches the service reclaim latch and raises one alarm instead of marking itself complete. No previous external Harness session is implicitly adopted and no prompt is replayed.

### Working Set admission contract

**Serialization.** The Working Set is one string, the episode's first Factory-authored turn input: `composeFirstInput({ baseline, turn })` from the pure-domain layout module (`packages/hub/src/foreman-working-set.ts`).

- `baseline = standing + STANDING_END`. The replayed timeline tail is dynamic input and never enters the frozen standing text.
- Each replayed Archive row renders as `timeline <sequence> <kind>: <text>`, and every line break inside `text` starts a new line with the same prefix, so a reply cannot pose as another row.
- The event line is `event: cell.ready cell <cellId>`.
- `turn` is the rendered rows in ascending `sequence` order, then the event line, joined by `\n`.

**Measure and bound.** `measureWorkingSet` (pure-domain Working Set module, `packages/hub/src/foreman-working-set.ts`) returns the composed input and its size as `Buffer.byteLength(JSON.stringify(firstInput), "utf8")`: the bytes of the first input's JSON string payload, the two quotes included. The escaped payload is the measured unit because a control character is one raw UTF-8 byte but six escaped bytes. `WORKING_SET_LIMIT_BYTES` is 128 KiB, and a payload above it is `over-bound`.

**Episode measure.** The resident path measures beside the one-shot path: the baseline composed from the frozen standing text and the bounded tail, the texts admitted so far in the episode, and the candidate. Its hard ceiling is the growth bound plus the reserved margin. A candidate that overflows only the open episode's projection seals the episode with `growth-bound` and is measured again against the fresh baseline; only a payload that overflows that fresh baseline is refused `over-bound`. `sealDecision` reads exactly `now`, `lastAdmittedAt`, `projectedBytes` and `trigger`; no usage or cache field is part of it.

**Refusal before model admission.** A Working Set is refused, and no `agents-hub` turn is sent, when:

| Refusal | Condition |
|---|---|
| `unmeasurable` | The replay projection could not be read, or `identity.snapshot` is not JSON holding an object with a non-empty string `standing`. No default standing text exists. |
| `unmeasurable` | `STANDING_END` or `BASELINE_END` occurs in the composed input other than exactly once each. |
| `over-bound` | The JSON-escaped payload bytes exceed `WORKING_SET_LIMIT_BYTES`. |

A refusal appends the `refused` transition and the controlled refusal outcome row (`episode refused before process start` on the wake path, or the controlled pre-admission refusal on the human-turn path); no cache count, screen text or model output takes part in it. The measure's internal reason tags (`malformed-snapshot`, `marker-collision`) are implementation detail and do not cross the service boundary: `WakeResult` carries only `unmeasurable` or `over-bound`.

### Archive framing and secret boundary

**Marker rules.** The two protocol markers, `STANDING_END` and `BASELINE_END`, are inserted only by the composer. Any other text that reaches an Identity snapshot or an Archive row passes `neutralizeMarkers` first (pure-domain framing helper in `packages/hub/src/foreman-working-set.ts`): each occurrence of a marker core, `[standing end]` or `[baseline end]`, with or without its line breaks, gets a full-width `]` (U+FF3D). The admission count above then verifies the invariant instead of trusting it. The read side never rewrites stored text: a colliding row is refused, and a correction is a new appended row. Marker framing and layout serialization are pure string functions and do not depend on any Harness runtime.

**Archive `text` rules.** `text` is one of exactly four sources:

| `kind` | `text` | Source |
|---|---|---|
| `event` | `cell.ready → episode opened` | Factory literal; the presentation contract's `event` copy. No event payload or cell name. |
| `reply` | `neutralizeMarkers(redact(replyText))` | The terminal reply text from the `agents-hub` `turn` result, secret-screened with `redact`, plain text. |
| `human` | `neutralizeMarkers(redact(text))` | The admitted human turn's text, screened by Factory before `claimHumanTurn`; non-empty text is never trimmed. |
| `outcome` | One of the controlled `outcome` copies of the presentation contract | Factory literal. No internal error or driver diagnostic text. |

**Secret boundary.** Credentials stay in each external Harness's own credential store; `agents-hub` hosts sessions without exposing provider credentials to Factory, and Factory/Desktop never pass API keys into the episode environment or prompt. Raw driver/child diagnostics and stderr are neither stored nor emitted nor logged, and episode lifecycle events carry only controlled fields (`factoryId`, `cellId`, `status` and closed `reason`). The audit test plants a `CREDENTIAL_SHAPES` value in a fake `agents-hub` reply and fake adapter error/log channel and asserts it is absent from every Archive row, every emitted event and every captured console call (`console.log`, `console.error`, `console.warn`, `console.info`).

### Timeline presentation contract

> **Desktop view status.** The former Tauri DOM console, `apps/desktop/src/status.ts`, `apps/desktop/src/timeline.ts` and the Tauri `read_foreman_timeline` IPC were removed by the native-shell cutover. The record fields, summary copy and view-state rules below are the normative read-view contract: the read-only projection (`projectTimeline`) enforces the record contract today, while the NSH timeline view that renders this same contract is not yet wired to the console. The current `ReadinessHull.tsx` renders no timeline rows; production UI wiring and streaming passthrough remain open.

**Timeline view.** A factory's timeline view is headed `Foreman timeline — {factory_display_name}` for the selected factory and renders records in ascending Archive `sequence` order, the order Factory admitted them. It has no cross-factory aggregation, pagination, composer, retry control, tool output renderer or second timeline window.

#### Record fields and row copy

Each projected timeline record has four required fields, plus one optional field that only the outcome row recording a pre-provider carrier/brain-unavailable failure carries:

| Field | Required product contract |
|---|---|
| `sequence` | Monotonically increasing integer within the factory; stable row key and sort order, not displayed. |
| `occurred_at` | ISO 8601 timestamp with an explicit offset; rendered as local 24-hour `HH:mm` and exposed to assistive technology as the full localized date, time and zone. |
| `kind` | One of `event`, `reply`, `outcome` or `human`; selects the controlled summary form below. |
| `summary` | Complete secret-screened plain-text row copy, excluding the timestamp. Raw Archive payloads, internal error text, credentials and tool/provider payloads are never supplied as substitutes. |
| `carrierOutcome` | Optional. Present only on the one `outcome` row that records a pre-provider carrier failure: the closed `{outcome: "aborted", reason: "carrier-unavailable", actionTaken: false, providerRequested: false, alarm, message}` result produced by Factory's controlled pre-provider failure path (not by MCP receipts), with the correlated `alarm` or an explicit `null` and the resolved no-alarm copy. Its `summary` is the paired fixed copy below, and the field is absent from every other row and kind. |

The `summary` forms are exact (these strings are stable presentation copy; their underlying proof comes from `agents-hub` turn and `ReclaimProof` evidence as specified above):

| `kind` / outcome | Visible summary after the timestamp |
|---|---|
| `event` | `{event_name} → episode opened`; the initial supported event yields `cell.ready → episode opened`. |
| `reply` | `foreman reply: "{reply_text}"`; the full secret-screened reply is plain text, not Markdown, HTML or tool output. |
| `human` | `you wrote: "{text}"`; the full secret-screened human text is plain text, not Markdown, HTML or tool output. |
| `outcome` — sealed and reclaimed successfully | `episode sealed (process exit), child reclaimed` |
| `outcome` — admission refused before session/turn start | `episode refused before process start` |
| `outcome` — a human turn admitted and ended without a reply | `human turn ended without a reply` |
| `outcome` — a resident episode sealed by a named cause | `episode sealed ({reason}), child reclaimed` when `ReclaimProof` proves `tree_exit == Gone`, `{reason}` one of `growth-bound`, `idle-bound`, `drain`, `assertion-failed`, `turn-failed`, `deferral-expired`, `restart`; otherwise `episode ended without a clean seal/reclaim outcome` |
| `outcome` — a pre-provider carrier failure whose alarm is recorded | `The factory action carrier is unavailable. No action was taken and no model request was sent. An operator alarm has been recorded.` |
| `outcome` — the same failure whose alarm persistence was not confirmed | `The factory action carrier is unavailable. No action was taken and no model request was sent. The operator alarm could not be durably recorded.` |
| `outcome` — every other unsuccessful terminal result | `episode ended without a clean seal/reclaim outcome` |

A record missing a required field, carrying a genuinely extra or unknown field, or holding an invalid field value is not partially rendered. Projection attaches `carrierOutcome` only to the outcome row whose `summary` is one of the two carrier copies above; another kind carrying that copy is not treated as a carrier outcome, and an `event` row with any other text fails the read. The read is treated as failed and enters `unavailable` or `stale-read` according to whether last-good records exist.

#### View states and exact copy

| State | Entry condition | Visible content |
|---|---|---|
| `loading` | Initial read with no cached records | Heading plus `Loading Foreman timeline…`; no empty-state copy. During a later refresh, existing rows remain visible instead of a loading-only view. |
| `empty` | Successful read containing zero records | Heading plus `No Foreman timeline records yet.` |
| `records` | Successful read containing one or more valid records | Heading and the ordered rows; no additional status copy. |
| `unavailable` | Failed or malformed read with no last-good records | Heading plus `Foreman timeline is unavailable. Reopen this window to try again.` No partial or fabricated rows. |
| `stale-read` | Failed or malformed refresh with last-good records | Heading, all last-good rows, plus `Foreman timeline could not be refreshed. Showing the last loaded records.` |

#### Accessibility behavior

- The visible heading labels a semantic `section`; records are an ordered list (`ol`/`li`) in the same ascending order as the visual rows.
- Each timestamp uses a machine-readable `time` element. Its accessible name includes the full localized date, time and zone even though the visible time is `HH:mm`.
- Language tags separate controlled copy from archive text. The console document declares `lang="zh-CN"`, so an untagged string takes that document language. Each controlled English fragment carries `lang="en"`: the `Foreman timeline` heading label, the loading, empty, unavailable and stale-read copy, every event and outcome sentence, and a reply's or human row's frame — `foreman reply: "` or `you wrote: "` with its opening quote, and the closing quote. The quoted reply or human text between those quotes is archive text and carries no tag, so it inherits the document language whatever language it was written in; a factory name carries no tag either. A reply or human summary that does not match that frame is one untagged part carrying the full summary. Each timestamp's `time` element carries the locale its text was formatted in — the formatter's resolved `Intl` locale — in rows and announcements alike; the announcement region carries no tag of its own.
- Loading, empty, unavailable and stale-read messages occupy one polite, atomic status region (`role="status"`, `aria-live="polite"`). The section is `aria-busy` while a read is pending. State changes never move focus.
- After initial rendering, appended rows are announced politely as additions without re-announcing the whole list. The decorative arrow in an event row is hidden from accessibility APIs; its accessible event text is `{event_name}, episode opened`.
- Stale and unavailable meaning is always visible text, never color or an icon alone. Long replies wrap without truncation and preserve line breaks. Rows have no interactive controls and remain in normal reading order.

### Timeline read contract

**Read entry point.** `projectTimeline` is the single read-only projection over Factory's Archive. The pure projection function is landed; the production read boundary and its callers are not wired yet, and the former HTTP route transport is retired with the standalone Node Hub gateway. A read boundary over it must pass the same caller authorization gate as other Factory read interfaces and write nothing to Archive, Identity or episode state.

| Condition | Controlled answer |
|---|---|
| Unauthorized caller | `UNAUTHORIZED`, fixed text; nothing of the request is echoed |
| Origin not allowed | `ORIGIN_REFUSED` |
| Runtime shutting down | `SHUTTING_DOWN` |
| No factory exists | `NOT_FOUND` |
| A stored row breaks the Archive `text` rules | `TIMELINE_UNAVAILABLE` with `details.sequence`; the row text is never echoed |
| Otherwise | `{ factoryName, records }` with `factoryName` = `redact(factory.name)`; `records` is `[]` for a factory without rows |

**Selected factory.** The read selects no caller-supplied factory id: it projects the first entry of Factory's durable factory list (hydrated registry), so the projected factory is the earliest-registered one and the same after a restart. The factory name is redacted before crossing any boundary; a name that redacts to empty is rejected as a malformed response by the client boundary, never rendered as an unnamed factory.

**Projection.** `projectTimeline` (`packages/hub/src/foreman-timeline.ts`, re-exported from `packages/hub/src/index.ts`) maps `listArchiveEntries` of that factory, in ascending `sequence`, to records with the four required fields `sequence`, `occurred_at`, `kind` and `summary`, plus the optional `carrierOutcome` on the one outcome row that records the closed carrier result. It never rewrites a row; the first row that breaks a rule fails the whole read. `projectTimeline`, `redact`, `TimelineRecord` and `TimelineSnapshot` are exported from the module owning the projection so tests exercise the production functions.

| `kind` | `summary` | Refused when |
|---|---|---|
| `event` | the row `text` | `text` is not exactly the `EVENT_TEXT` copy `cell.ready → episode opened` |
| `reply` | `foreman reply: "` + `text` + `"` | `redact(text)` differs from `text`: a credential shape survived the write boundary |
| `human` | `you wrote: "` + `text` + `"` | `redact(text)` differs from `text` |
| `outcome` | the row `text` | `text` is not one of the controlled outcome copies: the wake copies, `human turn ended without a reply`, or the seven rotation copies |

A row whose `occurred_at` is not an ISO 8601 timestamp with an explicit offset is refused the same way, whatever its `kind`. So is a value that matches that shape without naming a real instant: an out-of-range month, hour, minute or second, or a calendar day that does not exist (30 February, 31 April, 29 February outside a leap year). Factory's projection is the first value-validation boundary, and any transport/UI client validates `occurred_at` a second time as a real RFC 3339 instant (with a Rust/TS RFC 3339 parser owned by the desktop manifest, never a version copied here) before rendering.

**Read refresh and state mapping (read-view contract).** A timeline view refreshes on initial load and explicit refresh/reconnect; there is no requirement for a timeline push subscription. A read that fails, is refused or is malformed is one failed read: with rows from a last successful read on screen it is `stale-read` and every row stays; otherwise it is `unavailable` and no row is shown. A failed refresh after a successful empty read is `unavailable`. While a read is pending the section is `aria-busy` and rows already on screen stay instead of a loading-only view. The heading reads `Foreman timeline` until a successful read names the factory. Each read takes the next number of a monotonically increasing read generation, and only the latest read may publish its pending or settled outcome: an older response never clears `aria-busy` and never overwrites newer records. Once a successful read has named the factory, every later view keeps that name — a failed empty read shows `unavailable` under the same heading — and the next successful read announces only the rows the view did not already have. A malformed `occurred_at` is published as a normal failed read, never thrown during rendering.

### Event and episode lifecycle

1. A supported cell-transition event enters with a stable derived `wakeId`.
2. Factory claims the wake once in SQLite and freezes an Identity version.
3. The episode service composes frozen baseline before event input and measures the Working Set.
4. An unmeasurable or over-bound turn is refused before any `agents-hub` turn and recorded as a terminal episode outcome.
5. An admissible wake takes the drain slot, appends `admitted`, and opens a one-shot `agents-hub` session on the selected external Harness; reply evidence is the `agents-hub` turn's terminal reply and completion reason.
6. The episode seals by calling `agents-hub` `close()` and records `reclaimed` only when `ReclaimProof` proves `tree_exit == Gone`; no brain process tree remains.

### Data records

| Record | Required identity | Mutability | Notes |
|---|---|---|---|
| Wake claim | `factory_id`, `wake_id` | Insert once | Redelivery/restart deduplication. |
| Identity version | `factory_id`, version | Immutable | Frozen baseline source. |
| Episode | `factory_id`, `wake_id`, attempt | Append-only transitions | Open/admit/seal/reclaim. |
| Archive entry | `factory_id`, sequence | Append-only | Timeline, replay and conversation source; `kind` is `event`, `reply`, `outcome` or `human`. |
| Turn claim | `factory_id`, `turn_id` | Insert once | A human turn's deduplication fact and the `sequence` of its `human` row. |
| Episode process record | `factory_id`, `episode_id` | Insert once | Legacy-compatible `pgid` column; never reclaim evidence without `ReclaimProof`. |
| Model call | `factory_id`, `episode_id`, `turn_id`, `call_index` | Append-only | Usage counts reported by `agents-hub`; an absent count stays NULL. |
| Working Set | episode id | Disposable | Measured request projection; never a record. |

## Invariants

> Items naming `agents-hub` sessions, `ReclaimProof` and the absence of retired DSH producers hold in the current in-process runtime, as do Archive append-only, claim dedupe, replay-cutoff and read-view rules.

- Wake redelivery, including after restart, produces one episode claim and at most one one-shot `agents-hub` session open for that wake; a duplicate writes no row and starts no session.
- Every claimed wake has an `opened` transition and an `event` row before it waits, opens a session or is refused; a duplicate writes none.
- Archive plus the recorded Identity version and the episode's opening `sequence` rebuild Factory's authored replay projection exactly; a later Archive append does not change it.
- Baseline precedes dynamic input in Factory's first turn message of an episode; no dynamic per-turn value enters the frozen standing text, and within an open episode Factory never rewrites admitted history.
- Unmeasurable or over-bound Working Sets are refused before any model turn is sent on `agents-hub`.
- At most one active Foreman brain session exists per factory at any time; workers never run inside a Foreman brain session.
- A session's clean seal/reclaim outcome requires both the `agents-hub` turn/session outcome and `ReclaimProof` with `tree_exit == Gone`. `reclaimed` is never written on an unproven reclaim, and an unproven reclaim latches the service reclaim latch and raises one deduplicated alarm.
- No cache or usage counter participates in routing, sealing, admission, acceptance or escalation decisions; absent driver usage counts are stored as NULL, never zero.
- `agents-hub` episodes run with zero Cordis patches, zero stripped Harness tools, zero Factory host plugins and zero Factory credential custody; no driver secret, raw stderr or credential shape reaches Archive rows, emitted events or logs.
- No retired DSH runtime producer is used as episode evidence: no managed `dshHome` descriptor open, `DshRunner` stdout `final` framing, `foreman-headless.yml`/`foreman-sdk.yml` profile composition snapshot, Phase 0 snapshot publication, or MCP readiness receipt files.
- Timeline rows contain the four required fields `sequence`, `occurred_at`, `kind` and `summary` — plus the optional `carrierOutcome` carried only by the one outcome row recording a closed pre-provider carrier failure — appear in ascending `sequence` order and use the exact controlled copy in the presentation contract.
- The timeline read-view exposes the labelled section, ordered list, machine-readable timestamps, per-fragment language tags, polite status announcements and focus-stable updates defined above; replies remain full plain text and state meaning is not color-only.
- Factory identity and display metadata survive a restart: the rehydrated registry answers with the same `id`, `name`, `charterPath` and `runState`, and that factory's Archive rows read back through the timeline read.
- The read-only timeline survives view reload without changing Archive, Identity or episode state (beyond idempotent restart accounting on the conversation read) and exposes no credential, token or raw tool secret.
- The timeline read writes no Archive rows and never rewrites or partially renders a stored row; a row outside the Archive `text` rules fails the whole read.
- Read-view concurrency rule: only the latest timeline read generation can change view state; an older response never clears `aria-busy` and never overwrites newer records. A view keeps the factory name once a successful read named it, and accepts `occurred_at` only as a real RFC 3339 instant.

## Where it lives

| Concern | Path |
|---|---|
| Archive/Identity schema, append rules, replay and list reads | `packages/node/src/workspace/foreman-archive.ts`, schema setup via `packages/node/src/workspace/lease.ts` (bound to `mstar-store` via `apps/desktop/src/store-nsh.ts`) |
| Factory registry schema and row reads/writes | `packages/node/src/workspace/factory-registry.ts` |
| SQLite store contract and single-writer binding | `packages/node/src/workspace/store-contract.ts`, `apps/desktop/src/store-nsh.ts`, `apps/desktop/ext/mstar-store/` |
| Episode lifecycle, C1 deferral, session serialization and controlled Archive copy | pure-domain episode modules `packages/hub/src/foreman-episode.ts` and `packages/hub/src/foreman-resident.ts`, mounted in-process by `apps/desktop/src/single-process-hub.ts` |
| `agents-hub` brain session producer | linked `agents-hub-nshm` module in `apps/desktop` via the thin TypeScript adapter (`openSession`, `turn`, `cancel`, `close` → `ReclaimProof`) |
| Marker framing and Working Set measurement | pure-domain layout/framing/working-set helpers in `packages/hub/src/foreman-working-set.ts` |
| Reply redaction | pure-domain `redact` helper in `packages/hub/src/foreman-redact.ts` |
| Timeline projection | `projectTimeline` in `packages/hub/src/foreman-timeline.ts` (re-exported from `packages/hub/src/index.ts`); the pure projection is landed, while the production read boundary and its callers are not wired yet (the HTTP route transport is retired) |
| Factory registry hydration | pure-domain store hydration in `packages/hub/src/store.ts` (`createStore`), hydrated from the shared `LeaseDb` |
| Console hull and future timeline surface | `apps/desktop/App.tsx`, `apps/desktop/src/components/ReadinessHull.tsx` (current readiness hull; no timeline rendering yet) |
| Related specs | [foreman-dsh-hc-boundary.md](foreman-dsh-hc-boundary.md), [foreman-conversation.md](foreman-conversation.md), [factory-alarm-and-escalation-result.md](factory-alarm-and-escalation-result.md) |

## Change obligations

- Changing the `agents-hub` producer seam (session open/turn/cancel/close shape, usage normalization or `ReclaimProof` handling) updates this page, [foreman-conversation.md](foreman-conversation.md) and the thin-adapter tests (TypeScript adapter fakes plus the `hub.registerAcpAgent()` probe in `apps/desktop/src/agents-hub-nshm.probe.test.ts` over `apps/desktop/tests/mock-acp.mjs`) in the same change.
- A change to the Archive `text` rules, the controlled outcome copies or the event copy updates `projectTimeline`'s refusal rules and this page's presentation contract in the same change; presentation strings are never casually renamed to match new prose.
- A new Archive `kind`, record field or timestamp format updates `projectTimeline` and the read-view field contract together.
- A change to the timeline read's authorization gate, factory selection rule or failure mapping updates this specification and its read-boundary tests.
- A change to the `replayProjection` cutoff, or to where the `opened` transition and the `event` row are written, updates the Archive and episode unit tests and the Working Set serialization tests together.
- A change to the `factories` table shape, `writeFactory`'s write-before-publish order or startup hydration updates the factory-registry and restart tests and the first-factory selection rule above together.
- A change to a view state, entry condition, row copy or accessibility behavior updates the presentation contract and the deterministic view fixture tests in the same change.
- A factory picker, cross-factory aggregation or a timeline push subscription is a design change: it reopens this read contract and requires an ADR update before any code lands.
