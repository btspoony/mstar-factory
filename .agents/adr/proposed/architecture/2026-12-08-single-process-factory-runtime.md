# ADR: The factory runs in one process — the application owns the Hub, the factory nodes and the windows

Status: proposed — decided; the Native Shell windowless shell slice is delivered (merged PR #50), and linking `agents-hub-nshm` in-process closes the external brain runtime gap that required a separate Node process, but migrating the pure-domain `packages/hub` core into `apps/desktop` and retiring the Node server and gateway are not yet implemented.
Date: 2026-12-08
Desktop scope: aligned with [external-first onboarding](../../implemented/architecture/2026-12-12-external-first-foreman-onboarding.md) — desktop discovery of external Harnesses runs in-process through `agents-hub-nshm` built-in `PathEnrichment` (the former `runtime-probe` extension is retired), and Factory never supervises the user's external Harness installation or credentials.
Depends on: `proposed/architecture/2026-12-08-nsh-shell-and-runtime-ownership.md`, `proposed/architecture/2026-12-24-agents-hub-external-brain-runtime.md`, `proposed/architecture/2026-12-01-hc-session-isolation-model.md`, `proposed/architecture/2026-12-01-factory-sleep-semantics.md`
Supersedes: `rejected/architecture/2026-12-01-hub-node-runtime-distribution.md`, `rejected/architecture/2026-12-01-node-lifecycle-without-hub.md`, `archived/architecture/2026-12-01-local-gateway-topology.md`
Related: [Use agents-hub as the external brain runtime inside single-process NSH](../../proposed/architecture/2026-12-24-agents-hub-external-brain-runtime.md) — Owner-locked target for the external brain runtime

## Problem

The park was split across four kinds of process: a webview per window, a shell, a resident Hub on Node, and detached per-factory processes or child Harness runtimes. Every boundary between them is paid for in code that exists only because the boundary exists.

- The console reaches the Hub over an authenticated WebSocket on `127.0.0.1:4270`, with a bearer written to `hub.token`, an origin allowlist, and a rule that the token must never reach web content — because any web page the user visits can open a connection to a local endpoint. The token, the allowlist and the custody rule protect a listener whose only clients are windows of the same application.
- A node reaches the Hub over `child_process` IPC plus a fixed-path Unix socket that exists so a restarted Hub can reconnect, with epoch fencing so a stale holder's side effects are refused. The node is a separate process so that it can outlive the Hub.
- The Hub is kept alive by launchd `KeepAlive` and systemd `Restart=on-failure`, with a plist the updater rewrites on every update and a backoff that escalates to `ESCALATE_ALARM`.
- Until `agents-hub-nshm` existed, moving the Hub into Native Shell still left a blocker: Foreman turns needed a managed dsh runtime under Node (owned Node bootstrap, `packages/hub` DSH compatibility layer, `bin/hub` and `apps/desktop/ext/runtime-probe`), which kept a Node process model alive inside a non-Node shell.

The requirement these boundaries serve is that **the Hub keeps running**. An application that stays open with no windows satisfies it — the Hub is running whenever the application is. Once the windows, the Hub and the factory tasks share one process, each boundary above becomes a function call and the code that crossed it is deleted rather than maintained.

The weight is not only runtime. A contributor working on the factory today builds TypeScript for the Hub and the nodes, a Vite front-end, and a shell host, and reasons about four lifecycles to change one behaviour.

## Proposal

**One process.** The application owns the Hub's services — the durable state store, the alarm log, the factory registry, pure-domain episode/archive orchestration and the event bus — and every factory node as a task inside it. The pet and the console are windows of the same process and read the bus directly.

**`agents-hub-nshm` closes the last runtime gap.** `apps/desktop` links `agents-hub-nshm` directly inside the single-process Native Shell (NSH version owned by `apps/desktop/nsh.json` and `apps/desktop/package.json`). The pure-domain core retained from `packages/hub` — Archive, Episode and alarm ledger semantics, intent handling, factory registry and deterministic state transitions, free of dsh wire, Cordis profile and Node bootstrap code — migrates into `apps/desktop`. `mstar-store` is the sole SQLite writer in that process. `agents-hub` runs Foreman model turns and Mindcore reasoning (`pure_reasoning` / `structured_shot`) through external Harness sessions with zero credential custody and `ReclaimProof` (`tree_exit == Gone`) teardown.

**The retired pieces do not move in-process.** The standalone Node `packages/hub` DSH compatibility layer, its owned Node bootstrap (version formerly pinned by Hub manifest/`engines` and `release-lock.json`), `bin/hub`, the local HTTP/WS gateway on `127.0.0.1:4270` and `apps/desktop/ext/runtime-probe` (including its `dependencies["runtime-probe"]` entry in `apps/desktop/nsh.json`) are retired. They are deleted, not ported as a hidden service inside NSH. `factory-mcp` is likewise retired; escalation uses the retained `ESCALATE_ALARM` / `escalateToHuman` pure-domain ledger core through Factory-controlled interfaces.

**No local gateway, and a bus that stays open to one.** The event bus is an interface with an in-process implementation: windows and factory tasks call it directly. Nothing listens, and there is no bearer, no origin allowlist, no `hub.token` and no fixed port — the archived gateway was one transport, chosen for one client. A consumer outside the process reaches the same interface through a transport adapter that adds no change to the bus and none to factory logic; the application ships no adapter and opens no listener. Which transports exist — a local web service, SPOKE Connect, a command-line client over a local IPC channel — is decided with the consumer that needs one, and every adapter carries its own admission rule, because a caller from outside the process is not a trusted caller.

**No node channel and no re-adoption.** A node is a task. It cannot outlive the process, so there is no `detached` process group, no `node.sock`, no reconnect handshake, no pid/epoch recovery of a surviving node, and no standalone Hub-less mode. What the Hub arbitrates it arbitrates in memory and records in its own store. Brain sessions spawned by `agents-hub` are children of the application, tracked by session handle rather than by re-adoption sockets, and closed with `ReclaimProof`.

**Residency is the application's own.** The application keeps running with no windows open, takes no Dock icon, offers a tray entry as its quit surface, and starts at login. There is no launchd job for a Hub, no systemd unit, no plist, no restart backoff and no "respawning too fast" abandonment path. Supervision is the user's decision to leave the application open, and the tray's quit is the decision to stop it.

**What survives a crash is what lives in the user's `hc` core.** A cell's terminal belongs to `hc` (`herdr-core`), not to this process, so it outlives the application. On start the application reads its own state store and re-attaches to the terminals carrying its `cell_id` labels through `terminal.list{labels}`; a terminal it finds is adopted, never created a second time. Everything else — tasks, subscriptions, in-memory leases — died with the process and is re-derived from the store. Worker processes belong to `hc`, never to `agents-hub` and never to an in-process task lease.

**The store stays, with one writer (`mstar-store`).** Durable state remains one SQLite file owned by the application and written only through `mstar-store`. With a single writer, a grant the application no longer remembers cannot be honoured, so the cross-process epoch fencing that existed to stop a *second* process from acting on a stale grant reduces to in-process ownership plus the lease table's own expiry.

**Sleep becomes scheduling.** A factory that sleeps no longer exits a process and is woken by restarting one; its state is a row and its wake is an in-process task. The layered wake levels of `proposed/architecture/2026-12-01-factory-sleep-semantics.md` keep their meaning and lose their process protocol; sleep closes open `agents-hub` brain sessions with `ReclaimProof` and leaves `hc` worker supervision untouched.

**Standing boundaries.** The application and `agents-hub` hold no model-provider key; external Harnesses manage their own credentials, and a Harness reporting no usable auth raises `ESCALATE_ALARM` rather than borrowing another host's store. Host routing for external Harnesses is driven by `agents-hub` discovery and binding inspection with no per-Harness Cordis patch, tool stripping or custom plugin. No code path invokes `hc update`, and neither Node, dsh nor `hc` is bundled in the application package.

## Alternatives considered

- **Keep the Hub a separate resident process and move only the nodes in-process.** Removes the node channel and the re-adoption, and keeps the launchd job, the plist rewriting, the IPC and the console's WebSocket. Lost: the supervision layer and the gateway would remain for a client that is always present anyway, which is most of the weight.
- **Keep `packages/hub` as a separate Node service and call it from NSH over HTTP/WS, with `agents-hub` inside Node.** Rejected by the external brain cutover: keeps two runtime processes, bearer-token transport, Node supervision complexity and `mstar-store` writer contention. `agents-hub-nshm` is designed to link directly into NSH, which removes the reason for that split.
- **Keep the local gateway as the bus's only shape.** A fixed port, a bearer file and an origin allowlist, with in-process windows speaking it too. Lost because it makes one transport the interface: every window pays a socket and a token for what is a function call, and an outside consumer that speaks something else has no way in.
- **Keep the iron rule that a node outlives the Hub.** Costs the socket, the reconnect handshake, the epoch fencing and the standalone mode, and buys isolation between factories that a single-process application does not need — a factory's cells already run in the user's `hc` core, which is where the isolation that matters lives. Lost.
- **A headless `factory` executable that hosts the Hub and the nodes, with the application as a pure client.** Keeps one process boundary for a CLI use case that has no user yet. Lost: it reinstates the IPC and the supervision for a client that is always present. A headless developer entry can reuse the same in-process modules later without a production server topology.
- **One process per factory.** Each factory keeps its own Hub services and its own crash radius. Lost on weight: N processes for N factories, each carrying the state store and brain session handles, when the factories already share one machine, one `hc` core and one user.

## Acceptance criteria

- A running park shows one application process plus external Harness processes owned by `agents-hub` sessions and worker terminals in `hc`; there is no standalone Hub process, no node process, no `bin/hub` process and nothing listening on `127.0.0.1:4270`.
- A repository-wide production source search finds no `hub.token`, no `ws://127.0.0.1:4270`, no `node.sock`, no `packages/hub/src/serve.ts` runtime entry and no `apps/desktop/ext/runtime-probe` dependency in `apps/desktop/nsh.json`.
- The bus is an interface a transport adapter can bind to without changing the bus or any factory logic; the application ships no adapter and opens no listener, and adding one later is a change to the adapter alone.
- The console and the pet read factory state through in-process calls; no socket, no token file and no `Authorization` header exists for Hub transport.
- Factory pure-domain Archive/Episode/alarm semantics from `packages/hub` run inside `apps/desktop` with their unit tests passing against `mstar-store`, and `mstar-store` is the only writer of application SQLite.
- Closing every window leaves the process running and the factories continue; quitting from the tray closes open `agents-hub` sessions (yielding `ReclaimProof` with `tree_exit == Gone`) and ends the process.
- Killing the application leaves the cell terminals in the user's `hc` core alive; on restart the application re-attaches to them by `cell_id` label, and no terminal is created twice.
- A panic or thrown error in one factory's task is caught, reported as one `ESCALATE_ALARM` naming the factory, and takes neither the Hub nor the windows down.
- The application's environment, configuration and state store contain no model-provider key, its brain adapter module graph imports no dsh package, and it holds no dsh `release-lock.json` runtime pin.
- An application update drains (closing `agents-hub` sessions cleanly) before it installs, and the drain rule is the same one the update path already applies to an active cell.

## Risks

- **One process is one blast radius — now including `agents-hub-nshm` and external session handles.** A fault in a factory's task or an in-process native crash could take the Hub and windows with it. Borne by per-task isolation with caught errors and one alarm, by `hc` owning worker terminals outside this process, and by bounding brain-session lifetimes with `ReclaimProof` cleanup on task failure.
- **An application update restarts everything, including running factories.** Borne by the drain rule; a factory with an active cell defers the update and open brain sessions are closed cleanly before install.
- **An outside transport is a new surface, and the bus must not assume a trusted caller.** Every adapter carries its own admission rule and its own refusal, and none ships until a consumer names its protocol.
- **Porting pure-domain code without dragging Node assumptions along.** Only the pure-domain orchestration core of `packages/hub` migrates — not the ~17.7k-line DSH/Node compatibility surface. Node-specific imports (`node:sqlite`, `child_process`, `process`, `fs`, `ws`) must not cross into the in-process modules; NSH runtime access to SQLite goes through `mstar-store` and platform needs go through approved Rust modules. Deleting the dsh compatibility layer rather than porting it is what keeps this port small.
- **Linux and Windows residency is unverified.** Keeping a process alive with no windows, and a tray entry on GTK and Win32, are platform behaviours this record assumes from the shell's documentation rather than from a measurement.
- **A single writer makes the state store a single point of corruption.** Borne by the same discipline the store already has: one repository layer over `mstar-store` and a schema small enough to check.
