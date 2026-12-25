# ADR: Arbitration carrier for slots and port slices

Status: proposed — updated for v0.3 Attention Hub (`OD-002`): **aligned with event-driven session scheduling and zero-LLM `hub_inbox` batching (removing blind polling assumptions)**. The underlying `leases` table carrier in `mstar-store` / `hub-state.sqlite` lineage remains in place; the legacy node-process-model items (`pid`/epoch cross-process recovery and standalone mode) remain dropped under `proposed/architecture/2026-12-08-single-process-factory-runtime.md`.
Date: 2026-12-01
Related: [v0.3 Attention Hub and multi-process Mindcore](2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md) — event-driven `hub_inbox` batching and session-scheduler-first execution

## v0.3 Direction Update (2026-12-25)

Under [2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md](2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md):

- **Session-scheduler-first and batching semantics.** Work admission and concurrency follow event-driven `hub_inbox` batching, cooldown windows, and the session scheduler rather than blind timer polling. Queueing and slot waits are surfaced honestly through observed events (zero fake progress percentages or ETA).
- **No blind polling loops.** Lease checks, active-cell updates, and blocked/waiting transitions react to `hc events --json`, atomic `workspace/outbox/` drops, and explicit in-process `mstar-store` transactions — not continuous polling.
- **No local daemon or TCP/socket arbiter.** Port/slice rules apply only where an explicit external preview server runs; the Hub itself exposes zero local TCP/HTTP/Unix-socket control listeners.

The historical 2026-12-01 lease carrier record below is preserved verbatim.

## Problem

Three cross-process resources need mutual exclusion and crash recovery: compute slots, port slices and repository mounts. The PRD names no carrier for any of them, defines `hub.lock` as "a lock" in one place and as "the active lease table" in another, mixes a factory index into `hub.toml`, and writes `status` into `factory.toml` — configuration and state in the same files, written by both Hub and node. A file lock is written as if it carried lease semantics; it does not: `proper-lockfile` is a boolean mutex on `mkdir`, its `stale` window (10 s by default) is the only recovery it has, and with `stale: 0` "any crash or process kill ... will leave the lock active forever". A file lock also cannot count — the PRD's own global cap ("for example 4") is a counting semaphore with a queue behind it.

Slot fairness is undefined: no global order, no per-factory share, no answer to whether a hotline interrupt jumps the queue. Without a decision the first multi-factory run is a starvation test.

Recovery has one more constraint: the Hub may rebuild its state after a crash only from persisted protocol state and process liveness, never from what a node says it holds.

## Proposal

**Carrier.** The Hub's in-memory state is authoritative while it runs; it is backed by one SQLite file, `hub-state.sqlite`, holding the lease table (slots and port slices in one table) and the mount registry. The `hub.lock` file lock is removed — nothing is mutually exclusive about reading a lease table, and the Hub is a single process.

**Configuration and state are separate files with separate writers.** `hub.toml` is pure configuration: global slot cap, `port_pool`, `slice_size`, backoff bound, `Origin` allowlist. `factory.toml` carries a factory's desired state only — including its host-routing preferences and `max_local_concurrent_cells` — and never a `status`. Observed status and the factory index live in `hub-state.sqlite`. Only the application's state-store module opens `hub-state.sqlite` for write; a factory's tasks reach it in-process.

**Lease record.** `{lease_id, kind: slot | port_slice, factory_id, cell_id, pid, epoch, expires_at, last_heartbeat}`. The holder renews in-process; `expires_at` is the TTL deadline. Every grant increments a persisted, monotonic epoch counter, which orders grants; with one writer it no longer fences a second process.

**Recovery.** On start the application reads the table and keeps a lease whose `expires_at` has not passed; every other lease expires. With one writer in one process there is no second process left to fence, so the refusal is the application's own ownership check, and a grant the table no longer holds is not honoured (`proposed/architecture/2026-12-08-single-process-factory-runtime.md`).

**Slots.** The unit is one active Task Cell — not a worktree, which is a directory that consumes nothing. Inside a factory, requests are FIFO. Across factories, granting is strict round-robin, capped by each factory's `max_local_concurrent_cells` and by the global cap. A hotline interrupt is queued inside its own factory and does not reorder the global sequence. A denied request parks the work order with reason `waiting_global_slot`.

