# ADR: Hub and node runtime distribution form

Status: rejected — the Hub becomes a set of services inside the application's own process, so the Node runtime, the `child_process` IPC, the fixed-path node socket and the launchd/systemd supervision this record decides are not built; the credential isolation and the host-routing table it also decided are carried forward by the record that replaces it
Date: 2026-12-01
Superseded by: proposed/architecture/2026-12-08-single-process-factory-runtime.md

<!-- version-pin-exempt: observed-environment -->

## Problem

The Hub has to be three things at once — a supervisor (child processes, signals, IPC), a lease store and a WebSocket endpoint — and the PRD names no runtime for it. The two candidates differ exactly where the rest of the design leans. Node 24 documents `detached: true` ("the child process will be made the leader of a new process group and session"), the IPC channel (`process.send()`, `'message'`, `'disconnect'`, `'exit'` carrying `code` or `signal`) and ships `node:sqlite`; it has no built-in WebSocket server and labels `node:sqlite` "Stability: 1.2 - Release candidate". Bun 1.4.5 ships `Bun.serve` with built-in HTTP + WebSocket and topic fan-out, and `bun:sqlite`; but its `node:child_process` is a compatibility layer whose `detached` process-group and session behaviour is unverified, and napi-rs describes Bun native addons as "Best effort", which is what the Mindcore binding is. Three records hang on the choice: the process group a node survives in (`rejected/architecture/2026-12-01-node-lifecycle-without-hub.md`), the endpoint the gateway terminates (`archived/architecture/2026-12-01-local-gateway-topology.md`) and the runtime that loads the Mindcore TypeScript binding (`rejected/architecture/2026-12-01-factory-mindcore-delivery-form.md`).

The PRD also assigns the Hub "managing the globally installed CLI hosts and the shared model-provider credentials" (§5.3). No dependency offers a Hub-managed credential mechanism: `omp`, `opencode` and `codex` each keep their own credential store, and dsh authenticates through its own `dsh account`. The property worth keeping — the Hub routes work to hosts without becoming a secret store — is a factory-owned discipline, not a mechanism a dependency provides. Without a decision the first Hub build inherits the PRD's wording and puts every model key in the one process the local gateway fronts.

## Proposal

**Runtime.** Node 24 hosts both the Hub and every factory node. Bun stays the toolchain only (`bun build --target node`), the pattern `@mstar-harness/cli` already declares (`engines.node >=24.18.0`). The Mindcore TypeScript binding (`rejected/architecture/2026-12-01-factory-mindcore-delivery-form.md`) loads in the node process; the Hub never loads it.

That Node is the application's own: the installer bundles a pinned Node as a Tauri sidecar and the Hub runs on it; the application does not depend on a system Node and never probes for one (`rejected/architecture/2026-12-01-app-distribution-and-update.md`).

**Supervision.** The Hub is one resident process, kept alive by launchd `KeepAlive` on macOS and systemd `Restart=on-failure` on Linux. Restart backoff is exponential and bounded; a bound breach raises `ESCALATE_ALARM` instead of another restart, and launchd's "respawning too fast" abandonment surfaces through the same alarm rather than as silence. The Hub records each factory's desired state (`running` / `sleeping`) and observed state as two separate fields.

The launchd plist and the systemd unit are installed and upgraded by the application — on first install and on every update, before the new Hub is started — never by the user (`rejected/architecture/2026-12-01-app-distribution-and-update.md`).

**Hub ↔ node channel.** `child_process` IPC (the `ipc` stdio of `fork` / `spawn`) is the primary channel. Each node additionally listens on a fixed-path Unix domain socket (`~/.mstar-factories/factories/<id>/node.sock`; a named pipe on Windows) that exists only so a restarted Hub can reconnect — `rejected/architecture/2026-12-01-node-lifecycle-without-hub.md`. A stale socket file is unlinked before bind.

**Storage.** `node:sqlite` holds the Hub's state in `hub-state.sqlite`; the schema is the lease and registry shape of `proposed/architecture/2026-12-01-slot-and-port-lease-carrier.md`, kept behind one repository module so a driver change is a one-file change.

**WebSocket.** `ws` is the only new dependency; the Hub serves both endpoints from the one process (`archived/architecture/2026-12-01-local-gateway-topology.md`).

