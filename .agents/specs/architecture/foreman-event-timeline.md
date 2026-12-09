# Architecture: Foreman event timeline

## Scope

One factory-owned Foreman path: wake admission, Archive and Identity state, Working Set composition and measurement, the bounded resident `sdk` episode beside the headless one-shot, and the read-only timeline projection with its desktop view. It excludes the hotline route and UI, degraded continuation, tool action, offloading, distribution and live provider operations.

Two ADRs stay `proposed`; this page describes the named subset of them that is implemented:

- `.agents/adr/proposed/architecture/2026-12-03-foreman-continuous-timeline-and-cache-episodes.md`
- `.agents/adr/proposed/architecture/2026-12-01-foreman-dsh-embedding-channel.md`

## Current state

- The foreman profiles carry closed condensation rows and a literal `personaPrefix`; `composeFirstInput` composes the first input and the Phase 0 layout judge is fixed.
- The managed dsh runtime and the supervised process launch/reclaim path exist.
- `ForemanPort` is a port declaration with no production adapter; the headless episode service is the production Foreman path.
- The factory owns Archive, Identity and factory-registry state in the Hub's lease database, runs at most one dsh child at a time through one child lease, and serves one read-only timeline route.
- A bounded resident `sdk` episode carries human turns: `foreman-resident.ts` holds the baseline, the admitted history, the bounds and restart accounting; `foreman-episode.ts` exposes the `turn` and `conversationState` entries beside the headless `wake`.
- The desktop console is the NSH readiness hull (I-000293): it renders host readiness, the real
  shortcut state and the unmigrated runtime slices. It renders no Hub status, sign-in state or
  Foreman timeline; those return with the runtime migration tracked by I-000294–I-000301.

### Factory registry

**Owner and storage.** `packages/node/src/workspace/factory-registry.ts` owns the `factories` table on the same `<stateDir>/hub-state.sqlite` file; `openLeaseDb` creates it idempotently, so a Hub that never registered a factory reads an empty registry. The Hub stays the only writer.

**Schema.** One row per factory, ordered by an explicit monotonic creation key `seq INTEGER PRIMARY KEY AUTOINCREMENT`, with `factory_id TEXT NOT NULL UNIQUE`, carrying `name`, `charter_path` and `run_state`, where `run_state` is `running` or `sleeping`. `writeFactory` upserts on `factory_id` and never rewrites `seq`, so a rename keeps the row's creation position. `readFactories` returns every row in creation order (`ORDER BY seq`), the order the Hub published them, independent of physical row order; `seq` orders reads and is not part of the domain `Factory`.

**Legacy table upgrade.** A `factories` table written before `seq` existed has no creation key, so `openLeaseDb` rebuilds it in one transaction: it creates the current table beside the legacy one, copies every row's `factory_id`, `name`, `charter_path` and `run_state`, and assigns each copied row its `seq` in legacy `rowid` order, so every factory and the order it was registered in survive the open. A database whose `factories` table already carries `seq` — a fresh state directory or one the current schema created — is left unchanged.

**Durability and startup hydration.** `putFactory` writes the row before it updates the in-memory map, so a factory is durable before it is published and announced. `startListener` builds the store with `createStore(db)`, whose construction reads every row into the map once; the registry a request sees after a start is therefore the file, not process memory. `GET /status` and the timeline route read that same map, and a new registration writes both.

**Restart read.** A stop and start over one state directory reopens the same file through `openLeaseDb`; the hydrated registry answers `GET /status` with the same `id`, `name`, `charterPath` and `runState`, and that factory's Archive rows remain readable through `GET /foreman/timeline`.

**Secret boundary.** The registry stores `name` as supplied; both wire reads of registry state — `GET /status` and `GET /foreman/timeline` — pass every factory name through `redact(factory.name)` before serializing, so a credential-shaped name is stored but never exposed.

### Archive and Identity contract

**Owner and storage.** The node package owns the Archive/Identity contract: schema, append rules and the replay projection live in `packages/node/src/workspace/foreman-archive.ts`, beside the existing `lease.ts` persistence exemplar. Storage is the existing `<stateDir>/hub-state.sqlite` file on the Hub's existing `LeaseDb.connection`; `openLeaseDb` creates the Foreman tables idempotently. The Hub process is the only writer — it already opens that connection in `packages/hub/src/serve.ts` — and the module opens no connection of its own. There is no second runtime, no second database file and no Hub/node dual write; the Hub runs no Archive SQL of its own.

**Schema.** Seven append-only tables, one per data record below; the Working Set is never stored.

| Table | Key | Other columns | Rule |
|---|---|---|---|
| `foreman_wake_claims` | `(factory_id, wake_id)` | `identity_version`, `claimed_at` | Insert once; the row is the deduplication fact. |
| `foreman_identity_versions` | `(factory_id, version)` | `archive_after`, `snapshot`, `created_at` | Immutable; `version` is `MAX(version) + 1` per factory, `snapshot` is the frozen JSON, `archive_after` is the Archive high-water mark at freeze. |
| `foreman_episode_transitions` | `(factory_id, wake_id, attempt, step)` | `transition`, `at` | Append-only; `step` is `MAX(step) + 1` per episode; `transition` is one of `opened`, `admitted`, `refused`, `sealed`, `reclaimed`. |
| `foreman_archive` | `(factory_id, sequence)` | `wake_id`, `attempt`, `kind`, `occurred_at`, `text` | Append-only; `sequence` is `MAX(sequence) + 1` per factory; `kind` is `event`, `reply`, `outcome` or `human`. |
| `foreman_turn_claims` | `(factory_id, turn_id)` | `episode_id`, `human_sequence`, `claimed_at` | Insert once, with its `human` row in one transaction; the row is the turn's deduplication fact and names that row's `sequence`. |
| `foreman_episode_processes` | `(factory_id, episode_id)` | `pgid`, `launched_at` | Insert once when the tree launches; restart accounting reads the process-group id back. |
| `foreman_model_calls` | `(factory_id, episode_id, turn_id, call_index)` | `input_tokens`, `cache_read_tokens`, `cache_write_tokens`, `output_tokens`, `recorded_at` | Append-only; a count dsh did not report is stored as NULL, never as zero. |