**Port slices.** A slice is a runtime lease: granted when a node starts, returned when it exits; nothing is remembered across sleep. Each port is probed before a dev server binds it, and the provisioner checks the actually bound port afterwards and writes it back as the preview URL — Vite "will automatically try the next available port so this may not be the actual port the server ends up listening on", so the check is mandatory. At start the Hub validates that `port_pool` lies below the ephemeral range (`[1024, 49152)`), excludes 4270, 4290 and 7501, and is at least `max factories × slice_size` wide; a denied slice parks the work order with reason `waiting_port_slice`.

**Mounts.** Repository mounts are a registry, not a lease — `proposed/architecture/2026-12-01-repo-mount-exclusivity.md`.

**Standalone.** With no Hub there is no carrier, and under the single-process runtime there is no Hub-less process to run in, so this mode is not built (`proposed/architecture/2026-12-08-single-process-factory-runtime.md`).

## Alternatives considered

- **File locks (`proper-lockfile`).** No centre to crash. But a boolean mutex cannot express an N-slot semaphore or a queue; after a crash it waits out the `stale` window, or never with `stale: 0`; and it has no holder identity beyond a pid, so no fencing. Rejected.
- **A local socket arbiter.** A process that owns the state and answers grants over a socket — the Hub, built twice. Rejected.
- **`hub.lock` as both lock and lease table (PRD as written).** A lockfile has no recovery semantics after a crash: whoever held the lock when it died took the table's authority with it, and "both Hub and node write it" makes the file a race. Rejected for the single-writer table.
- **Static per-factory port slices bound to `factory_id`** (PRD §2.3.2: factory A 13100–13199, B 13200–13299). Nothing needs a port remembered across sleep, a static split wastes the pool, and it contradicts "base_port allocated by the Hub" in the same PRD. Rejected for runtime leases.
- **Global FIFO, or hotline priority across factories.** Global FIFO lets one busy factory hold every slot; hotline priority lets one factory's interrupts reorder everyone else's work. Rejected for strict round-robin with a per-factory cap; the interrupt keeps its urgency inside its own queue.
- **Slots counted per active worktree (the PRD's proxy).** A worktree is a directory; what consumes the machine is the CLI host, the build or test run and the dev server — all of which belong to a cell. Rejected.

## Acceptance criteria

- Restart the application mid-run: leases whose `expires_at` has not passed are kept and the others expire by TTL; no slot or port is granted twice.
- Two factories ask for the last slot: the second gets `waiting_global_slot` and is served before the first asks again (round-robin observed); a hotline interrupt in the first factory during that wait does not change the order.
- A dev server bound outside the factory's slice is refused by the provisioner; a dev server that drifts to a neighbouring port inside the slice has the drifted port written back as the preview URL.
- `hub.toml` contains no lease, status or factory-index key and `factory.toml` contains no `status` key; a schema test refuses both. *(Discipline: config/state separation — no dependency enforces it; the two schemas are the carrier.)*
- Only the application's state-store module writes `hub-state.sqlite`: a repository-wide search finds no other write path. *(Discipline: single writer — no dependency enforces it; the module boundary is the carrier.)*
- Every lease row carries a non-null `epoch`, and the epoch column is strictly increasing across grants after an application restart.
- A Hub started with a `port_pool` that overlaps the ephemeral range or 4270 / 4290 / 7501, or is narrower than `max factories × slice_size`, exits with a named error.

## Risks

- Application restart pauses all grants; cells running in the user's `hc` core survive it and are re-attached by label (`proposed/architecture/2026-12-08-single-process-factory-runtime.md`).
- The port probe-to-bind race cannot be eliminated; the post-bind check bounds it to a wrong preview URL that is corrected, not a silent failure.
- Round-robin plus a per-factory cap can leave a slot idle while the only requester sits at its cap. Accepted: the cap is the user's explicit setting, and `waiting_global_slot` on a factory blocked by its own cap would be a lie.
- A corrupted `hub-state.sqlite` means a cold start with no leases: every factory re-requests what it needs, and a grant the table no longer holds is not honoured.
