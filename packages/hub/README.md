# @mstar-factory/hub

The Node-free, in-process Hub domain core: the in-process event bus, the factory/cell store, the
Foreman episode service over an injected external brain port, the conversation and timeline
projections with their redaction helpers, plus the app release-lock shim. It runs inside the
desktop shell's single process; there is no standalone process, no HTTP or WebSocket server, no
control, pid or port files, and no loopback probing.

## Modules

- `src/bus.ts` — the in-process `Bus`: `factory.created`, `cell.created` and `foreman.episode`
  events; a failing subscriber is logged and delivery continues to the rest.
- `src/store.ts` — the `Store` over the shared store contract: factories are hydrated once from
  the injected `LeaseDb` at construction, and `putFactory` writes the database before the
  in-memory map; cells live in memory only and `putCell` writes only the map. Without a database
  the store is in-memory.
- `src/external-brain-port.ts` — the Node-free `ExternalBrainPort` contract between the Foreman
  core and whatever process serves a model's turns.
- `src/foreman-*.ts` — the Foreman domain: `foreman-episode.ts` (wake claims, bounded one-shot
  episodes, per-factory resident episodes, C1 deferral and restart recovery),
  `foreman-resident.ts` (resident episode lifecycle and restart accounting),
  `foreman-conversation.ts` and `foreman-timeline.ts` (pure Archive projections),
  `foreman-projection.ts` (shared timestamp and outcome guards), `foreman-working-set.ts`
  (baseline composition, marker neutralization and Working Set measurement) and
  `foreman-redact.ts` (shape-based secret redaction).
- `src/index.ts` — the package entry: re-exports `redact`, the `ExternalBrainPort` types and
  `EXTERNAL_BRAIN_REFUSAL_CODES`, `projectTimeline` with its record and snapshot types, and the
  conversation entry and snapshot types.

The package depends only on `@mstar-factory/node`; tests live beside the modules (`*.test.ts`).

## External brain port

The Foreman episode service runs over `ExternalBrainPort` (`src/external-brain-port.ts`): an
adapter owns the host, its auth and the process group, while the Hub owns episodes, claims and
the Archive. The port contract is Node-free and carries discovery, probe, session open, streamed
turn frames, usage, cancel, close reclaim proof, and an optional `reclaim(pgid)` for restart
recovery of a process group a previous session launched. `ExternalBrainReclaimProof` reports
`treeState` as `gone`, `alive`, `unverified` or `null` when no process was started.

`createForemanEpisodeService({ db, port, target, now, emit, onAlarm })` builds the service from
the injected port and the shared `LeaseDb`. Foreman episode events are published on the
in-process bus as `{ type: "foreman.episode", event }`.

## Release lock shim

`src/release-lock.json` is the app-level version lock and carries exactly the app version:

```json
{ "appVersion": "0.1.0" }
```

`src/release-lock.ts` reads it once and exports the frozen `APP_RELEASE_LOCK`. It validates only
`appVersion` (an exact `x.y.z` version with an optional prerelease) and rejects unknown keys, so
a missing, malformed, non-exact or extended entry fails closed as `RELEASE_LOCK_INVALID`.

## Mounting in the desktop shell

The desktop shell mounts this core in-process from `apps/desktop/src/single-process-hub.ts`:

- `createSingleProcessHub(options)` builds a runtime with `bus`, `store`, `episodes` and
  `reasoner`, plus `activeWork()`, `drain()`, `resume()` and `dispose()`. It opens the store
  through `openHubStore()` (`apps/desktop/src/store-nsh.ts`), where `mstar-store` is the single
  SQLite writer, and drives episodes through `createAgentsHubBrainPort` over the linked
  `agents-hub-nshm` module unless a port is injected.
- `holdSingleProcessHub(options)` mounts the runtime for the app's lifetime and returns the
  teardown that disposes it; `currentSingleProcessHub()` reads the held runtime.
- `hubActivity()` exposes `activeWork()`, `drain()` and `resume()` for the updater's active-work
  gate, forwarding to the held runtime when one is mounted.

`App.tsx` holds the runtime for the duration of the mount and releases it on teardown. There is
no separate Hub process, listener, control file or loopback probe in this path.