`BEFORE UPDATE`, `BEFORE DELETE` and same-key `BEFORE INSERT` triggers on all seven tables abort, so append-only is a storage invariant rather than a convention; a correction is a new row. The insert guard exists because `INSERT OR REPLACE` on an existing primary key would otherwise delete the conflicting row without firing the DELETE trigger. It is schema-local: it changes no `recursive_triggers` setting and no lease pragma. No `DomainErrorCode` is added: the only refusal is `NOT_FOUND` from the replay read.

**Pre-`human` upgrade.** SQLite cannot alter a CHECK, so an Archive written before the `human` kind existed is rebuilt by `migrateForemanArchive`, which `openLeaseDb` calls after the schema create. A table whose `sqlite_master.sql` already names `human` is left untouched. An older table is rebuilt in one `BEGIN IMMEDIATE`: the current table is created beside it, every row is copied ordered by `sequence`, the old table is dropped and the new one renamed, and the current trigger set is re-created in the same transaction. Any failure rolls back to the old table, rows, sequences and triggers unchanged.

**Human turns, episodes and model calls.** `claimHumanTurn` is one `BEGIN IMMEDIATE` that appends the `human` row and inserts its `turn_claims` row together, so a redelivered `turnId` answers `duplicate` with the first claim and writes nothing; `findHumanTurn` is the pre-open read that detects the duplicate. The `human` row's `wake_id` is the episode id and its `attempt` is the turn's ordinal in that episode, starting at `1`. `openEpisode` freezes a new Identity version and appends the episode's `opened` transition (`attempt 0`) in one transaction; its open instant is strictly after every recorded Identity version, which is what pairs the episode with its version in `listOpenEpisodes`. `recordEpisodeProcess` writes the launched tree's `pgid` once, and `listOpenEpisodes` returns every episode with `opened` and no `reclaimed`, with its frozen version, cutoff and recorded `pgid` or `null`. `appendModelCall` stores what dsh reported per call, an absent count as NULL. `listArchiveTail` selects whole rows before `beforeSequence`, newest first, until the next row's UTF-8 `text` bytes would cross the budget, and returns the selection oldest first; a partial row is never returned.

**Wake claim and Identity versioning.** `claimWake` is one `BEGIN IMMEDIATE` transaction that inserts the wake claim and freezes the next Identity version together. Redelivery of a claimed wake — in the same process or after a restart — returns `duplicate` with the original claim and writes nothing, so no second turn is created. A restart reopens the same file through `openLeaseDb`; every row survives.

**Replay projection.** `replayProjection({ factoryId, identityVersion, throughSequence })` returns the immutable Identity version plus that factory's Archive entries whose `sequence` is greater than the version's `archive_after` and less than or equal to `throughSequence`, in ascending `sequence` order. `throughSequence` is required: an episode passes the `sequence` of its own `event` row, so its admitted input is exactly the rows admitted up to its opening and no later wake can change it. It is a pure read of stored rows, so the same Archive plus the same recorded version and cutoff rebuilds the same projection. `claimWake` freezes `archive_after` at the factory's current `MAX(sequence)` and replay ends at the episode's own opening `event` row, so a replayed timeline is exactly that row and a Working Set carries no earlier reply or outcome history.