**Credentials.** The Hub holds no model-provider key. Each CLI host (`omp` / `opencode` / `codex`) manages its own credentials and resolves them from its own configuration at run time. The foreman brain's credential source is dsh's own `dsh account` mechanism. On the SDK channel this holds as shipped: the SDK inherits the base profile's credentials store. On the headless channel the shipped profile disables the managed credential store, `authorization` and `deepseek-account`; the foreman headless profile patch re-enables those three rows as dsh's own headless README instructs ("add these rows to `$DSH_HOME/profiles/headless/cordis.patch.yml` or a `--patch` overlay"), and the restored store uses saved credentials before any environment fallback, so dsh itself resolves the account and the factory still never sees a key value. Saved grants must already exist: browser sign-in requires the Host webServer and is not available inside headless. The console's sign-in entry supplies them (`rejected/architecture/2026-12-01-onboarding-foreman-account-sign-in.md`): the Hub spawns a short-lived `dsh --profile factory-console` child, supervises it like a node, writes one trigger line and relays its receipts to the console; dsh's own `credentials`, `authorization`, `webserver` and `deepseek-account` services inside that child run the protocol and write the grant. The Hub imports no dsh package, opens no `.credentials.yaml`, and holds no loopback listener of its own. There is no path by which the factory obtains a token and supplies it to a dsh process.

**Sign-in entry.** The console's sign-in entry is the one service the Hub fronts that is neither bus nor supervision, and it is still no business logic: it calls no model and runs no turn. The account service that does the work lives inside the dsh child; the Hub only starts that child and relays what it reports.

**Host routing.** The Hub records host-routing preferences at the granularity of factory × role — `foreman`, `prototyper`, `leader` — in the factory's `factory.toml` `[hosts]` section, and passes the resolved host choice to a node at spawn. It never reads, stores or forwards a key value. A node that finds no credentials for its routed host raises `ESCALATE_ALARM` rather than borrowing another host's store.

## Alternatives considered

- **Bun hosts the Hub (`Bun.serve` + `bun:sqlite`), nodes stay Node.** Gains a built-in WebSocket server and topic fan-out, so no `ws` dependency. Loses on the one primitive the survival rule needs: Bun's `detached` process-group and session semantics are a compatibility layer nobody has verified on this machine, and `rejected/architecture/2026-12-01-node-lifecycle-without-hub.md` depends on exactly that semantics. It also makes the Mindcore binding's "Best effort" Bun support a Hub concern, and splits the park across two runtimes with two IPC and SQLite implementations. Rejected.
- **TCP loopback port as the reconnect channel.** A port is not deterministic across restarts without a registry, consumes one port per factory, and contradicts "no node opens a TCP port" in `archived/architecture/2026-12-01-local-gateway-topology.md`. The fixed-path socket needs no discovery and no port. Rejected.
- **Hub manages provider credentials and injects them per factory (PRD §5.3 as written).** Would make the Hub a secret store behind the gateway: one gateway bug is a leak of every key on the machine, and it contradicts the decision that hosts own their own credentials. Rejected in favour of routing preferences without key values.

## Acceptance criteria

- A node started with `detached: true` survives its Hub's exit and is re-adopted after the Hub restarts, with its leases intact (with `rejected/architecture/2026-12-01-node-lifecycle-without-hub.md`).
- Hub restart follows launchd `KeepAlive` / systemd `Restart=on-failure` with bounded backoff that escalates to `ESCALATE_ALARM`; the bound is a `hub.toml` key, and a factory's desired-state and observed-state fields can differ during a restart.
- The Hub serves both WebSocket endpoints from one process; `ws` is the only runtime dependency the Hub adds beyond Node's built-ins, and the Hub's module graph imports no `@deepseek-ai/dsh-*` package.
- No model-provider key reaches the Hub: after a full park run, and after a full onboarding with one sign-in, the Hub's environment, `hub.toml`, `hub-state.sqlite` and `hub.token` contain no key-shaped value, and the Hub process opens no `.credentials.yaml` path. *(Discipline: credential isolation — no dependency enforces it; the Hub's own spawn path and module graph do.)*
- The host-routing table is keyed `(factory_id, role)` with role ∈ {`foreman`, `prototyper`, `leader`}; the spawn-argument log shows the Hub passing only a host name to a node.
- The Phase 0 evidence pack records that the foreman headless profile, with its three credential rows re-enabled, resolves a model credential from dsh's own store, and whether a Bun `detached` child becomes a process-group leader (kept so a future Bun proposal starts from evidence).

## Risks

- `node:sqlite` is a release candidate. The lease schema is tiny and sits behind one module; a driver change is local to it.
- The Mindcore binding's CI covers only Node on ubuntu and declares darwin "unexercised by CI"; the first local load is a Phase 0 must-test that belongs to `rejected/architecture/2026-12-01-factory-mindcore-delivery-form.md`.
- Re-enabling the three credential rows changes the headless composition tree the version-pin snapshot asserts; the snapshot must be taken with the patch applied or it refuses every headless turn (`archived/process/2026-12-01-dsh-version-pin-and-composition-assert.md`).
- The toolchain/runtime split pins two versions (Bun to build, Node 24 to run); the launchd plist and the systemd unit must name the pinned Node binary, not a PATH lookup.
- The sign-in child is a dsh process the Hub spawns but does not compose. Its composition is asserted by the sign-in snapshot in `archived/process/2026-12-01-dsh-version-pin-and-composition-assert.md`, and the Hub must pass it the same `DSH_HOME` it passes every node, or the grant lands in a store no foreman turn reads.
