# ADR: The factory runs in one process — the application owns the Hub, the factory nodes and the windows

Status: implemented — the application hosts Hub services, factory tasks, the event kernel and windows in one process while hc owns worker terminals

Date: 2026-12-08
Desktop scope: aligned with [external-first onboarding](../../implemented/architecture/2026-12-12-external-first-foreman-onboarding.md) — desktop discovery of external Harnesses runs in-process through `agents-hub-nshm` built-in `PathEnrichment` (the former `runtime-probe` extension is retired), and Factory never supervises the user's external Harness installation or credentials.
Depends on: `architecture/2026-12-08-nsh-shell-and-runtime-ownership.md`, `architecture/2026-12-24-agents-hub-external-brain-runtime.md`, `architecture/2026-12-01-hc-session-isolation-model.md`, `proposed/architecture/2026-12-01-factory-sleep-semantics.md`
Supersedes: `rejected/architecture/2026-12-01-hub-node-runtime-distribution.md`, `rejected/architecture/2026-12-01-node-lifecycle-without-hub.md`, `archived/architecture/2026-12-01-local-gateway-topology.md`
Related: [v0.3 Attention Hub and multi-process Mindcore](2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md) — v0.3 architecture direction and 5-point FS boundary record for `mindcore-nshm`; [Use agents-hub as the external brain runtime inside single-process NSH](../../implemented/architecture/2026-12-24-agents-hub-external-brain-runtime.md) — external Harness session runtime inside single-process NSH

## Problem



## Decision

The application owns the Hub services, durable state store, alarm log, factory registry, Archive/Episode orchestration, event bus and factory tasks in one process. The console and Pet read that state through in-process calls. `mstar-store` is the sole application SQLite writer; `packages/node` retains only the shared domain, store-contract and escalation/registry/archive modules still referenced by the desktop, Hub or tests.

`agents-hub-nshm` links in-process and drives the resident `hub_chief` assistant and bounded Foreman episodes on user-owned external Harnesses. `apps/desktop/src/single-process-hub.ts` mounts the pure-domain Hub core, `hcEvents`, per-factory `outboxIngestor`, `handoffCompact`, real `mindcore-nshm` and work templates. `apps/desktop/App.tsx` supplies the production `dataDir` and `mstarView: {}`, mounts the console and Pet, and subscribes Pet cues to scene events and snapshots.

`hub_inbox` and `hub_outbox` persist runtime events and owner notifications in `mstar-store`. The zero-LLM attention gate classifies L0/L1/L2 events; `hc events --json` and atomic per-factory outbox files feed the kernel. Interactive `hc --keep orche` sessions run through `factory-exec.runSession`; the one-shot `runWorker` path and `WorkerPanel` are retired. `herdr-app do agent.focus` is the takeover route, and `TAKING_OVER` suppresses automatic sends.

`mindcore-nshm` provides separate Hub and Factory Minds in the same process, including `ingestStep`, candidate review/absorb and cross-Mind `adopt`. Concurrent `hc orche`/`pm` terminals use upstream `mindcore-mcp` over stdio or `mindcore-cli` against the multi-process-safe store. No Unix socket, daemon or local TCP/HTTP listener is introduced.

A worker terminal belongs to the external `hc` core and survives application restart. Factory rehydrates repositories and reattaches by labels rather than creating duplicate terminals. Sleep drains a factory's turns and sessions and marks it `sleeping` without exiting the shared shell. Application quit closes sessions with reclamation proof and stops the process; updates drain active work before install.

## Alternatives considered



## Consequences

One process removes the Node Hub lifecycle, bearer-token gateway, node socket and cross-process epoch protocol. It also makes the application a shared blast radius: per-task errors are contained and alarmed, worker terminals remain outside the process in `hc`, and brain sessions have bounded lifetimes and reclamation proof.

The store remains a single point of corruption, and an application update restarts in-process factories. The existing schema discipline, active-work update gate and durable `hc` terminals bound those costs.

Linux/Windows residency and packaged macOS cold-start behavior still require platform evidence. A future outside transport remains a separate adapter with its own admission rule; no listener ships by default.