**Framing boundary.** Archive entries are structured rows with one column per field, so the storage layer has no text delimiter to collide with. Serialization framing of the Working Set is defined in [Working Set admission contract](#working-set-admission-contract); Archive text rules and the secret boundary in [Archive framing and secret boundary](#archive-framing-and-secret-boundary). The timeline projection consumes the same Archive `text` rules and screens a reply with the same `redact` boundary.

### Headless episode runtime contract

**Owner and shape.** `packages/hub/src/foreman-episode.ts` owns the episode lifecycle; `createForemanEpisodeService(deps)` returns `ForemanEpisodeService { wake(input: WakeInput): Promise<WakeResult>; stop(): Promise<void> }`. `WakeInput` is `{ factoryId, cellId, event: "cell.ready" }`. `WakeResult` is a controlled union — `duplicate`, `refused` with `unmeasurable`, `over-bound` or `carrier-unavailable`, `aborted` with `carrier-unavailable`, `sealed`, or `unsuccessful` with one of `completed`, `no-final`, `incomplete`, `runner-failed`, `child-unreclaimed`, `carrier-unavailable`, `hub-stopping` — and never carries child output or a free-text diagnostic. The service holds no Archive SQL: it calls the node package's Archive operations.

**Wake identity.** One Hub landing success is the one supported transition. `packages/hub/src/server.ts` calls `wake` immediately after the landed cell is stored and the `cell.created` bus event is emitted, as `void Promise.resolve().then(() => wake(...)).catch(() => undefined)`: not awaited, with a synchronous throw and an asynchronous rejection both swallowed there, so the landing response is unchanged and nothing becomes an unhandled rejection. The wake id is derived, never supplied: `wakeId = "cell.ready:" + cellId`, and the claim key is `(factory_id, wake_id)`. The same `(factoryId, cellId, event)` entering `wake` again — in the same process or after a restart — derives the same id; `claimWake` answers `duplicate` and the service writes no transition, no Archive row and starts no child.

**Identity snapshot.** The snapshot handed to `claimWake` is `JSON.stringify({ standing: FOREMAN_STANDING })`: the constant standing text from `packages/hub/src/dsh/working-set.ts`. Only `archive_after` moves between versions, so a version is the replay starting point and the baseline carries no dynamic value.

**One-child ownership.** One service owns at most one dsh child, through one queue and a `draining` flag. `wake` reads `stopped` before anything else: once the service is stopping or stopped it resolves `unsuccessful` with reason `hub-stopping` before `claimWake` and writes no row, so a landing that finishes after `stop()` can neither touch a closed db nor leave a claim. Otherwise `wake` claims, appends `opened` and the `event` row immediately — before the wake is enqueued, never when it is played — keeps that row's `sequence` as the episode's replay cutoff, then enqueues the claimed wake unless that factory's resident episode is open or its deferred queue still holds an older claim, in which case it defers; a wake that arrives while a headless child is owned therefore waits in the drain. Every claimed wake has an opening record, even when `stop()` or the unreclaimed latch later refuses it; a duplicate writes nothing. When the drain finds the queue empty it clears `draining` and re-checks the queue once: a wake enqueued between the last empty check and the clear saw `draining` set and started no drain, so a non-empty queue after the clear restarts the drain, and a queued wake is never left unstarted. `stop()` refuses each queued wake (transition `refused`, outcome row `episode refused before process start`, reason `hub-stopping`), closes the shared lease's admission before it awaits any resident drain — resolving a pending acquire with `null` and releasing a hold a resident was granted but never used — waits for every admission in progress to settle, aborts the owned child and waits for its result before returning, so no resident can claim or launch after stop began. A refused wake is terminal: the claim is insert-once, so the same event is never retried.

**C1 deferral.** A wake claimed while its factory's resident episode is open never enters that episode and starts no drain: it joins that factory's `deferred` queue with its `queuedAt`, and one timer is armed per factory for its oldest `queuedAt + deferralBoundMs` (`EPISODE_BOUNDS.deferralBoundMs`, above the idle bound). When a factory's timer fires, the service hands that factory's deferred wakes to the drain before it seals the resident with `deferral-expired` — the seal waits for a turn in flight to end — so the wake's lease wait is registered ahead of a human admission that has not opened its replacement episode, and the timer never starts a second child. When another factory's wake — or this factory's own older wake — already owns the drain, the claim stays deferred instead and preempts the replacement at its first turn boundary: the admission's cleanup seals the replacement with `deferral-expired`, and that reclaim releases the overdue wake, so an occupied drain cannot strand it behind a reusable replacement. That retained preemption belongs to the expired claim and is spent only when that exact claim acquires the lease or is refused, so no other wake of the factory consumes it. A resident sealed by any other cause releases that factory's deferred wakes at the reclaim, once a turn in flight has ended: a human turn whose admission took the lease position before the bound expired goes first and runs its own episode, and a wake whose bound had already expired keeps its preemption — when it fires with no open episode while that admission owns the next lease position, it stays deferred and runs at the replacement episode's first turn boundary instead of losing its deadline to the drain. While that factory's deferred queue is non-empty, a later wake of the same factory joins it too, so a wake claimed during the admission's wait for the shared lease never overtakes the older deferred claim. One factory's expiry seals and releases only that factory; another factory's resident and its deferral deadline are untouched. `stop()` clears every timer and voids every deferred wake through the existing `hub-stopping` refusal, one `episode refused before process start` outcome row each, and resolves only after an expiry in progress has settled. `ForemanEpisodeDeps` takes `deferralBoundMs`, `setTimer` and `clearTimer` as seams; production leaves the timer seams unset, and `ResidentEpisode.onReclaimed` is the reclaim boundary the service releases behind.

**Child lease.** The single child slot is `ChildLease` from `packages/hub/src/foreman-child-lease.ts`, the same owner a resident episode shares. `createChildLease()` grants one hold at a time in arrival order: `acquire` resolves once the previous holder releases `gone`, and `tryAcquire` grants at once while the slot is free, so a wake's child still starts in the landing's own tick instead of a later microtask. `release("alive" | "unverified")` latches the lease for the rest of the Hub's lifetime — every later `acquire` resolves `null` — and a second `release` on one hold is ignored. A survivor proved outside a hold latches it directly (`latch()`): restart settlement stops a child launch even while another holder occupies the slot. The episode takes the hold before `runner.run` and releases it as soon as the run returns, so a hold never outlives the child it guards. `ForemanEpisodeDeps.lease` injects the shared lease; the default is one the service alone owns. A hold handed off after `stop()` began is released `gone` and its wake refused `hub-stopping`, so no child starts after stop.

**Runner and managed home.** Production composition does not widen `SigninRuntime`. It re-opens the home handed over as `dshHome: HomeIdentity` through `openManagedHome({ ok: true, path, identity, ownership: "marked" })`, keeping the opener's existing inode and marker verification, and builds the one `DshRunner` with `createRunner` over that home and the runtime's executable. A `DSH_HOME_*` refusal from the open is fail-closed: the Hub start fails with that error instead of running without episodes. A descriptor opened on a path that then fails is released in `finally`; the descriptor behind a built service is released when that service stops.

**Outcome evidence.** Reply and seal evidence come from the protocol `final` event plus the process exit, through `DshRunner.run` only. The final frame is the last stdout line whose parsed frame has `type === "final"`, the rule `packages/hub/src/dsh/phase0.ts` already applies, and the reply text is that frame's `text` member. The episode is sealed only when `RunOutcome.ok` is `true` and that frame's `reason.kind` is `"completed"`. `RunOutcome.message`, `RunnerCode` and both raw streams are never stored, emitted or logged. The episode passes no `env` to the runner: the guard's allowlisted environment is the only one.

**Reclaim sequence.** The runner's collection reclaims the tree once after the leader exits and reports survivors in `descendants`. `reclaimed` is appended when the run reports no survivors: a successful run, or a failed run whose `descendants` is `undefined`. A reported `alive` or `unverified` tree leaves the episode without a `reclaimed` transition, writes the unsuccessful outcome row, and releases the lease with that state, latching it as unreclaimed for the rest of the Hub's lifetime: no later wake acquires it and no later wake starts a child. A run that throws releases `unverified`: it proved nothing about the tree. Every queued wake, and every wake that arrives afterwards, is refused the same way — transition `refused`, outcome row `episode refused before process start`, result `unsuccessful` with reason `child-unreclaimed` — so no claim stays pending and no second child is started while a tree is unproven. A sealed episode's outcome row is written only after its tree is proven gone.

**Write order (admission order).** `opened` transition and `event` row `cell.ready → episode opened`; then either `refused` transition and outcome row `episode refused before process start`, or `admitted` transition, the run, the `reply` row when the verdict is completed, the `sealed` transition, `reclaimed` when the tree is proven gone, and finally the outcome row. `admitted` is appended only once the lease hold is taken and immediately before `runner.run`, so a wake that a shared holder or stop resolves to `null` records `opened → refused` and never claims admission. The outcome row copy is exactly the presentation contract's three `outcome` forms.

### Resident episode runtime contract

**Owner and wiring.** `packages/hub/src/foreman-resident.ts` owns one factory's resident episode: `createResidentEpisode(deps)` returns `{ submit, state, isOpen, seal, drain }`. `packages/hub/src/serve.ts`'s `productionEpisodes` builds one per factory over the managed home, shared with the headless path through one `ChildLease`, and passes the `open` seam (`openSdkSession` with `PROFILE_PATCHES.sdk`) and the `assert` seam (`checkContract(contractsFor(loadGeneration()).sdk, generation.snapshots.sdk)` is empty). `ForemanEpisodeService` gains optional `turn({ factoryId, turnId, text })` and `conversationState(factoryId)`; `stop()` closes the shared lease's admission, drains every resident before the headless queue, and waits for pending admissions; one home is closed once.

**Admission ends at the claim.** `submit` serializes the whole admission, so `busy` covers another admission in progress as well as a turn in flight. It decides in this fixed order, each step before any row: `hub-stopping` after `drain`; `latched` while the lease is; `busy` while another admission or a turn is in flight; `unmeasurable`, or `over-bound` on a fresh baseline, from `measureEpisodeWorkingSet`; `carrier-unavailable` when `assert()` is false and no episode is open (one `carrier-unavailable` alarm); `sdk-unavailable` stays in the closed refusal list only as older-Hub wire compatibility and has no current producer; `duplicate` from `findHumanTurn`; then, when the candidate overflows only the open episode's projection, the `growth-bound` seal and a re-measure against the fresh baseline, otherwise a seal decided by `sealDecision` (growth or idle) with its own re-measure, `openEpisode` when none is open, the lease acquire, `claimHumanTurn`, and the first or follow-up prompt. Every wait — a growth or idle seal, or the lease acquire — is followed by a `hub-stopping` recheck before the claim, and a hold granted by a reclaim after drain began is released `gone` with its opened episode closed and no claim or launch. Once the claim succeeds the turn is admitted: an open or prompt failure is durable in its aborted outcome, never reported as a pre-admission refusal. The human text is measured as delivered, so a marker collision is refused rather than rewritten into a pass, and is then `neutralizeMarkers(redact(text))` before it is stored or sent.

**Composition.** The baseline is `composeEpisodeBaseline({ standing, tail })`: the frozen standing text, `STANDING_END`, then each tail row as `timeline <sequence> <kind>: <text>` with continuation lines re-prefixed. The first prompt of an episode is `composeFirstInput({ baseline, turn })`; every follow-up sends only its own text. Within an episode the baseline bytes are never re-sent or replaced, and a new episode re-freezes them from a fresh tail.

**Measure and bounds.** `measureEpisodeWorkingSet` measures the would-be-resent projection — baseline, admitted texts and the candidate — as `Buffer.byteLength(JSON.stringify({ baseline, admitted, candidate }), "utf8")`. It reads no usage or cache counter. A marker collision or an empty standing text is `unmeasurable`; a payload over `EPISODE_WORKING_SET_LIMIT_BYTES` (the growth bound plus the reserved margin) is `over-bound`. `sealDecision({ now, lastAdmittedAt, projectedBytes, trigger })` is the whole seal rule: an outside trigger first, then `projectedBytes + reservedMarginBytes >= growthBoundBytes`, then `now - lastAdmittedAt >= idleBoundMs`. The bounds are seeds, marked as inferences until the implementing phase's measurement record says otherwise:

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

**Seal and reclaim.** A seal waits for the turn boundary and closes the session; `drain()` aborts a turn in flight, seals with `drain`, and resolves only after the admission it interrupted has settled. The episode appends `sealed` and, only when the proof is `gone`, `reclaimed` (both at attempt 0) plus the controlled rotation copy; an `alive` or `unverified` proof writes the unsuccessful copy instead. An unproven proof latches the lease and raises one alarm; a proof is never dropped and no child remains after a reclaim. A turn past its deadline kills the tree, writes one `OUTCOME_TURN_ABORTED` row and seals with `turn-failed`; a refused prompt's session is unusable and is reclaimed the same way, so no later turn reuses it; an open that fails releases the lease with its own proof. A submission whose lease wait resolves `null` because the lease already latched writes `sealed` without `reclaimed` and the unsuccessful copy, never the rotation copy. The idle bound is scheduled when a turn settles, so an idle episode is sealed and reclaimed without a further submission, and the timer is cancelled at every seal, drain and new turn.

**Usage.** Each `PromptResult` usage report becomes one `appendModelCall` row, in order, as reported; a count the wire did not carry stays `NULL`. A refused prompt still records the usage folded so far.

**Restart accounting.** Every child path settles the previous Hub's open episodes before it can launch, for every factory sharing the one lease and once per process: the service's one-shot recovery runs before the first resident construction or headless wake, so a live episode this process owns is never settled, and a survivor in any factory latches the lease before any factory launches. The headless wake path reads the Working Set afterwards; resident construction settles its own factory, and a live episode owned by that resident is never mistaken for one. A recorded pgid is proved with `treeState`; `gone` closes the episode with `sealed`, `reclaimed` and the `restart` rotation copy, while `alive` or `unverified` closes only `sealed`, writes the unsuccessful copy, latches the lease — even while another holder occupies it — and raises one alarm. Every `human` row that neither a `reply` row nor an `OUTCOME_TURN_ABORTED` row settled gets one `OUTCOME_TURN_ABORTED` row. Settlement is idempotent: the attempt-0 outcome row marks it, so repeated recovery writes nothing twice, and an episode left open by an unproven reclaim gains only its late `reclaimed` transition once the tree is proved gone. A recovery that throws latches the lease and raises one alarm instead of marking itself complete, so a partially settled recovery can never allow a later child launch. No previous dsh session is adopted and no prompt is replayed.

### Working Set admission contract

**Serialization.** The Working Set is one string, the episode's first input: `composeFirstInput({ baseline, turn })` from `packages/hub/src/dsh/layout.ts`.

- `baseline = standing + STANDING_END`. The replayed timeline is dynamic input and never enters the baseline.
- Each replayed Archive row renders as `timeline <sequence> <kind>: <text>`, and every line break inside `text` starts a new line with the same prefix, so a reply cannot pose as another row.
- The event line is `event: cell.ready cell <cellId>`.
- `turn` is the rendered rows in ascending `sequence` order, then the event line, joined by `\n`.

**Measure and bound.** `measureWorkingSet` in `packages/hub/src/dsh/working-set.ts` returns the composed input and its size as `Buffer.byteLength(JSON.stringify(firstInput), "utf8")`: the bytes of the first input's JSON string payload, the two quotes included. The escaped payload is the measured unit because the request body carries the string JSON-escaped — a control character is one raw byte but six escaped bytes — so the raw UTF-8 length does not bound the body. `WORKING_SET_LIMIT_BYTES` is 128 KiB, and a payload above it is `over-bound`.

**Episode measure.** The resident path measures beside the headless one: the baseline composed from the frozen standing text and the bounded tail, the texts admitted so far in the episode, and the candidate. Its hard ceiling is the growth bound plus the reserved margin. A candidate that overflows the open episode's projection is not refused: the episode seals with `growth-bound` and the candidate is measured again against the fresh baseline, and only a payload that overflows that fresh baseline is refused `over-bound`. The seal rule reads exactly `now`, `lastAdmittedAt`, `projectedBytes` and `trigger`; no usage or cache field is part of it.

**Refusal before model admission.** A Working Set is refused, and `DshRunner.run` is not called, when:

| Refusal | Condition |
|---|---|
| `unmeasurable` | The replay projection could not be read, or `identity.snapshot` is not JSON holding an object with a non-empty string `standing`. No default standing text exists. |
| `unmeasurable` | `STANDING_END` or `BASELINE_END` occurs in the composed input other than exactly once each. |
| `over-bound` | The JSON-escaped payload bytes exceed `WORKING_SET_LIMIT_BYTES`. |

A refusal appends the `refused` transition and the outcome row `episode refused before process start`; no cache count, screen text or model output takes part in it. The measure's internal reason tags (`malformed-snapshot`, `marker-collision`) are implementation detail and do not cross the service boundary: `WakeResult` carries only `unmeasurable` or `over-bound`.

### Archive framing and secret boundary

**Marker rules.** The two protocol markers, `STANDING_END` and `BASELINE_END`, are inserted only by the composer. Any other text that reaches an Identity snapshot or an Archive row passes `neutralizeMarkers` first (`packages/hub/src/dsh/framing.ts`): each occurrence of a marker core, `[standing end]` or `[baseline end]`, with or without its line breaks, gets a full-width `]` (U+FF3D). The admission count above then verifies the invariant instead of trusting it. The read side never rewrites stored text: a colliding row is refused, and a correction is a new appended row. `packages/hub/src/dsh/layout.ts` is imported and not modified, so layout scanner behavior is unchanged.

**Archive `text` rules.** `text` is one of exactly four sources:

| `kind` | `text` | Source |
|---|---|---|
| `event` | `cell.ready → episode opened` | Factory literal; the presentation contract's `event` copy. No event payload or cell name. |
| `reply` | `neutralizeMarkers(redact(replyText))` | The final frame's reply, secret-screened with `packages/hub/src/dsh/redact.ts`, plain text. |
| `human` | `neutralizeMarkers(redact(text))` | The admitted human turn's text, screened by the Hub before `claimHumanTurn`; non-empty text is never trimmed. |
| `outcome` | One of the controlled `outcome` copies of the presentation contract | Factory literal. No internal error text. |

**Secret boundary.** Credentials stay in dsh's own store. The episode passes no environment to the runner, raw child output and runner diagnostics are neither stored nor emitted nor logged, and `ForemanEpisodeEvent` carries only `factoryId`, `cellId`, `status` and `reason`. The audit is one test that plants a `CREDENTIAL_SHAPES` value in the fake reply and in the fake runner's stderr and asserts it is absent from every Archive row, every emitted event and every argument of every `console.log`, `console.error`, `console.warn` and `console.info` call captured for the episode.

**Headless profile and snapshots.** `packages/hub/src/dsh/profiles/foreman-headless.yml` disables the `session-title-llm` row, and the headless contract in `packages/hub/src/dsh/contract.ts` requires that row to exist and be disabled. The request-count evidence is the Phase 0 `COUNT headless-1 1` and `COUNT headless-2 1` lines of `layout-result.txt`. Because the profile dump changes, the snapshot generation in `packages/hub/src/dsh/snapshots/` is regenerated and published by the Phase 0 procedure's `--publish` mode, the only writer of the current generation; the JSON files are never edited by hand.

### Timeline presentation contract (historical; returns with I-000294–I-000301)

> **Superseded desktop implementation (I-000293).** The DOM console, `apps/desktop/src/status.ts`,
> `apps/desktop/src/timeline.ts` and the Tauri `read_foreman_timeline` IPC were removed with the
> native-shell cutover. The historical paragraphs below describe only the removed desktop view,
> its view states and its accessibility behavior; they are preserved for their return with the
> runtime migration tracked by I-000294–I-000301 (sign-in: I-000301; in-process bus: I-000297). The Hub
> route, projection and the record fields and summary forms restated under **Timeline read contract**
> below remain current.

**Historical desktop view (removed by I-000293).** The status window contained one section headed `Foreman timeline — {factory_display_name}` for the selected factory. It rendered records in ascending Archive `sequence` order, the order the factory admitted them. There was no cross-factory aggregation, pagination, composer, retry control, tool output renderer or second window.

#### Record fields and row copy

Each projected timeline record has four required fields, plus one optional field that only the
outcome row recording a post-claim carrier failure carries:

| Field | Required product contract |
|---|---|
| `sequence` | Monotonically increasing integer within the factory; stable row key and sort order, not displayed. |
| `occurred_at` | ISO 8601 timestamp with an explicit offset; rendered as local 24-hour `HH:mm` and exposed to assistive technology as the full localized date, time and zone. |
| `kind` | One of `event`, `reply`, `outcome` or `human`; selects the controlled summary form below. |
| `summary` | Complete secret-screened plain-text row copy, excluding the timestamp. Raw Archive payloads, internal error text, credentials and tool/provider payloads are never supplied as substitutes. |
| `carrierOutcome` | Optional. Present only on the one `outcome` row that records a post-claim, pre-provider carrier failure: the closed `{outcome: "aborted", reason: "carrier-unavailable", actionTaken: false, providerRequested: false, alarm, message}` result, with the correlated `alarm` or an explicit `null` and the resolved no-alarm copy. Its `summary` is the paired fixed copy above, and the field is absent from every other row and kind. |

The `summary` forms are exact:

| `kind` / outcome | Visible summary after the timestamp |
|---|---|
| `event` | `{event_name} → episode opened`; the initial supported event yields `cell.ready → episode opened`. |
| `reply` | `foreman reply: "{reply_text}"`; the full secret-screened reply is plain text, not Markdown, HTML or tool output. |
| `human` | `you wrote: "{text}"`; the full secret-screened human text is plain text, not Markdown, HTML or tool output. |
| `outcome` — sealed and reclaimed successfully | `episode sealed (process exit), child reclaimed` |
| `outcome` — admission refused before process start | `episode refused before process start` |
| `outcome` — a human turn admitted and ended without a reply | `human turn ended without a reply` |
| `outcome` — a resident episode sealed by a named cause | `episode sealed ({reason}), child reclaimed` when the tree is proven gone, `{reason}` one of `growth-bound`, `idle-bound`, `drain`, `assertion-failed`, `turn-failed`, `deferral-expired`, `restart`; otherwise `episode ended without a clean seal/reclaim outcome` |
| `outcome` — a post-claim, pre-provider carrier failure whose alarm is recorded | `The factory action carrier is unavailable. No action was taken and no model request was sent. An operator alarm has been recorded.` |
| `outcome` — the same failure whose alarm persistence was not confirmed | `The factory action carrier is unavailable. No action was taken and no model request was sent. The operator alarm could not be durably recorded.` |
| `outcome` — every other unsuccessful terminal result | `episode ended without a clean seal/reclaim outcome` |

A record missing a required field, carrying a genuinely extra or unknown field, or holding an invalid field value is not partially rendered. The Hub's projection attaches `carrierOutcome` only to the outcome row whose `summary` is one of the two carrier copies above; another kind carrying that copy is not treated as a carrier outcome, and an `event` row with any other text fails the read. The read is treated as failed and enters `unavailable` or `stale-read` according to whether last-good records exist.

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

**Hub route.** `GET /foreman/timeline` is the only timeline read. It passes the same Origin-then-bearer gate as `GET /signin` (the `refused()` closure in `packages/hub/src/server.ts`), reads no request body and writes nothing.

| Condition | Answer |
|---|---|
| Bearer missing or wrong | 401 `UNAUTHORIZED`, fixed text; nothing of the request is echoed |
| Origin not allowed | 403 `ORIGIN_REFUSED` |
| Hub shutting down | 503 `SHUTTING_DOWN` |
| No factory exists | 404 `NOT_FOUND` |
| A stored row breaks the Archive `text` rules | 503 `TIMELINE_UNAVAILABLE` with `details.sequence`; the row text is never echoed |
| Otherwise | 200 `{ factoryName, records }` with `factoryName` = `redact(factory.name)`; `records` is `[]` for a factory without rows |

**Selected factory.** The route takes no factory id: it projects the first entry of the Hub's factory list, the durable registry hydrated at startup, so the projected factory is the earliest-registered one and the same after a restart. The factory name is redacted before it crosses the wire, so a credential-shaped name never reaches a client; a readable factory still answers 200, and a name that redacted to nothing was judged `HUB_BAD_RESPONSE` by the removed desktop shell (I-000293).

**Projection.** `projectTimeline` in `packages/hub/src/foreman-timeline.ts` maps `listArchiveEntries` of that factory, in ascending `sequence`, to records with the four required fields `sequence`, `occurred_at`, `kind` and `summary`, plus the optional `carrierOutcome` on the one outcome row that records the closed carrier result. It never rewrites a row; the first row that breaks a rule fails the whole read. `projectTimeline`, `redact`, `TimelineRecord` and `TimelineSnapshot` are exported from `@mstar-factory/hub`, so Hub tests can run the production functions.

| `kind` | `summary` | Refused when |
|---|---|---|
| `event` | the row `text` | `text` is not exactly the `EVENT_TEXT` copy `cell.ready → episode opened` |
| `reply` | `foreman reply: "` + `text` + `"` | `redact(text)` differs from `text`: a credential shape survived the write boundary |
| `human` | `you wrote: "` + `text` + `"` | `redact(text)` differs from `text` |
| `outcome` | the row `text` | `text` is not one of the controlled outcome copies: the three wake copies, `human turn ended without a reply`, or the seven rotation copies |

A row whose `occurred_at` is not an ISO 8601 timestamp with an explicit offset is refused the same way, whatever its `kind`. So is a value that matches that shape without naming a real instant: an out-of-range month, hour, minute or second, or a calendar day that does not exist (30 February, 31 April, 29 February outside a leap year). The Hub is the first value-validation boundary; the removed desktop shell repeated the check before IPC (I-000293).

**Desktop command (historical; removed by I-000293).** `read_foreman_timeline` took no argument from the webview. The Rust shell sent one loopback GET with the bearer `read_hub_token` cached; the bearer, the raw body and the row text of a refusal never crossed IPC. The shell judged the answer the way `probe_result` judged `/env`: every non-2xx answer was `TIMELINE_UNAVAILABLE` with one fixed message, `foreman timeline unavailable: TIMELINE_UNAVAILABLE` — the refusal body was neither parsed nor interpolated — and a 2xx answer was `HUB_BAD_RESPONSE` when it was not a snapshot whose records carry the four required fields plus the optional `carrierOutcome` field (a missing required field, a genuinely extra or unknown field, an unknown `kind`, an empty factory name or a non-ascending `sequence`) or when a record's `occurred_at` passed the Hub's offset shape but did not parse as a real RFC 3339 instant. Each `occurred_at` was checked twice on the shell side: the offset shape, then `chrono` `DateTime::parse_from_rfc3339` — `chrono` was a direct dependency of the desktop crate at the locked `0.4.45` with `default-features = false`. The Hub was the first boundary, the shell the second. The webview received `{ factoryName, records }` and nothing else, and TypeScript performed no second shape check. The shell validated `carrierOutcome` only as an optional field of the shape above; which row may carry it, and which summary form belonged to which kind, was the Hub projection's rule, not a second desktop check.

**Refresh and state mapping (historical; removed by I-000293).** The console refresh read the timeline once, between the sign-in reconciliation and the environment probe: on the initial load, the refresh button and a refresh after `hub.disconnected`. There was no timeline event, bus type or subscription. A read that failed, was refused or was malformed was one failed read: with rows from a last successful read on screen it was `stale-read` and every row stayed; otherwise it was `unavailable` and no row was shown. A failed refresh after a successful empty read was `unavailable`. While a read was pending the section was `aria-busy` and rows already on screen stayed instead of a loading-only view. The heading read `Foreman timeline` until a successful read named the factory. Each read took the next number of a monotonically increasing read generation, and only the latest read could publish its pending or settled outcome: an older response never cleared `aria-busy` and never overwrote newer records. Once a successful read had named the factory, every later view kept that name — a failed empty read showed `unavailable` under the same heading — and the next successful read announced the rows the view did not have. The order was the same for every read outcome — timeline read, state publish, environment probe: an invalid timestamp was rejected at IPC and published as a normal failed read, never thrown during rendering.

### Event and episode lifecycle

1. A supported cell-transition event enters with a stable `wakeId`.
2. The factory claims the wake once and freezes an Identity version.
3. The headless adapter composes baseline before event input and measures the Working Set.
4. An unmeasurable or over-bound turn is refused before any model call and recorded as a terminal episode outcome.
5. An admissible turn starts one headless process; reply evidence comes from the final event plus process exit.
6. The episode seals on process exit and records reclaim evidence; no child remains.

### Data records

| Record | Required identity | Mutability | Notes |
|---|---|---|---|
| Wake claim | `factory_id`, `wake_id` | Insert once | Redelivery/restart deduplication. |
| Identity version | `factory_id`, version | Immutable | Frozen baseline source. |
| Episode | `factory_id`, `wake_id`, attempt | Append-only transitions | Open/admit/seal/reclaim. |
| Archive entry | `factory_id`, sequence | Append-only | Timeline, replay and conversation source; `kind` is `event`, `reply`, `outcome` or `human`. |
| Turn claim | `factory_id`, `turn_id` | Insert once | A human turn's deduplication fact and the `sequence` of its `human` row. |
| Episode process | `factory_id`, `episode_id` | Insert once | The launched tree's process-group id for restart accounting. |
| Model call | `factory_id`, `episode_id`, `turn_id`, `call_index` | Append-only | Reported token counts; an absent count stays NULL. |
| Working Set | episode id | Disposable | Measured request projection; never a record. |

## Invariants

- Wake redelivery, including after restart, produces one episode attempt and at most one headless spawn.
- Every claimed wake has an `opened` transition and an `event` row before it waits or is refused; a duplicate writes none.
- Archive plus the recorded Identity version and the episode's opening `sequence` rebuild the factory-authored replay projection exactly; a later Archive append does not change it.
- Baseline precedes dynamic input in the first request; no dynamic value enters the frozen baseline.
- Unmeasurable or over-bound Working Sets are refused before model admission.
- Headless process exit seals the episode; final outcome requires protocol evidence and clean reclaim.
- No cache field participates in routing, sealing, acceptance or escalation.
- Timeline rows contain the four required fields `sequence`, `occurred_at`, `kind` and `summary` — plus the optional `carrierOutcome`, carried only by the one outcome row that records a closed carrier failure — appear in ascending `sequence` order and use the exact controlled copy in the presentation contract.
- The timeline exposes the labelled section, ordered list, machine-readable timestamps, per-fragment language tags, polite status announcements and focus-stable updates defined above; replies remain full plain text and state meaning is not color-only.
- Factory identity and display metadata survive a restart: the rehydrated registry answers with the same `id`, `name`, `charterPath` and `runState`, and that factory's Archive rows read back through the timeline route.
- The read-only timeline survives window reload without changing Archive, Identity or episode state and exposes no credential, token or raw tool secret.
- The timeline read writes nothing and never rewrites or partially renders a stored row; a row outside the Archive `text` rules fails the whole read.
- Historical (removed by I-000293): only the latest timeline read could change the view; an older response never cleared `aria-busy` and never overwrote newer records.
- Historical (removed by I-000293): a view kept the factory name once a successful read had named it, and the next successful read announced the rows it did not have.
- Historical (removed by I-000293): the desktop shell accepted a timeline answer only when every `occurred_at` was a real RFC 3339 instant; a malformed 200 was `HUB_BAD_RESPONSE`, was published like any other failed read, and the refresh still continued to the environment probe.

## Where it lives

| Concern | Path |
|---|---|
| Archive/Identity schema, append rules, replay and list reads | `packages/node/src/workspace/foreman-archive.ts`, created by `openLeaseDb` in `packages/node/src/workspace/lease.ts` |
| Factory registry schema and row reads/writes | `packages/node/src/workspace/factory-registry.ts`, created by `openLeaseDb` in `packages/node/src/workspace/lease.ts` |
| Factory store and startup hydration | `packages/hub/src/store.ts` |
| Headless episode lifecycle and the controlled Archive copy | `packages/hub/src/foreman-episode.ts` |
| Resident episode lifecycle, bounds, seal rule and restart accounting | `packages/hub/src/foreman-resident.ts` |
| Marker framing and Working Set measurement | `packages/hub/src/dsh/framing.ts`, `packages/hub/src/dsh/working-set.ts` |
| Reply redaction | `packages/hub/src/dsh/redact.ts` |
| Hub routes, including `GET /foreman/timeline` | `packages/hub/src/server.ts` |
| Timeline projection | `packages/hub/src/foreman-timeline.ts` |
| Loopback HTTP and WebSocket client | removed by I-000293; in-process replacement stays with I-000297 |
| IPC commands and answer judging | removed by I-000293; sign-in re-homing stays with I-000301 |
| RFC 3339 validation of `occurred_at` on the shell side | removed by I-000293 |
| Timeline view state and row model | removed by I-000293; returns with I-000294–I-000301 |
| Console refresh flow | removed by I-000293 |
| Console document and DOM wiring | `apps/desktop/App.tsx`, `apps/desktop/src/components/ReadinessHull.tsx` (readiness hull; no timeline rendering) |

## Change obligations

The desktop timeline view, DOM console and Tauri IPC obligations below were removed by I-000293;
the Hub route, projection and record contract obligations remain current.

- A change to the Archive `text` rules, the controlled outcome copies or the event copy updates the projection's refusal rules and the presentation contract's row copy in the same change.
- A new Archive `kind`, record field or timestamp format updates `foreman-timeline.ts`; the removed desktop Rust/TS projection returns with I-000294–I-000301.
- A change to `authorize` or the Hub timeline route gate updates this specification and its route tests.
- A change to the `replayProjection` cutoff, or to where the `opened` transition and the `event` row are written, updates `foreman-archive.test.ts`, `foreman-episode.test.ts` and the Working Set serialization together.
- A change to the removed desktop timeline view or IPC waits for I-000294–I-000301; this page does not describe a current desktop timeline implementation.
- A change to the `factories` table shape, `putFactory`'s write-before-publish order or the startup hydration in `createStore` updates `factory-registry.test.ts`, the restart case in `serve.test.ts` and the first-factory sentence in the timeline read contract together.
- A change to a view state, its entry condition or its copy updates the presentation contract; the DOM fixture was removed by I-000293.
- A factory picker or a timeline change notification is a design change: it reopens this read contract before any code lands.

## Non-goals

- The hotline route and UI, degraded continuation and the controlled-tool carrier.
- MCP/ten-tool carrier, deterministic fallback, write-ahead offloading and images.
- Automatic credential-rejection recovery, distribution, and live provider/account/browser/device/signing/updater validation.
- Composition of earlier reply and outcome history into a Working Set: replay ends at the episode's own opening `event` row.
- Full timeline-ADR acceptance or promotion.
