# ADR: The factory runs in one process — the application owns the Hub, the factory nodes and the windows

Status: proposed — decided; one slice is delivered and the migration itself is not. Delivered by merged PR #50: the Tauri shell and its webview windows are gone, and a Native Shell application keeps running with no window open (10 min 47 s measured), quits from the tray and takes no Dock icon (`apps/desktop/nsh.json`, `docs/research/native-shell-host.md`). Not delivered: the Hub and the factory nodes still run outside the application as Node processes in TypeScript (`packages/hub/src/serve.ts`, `packages/hub/src/server.ts`), the Hub still listens on `127.0.0.1:4270` behind the `hub.token` bearer (`packages/hub/src/auth.ts`, `packages/hub/src/token.ts`), and the console reads no factory state from the Hub — it is a readiness hull that lists the in-process bus (`I-000297`), the `hc` adapter (`I-000298`), task panic isolation (`I-000299`) and external-first desktop account verification (`I-000301`) as not migrated (`apps/desktop/src/readiness.ts`). The console-triggered sign-in re-home is historical and superseded. The Problem below describes the park as it was before PR #50
Date: 2026-12-08
Desktop scope: historical, superseded by [external-first onboarding](../../implemented/architecture/2026-12-12-external-first-foreman-onboarding.md); this does not change the Hub/Factory process topology. The desktop probe owns only short-lived checks, not a separate service or managed runtime. Factory may stop its own check children and still supervise dsh children it launches for Hub/CLI operations; it never adopts or supervises the user's external Node install, long-lived DSH daemon or authorization session.
Depends on: `proposed/architecture/2026-12-08-nsh-shell-and-runtime-ownership.md`, `implemented/process/2026-12-01-dsh-version-pin-and-composition-assert.md`, `implemented/architecture/2026-12-03-managed-dsh-runtime-supervision.md`, `proposed/architecture/2026-12-01-hc-session-isolation-model.md`, `proposed/architecture/2026-12-01-factory-sleep-semantics.md`
Supersedes: `rejected/architecture/2026-12-01-hub-node-runtime-distribution.md`, `rejected/architecture/2026-12-01-node-lifecycle-without-hub.md`, `archived/architecture/2026-12-01-local-gateway-topology.md`

## Problem

The park is four kinds of process: a webview per window, a Rust shell, a resident Hub on Node, and one detached Node process per factory. Every boundary between them is paid for in code that exists only because the boundary exists.

- The console reaches the Hub over an authenticated WebSocket on `127.0.0.1:4270`, with a bearer written to `hub.token`, an origin allowlist, and a rule that the token must never reach web content — because any web page the user visits can open a connection to a local endpoint. The token, the allowlist and the custody rule protect a listener whose only clients are windows of the same application.
- A node reaches the Hub over `child_process` IPC plus a fixed-path Unix socket that exists so a restarted Hub can reconnect, with epoch fencing so a stale holder's side effects are refused. The node is a separate process so that it can outlive the Hub.
- The Hub is kept alive by launchd `KeepAlive` and systemd `Restart=on-failure`, with a plist the updater rewrites on every update and a backoff that escalates to `ESCALATE_ALARM`.

The requirement these boundaries serve is that a factory node survives its Hub. What the product needs is narrower and different: **the Hub keeps running.** An application that stays open with no windows satisfies it — the Hub is running whenever the application is. Once the windows, the Hub and the nodes share a process, each boundary above becomes a function call, and the code that crossed it is deleted rather than maintained.

The weight is not only runtime. A contributor working on the factory today builds TypeScript for the Hub and the nodes, a Vite front-end, and a Tauri Rust shell, and reasons about four lifecycles to change one behaviour.

## Proposal

**One process.** The application owns the Hub's services — the durable state store, the alarm log, the factory registry and the event bus — and every factory node as a task inside it. The pet and the console are windows of the same process and read the bus directly.

**No local gateway, and a bus that stays open to one.** The event bus is an interface with an in-process implementation: windows and factory tasks call it directly. Nothing listens, and there is no bearer, no origin allowlist, no `hub.token` and no fixed port — the archived gateway was one transport, chosen for one client. A consumer outside the process reaches the same interface through a transport adapter that adds no change to the bus and none to factory logic; the application ships no adapter and opens no listener. Which transports exist — a local web service, SPOKE Connect, a command-line client over a local IPC channel — is decided with the consumer that needs one, and every adapter carries its own admission rule, because a caller from outside the process is not a trusted caller.

**No node channel and no re-adoption.** A node is a task. It cannot outlive the process, so there is no `detached` process group, no `node.sock`, no reconnect handshake, no pid/epoch recovery of a surviving node, and no standalone Hub-less mode. What the Hub arbitrates it arbitrates in memory and records in its own store.

**Residency is the application's own.** The application keeps running with no windows open, takes no Dock icon, offers a tray entry as its quit surface, and starts at login. There is no launchd job, no systemd unit, no plist, no restart backoff and no "respawning too fast" abandonment path. Supervision is the user's decision to leave the application open, and the tray's quit is the decision to stop it.

**What survives a crash is what lives in the user's `hc` core.** A cell's terminal belongs to the core, not to this process, so it outlives the application. On start the application reads its own state store and re-attaches to the terminals carrying its `cell_id` labels through `terminal.list{labels}`; a terminal it finds is adopted, never created a second time. Everything else — tasks, subscriptions, in-memory leases — died with the process and is re-derived from the store.

**The store stays, with one writer.** Durable state remains one SQLite file owned by the application. With a single writer, a grant the application no longer remembers cannot be honoured, so the cross-process epoch fencing that existed to stop a *second* process from acting on a stale grant reduces to in-process ownership plus the lease table's own expiry.

**Sleep becomes scheduling.** A factory that sleeps no longer exits a process and is woken by restarting one; its state is a row and its wake is an in-process task. The layered wake levels of `proposed/architecture/2026-12-01-factory-sleep-semantics.md` keep their meaning and lose their process protocol.

**Carried forward unchanged for the Hub/CLI path.** The Hub holds no model-provider key; a node that finds no credential for its routed host raises `ESCALATE_ALARM` rather than borrowing another host's store. Host routing stays keyed `(factory_id, role)` with role in {`foreman`, `prototyper`, `leader`}. Hub/CLI dsh children are still launched with an explicit interpreter and an allowlisted environment; the desktop does not adopt the user's external DSH session. No code path invokes `hc update`.

## Alternatives considered

- **Keep the Hub a separate resident process and move only the nodes in-process.** Removes the node channel and the re-adoption, and keeps the launchd job, the plist rewriting, the IPC and the console's WebSocket. Lost: the supervision layer and the gateway would remain for a client that is always present anyway, which is most of the weight.
- **Keep the local gateway as the bus's only shape.** A fixed port, a bearer file and an origin allowlist, with in-process windows speaking it too. Lost because it makes one transport the interface: every window pays a socket and a token for what is a function call, and an outside consumer that speaks something else has no way in. The port and the token answered "a web page can reach this"; they do not answer "a consumer we have not met yet".
- **Keep the iron rule that a node outlives the Hub.** Costs the socket, the reconnect handshake, the epoch fencing and the standalone mode, and buys isolation between factories that a single-process application does not need — a factory's cells already run in the user's `hc` core, which is where the isolation that matters lives. Lost.
- **A headless `factory` executable that hosts the Hub and the nodes, with the application as a pure client.** Keeps one process boundary for a CLI use case that has no user yet. Lost: it reinstates the IPC and the supervision for a client that is always present. The same crates can gain a headless entry later without a second process model.
- **One process per factory.** Each factory keeps its own Hub services and its own crash radius. Lost on weight: N processes for N factories, each carrying the state store and the dsh supervision, when the factories already share one machine, one `hc` core and one user.

## Acceptance criteria

- A running park shows one application process plus its dsh children; there is no Hub process, no node process, and nothing listening on `127.0.0.1:4270`.
- A repository-wide search finds no `hub.token`, no `ws://127.0.0.1:4270`, no `node.sock`, no launchd plist and no systemd unit.
- The bus is an interface a transport adapter can bind to without changing the bus or any factory logic; the application ships no adapter and opens no listener, and adding one later is a change to the adapter alone.
- The console and the pet read factory state through in-process calls; no socket, no token file and no `Authorization` header exists in the source.
- Closing every window leaves the process running and the factories continue; quitting from the tray ends it.
- Killing the application leaves the cell terminals in the user's `hc` core alive; on restart the application re-attaches to them by `cell_id` label, and no terminal is created twice.
- A panic in one factory's task is caught, reported as one `ESCALATE_ALARM` naming the factory, and takes neither the Hub nor the windows down.
- The application's environment, configuration and state store contain no model-provider key, and its module graph imports no dsh package. *(Discipline: credential isolation — no dependency enforces it; the application's own spawn path and module graph are the carrier.)*
- An application update drains before it installs, and the drain rule is the same one the update path already applies to an active cell.

## Risks

- **One process is one blast radius.** A fault in a factory's task could take the Hub and the windows with it. Borne by per-task isolation with a caught panic and one alarm, and by the fact that cells live in `hc` rather than in this process.
- **An application update restarts everything, including running factories.** Borne by the existing drain rule; a factory with an active cell defers the update exactly as it does today.
- **An outside transport is a new surface, and the bus must not assume a trusted caller.** Every adapter carries its own admission rule and its own refusal, and none ships until a consumer names its protocol. Borne by keeping the interface free of any transport assumption, so an adapter cannot inherit trust from being in-process.
- **The port is not a language rewrite.** The Hub is about 17.2k and the nodes about 5.4k non-test TypeScript lines, and most of that is domain logic that stays TypeScript on the application's own runtime. What has no counterpart there — `node:sqlite`, `child_process`, `process`, `fs`, `ws` — moves behind a Rust module, and enumerating those call sites is the real port surface. This record decides the shape, not the schedule; the four-layer gap pass in `proposed/process/2026-12-02-four-layer-adr-gap-checklist.md` is where the affected records are enumerated.
- **Linux and Windows residency is unverified.** Keeping a process alive with no windows, and a tray entry on GTK and Win32, are platform behaviours this record assumes from the shell's documentation rather than from a measurement.
- **A single writer makes the state store a single point of corruption.** Borne by the same discipline the store already has: one repository module, and a schema small enough to check.
