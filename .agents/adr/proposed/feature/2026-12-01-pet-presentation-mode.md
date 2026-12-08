# ADR: The pet is one aggregated dock from Phase 0; standalone edge-docked pets are a later client preference

Status: proposed — awaiting implementation; the Phase 0 single window is built to this skeleton so Phase 1 adds factories without rebuilding the window; the single window built to this skeleton is a webview of the shell being replaced, so it is rebuilt rather than extended.
Date: 2026-12-01
Depends on: proposed/architecture/2026-12-08-nsh-shell-and-runtime-ownership.md (the pet is an overlay window of an application that links no JavaScript VM)

## Problem

"One floating pet per factory" and "one aggregated park dock" have different window-API and memory profiles. Every window the chosen shell creates owns one WebContent process; on the development machine WebContent processes measured a mean RSS of 93.3 MiB (n = 9), so a pet per factory costs memory linear in the factory count while a dock costs one process.

The PRD offers both as a user switch and places `pet_window_mode = "dock" | "standalone"` in `factory.toml`. That states a property as if the configuration mechanism could carry it: a per-factory file cannot express a desktop-level preference, and it cannot express "these two factories standalone, the rest docked". Aggregation is a presentation across factories, not a property of one.

Without a decision Phase 0 builds a window that Phase 1 has to rebuild: a standalone-pet design needs the badge switcher retrofitted the moment a second factory appears.

## Proposal

Phase 0's single window is built as the aggregated dock skeleton: one floating, always-on-top window that shows one factory and already carries the badge switcher. Adding a second factory adds a badge to the dock, not a window; the switcher selects which factory the dock shows.

`pet_window_mode` leaves `factory.toml`; no per-factory file carries a window-mode key. A layout with several pets independently docked to screen edges is a later client-local preference — stored on the desktop, per user — added when a user asks for it, and not part of any factory's configuration.

## Alternatives considered

- **Ship both modes in Phase 1 as the PRD states.** Roughly doubles window management, click routing and state sync, and memory grows with the factory count. Lost because no user has asked for standalone pets and the dock covers the single-factory case identically.
- **Phase 0 standalone floating window, dock in Phase 1.** Under one factory the two look the same on screen; the difference is the skeleton. A floating-pet window built first has the badge switcher bolted on in Phase 1 — the rebuild this record avoids. Lost on that cost alone.

## Acceptance criteria

- A single factory renders in the dock; adding a second factory adds a badge without a window-management change.
- No per-factory file carries a window-mode key; the `factory.toml` schema refuses `pet_window_mode`.
- Dock RSS is measured in the Phase 0 shell spike and recorded.
- The dock's factory state comes from the Hub's event bus (`proposed/architecture/2026-12-08-single-process-factory-runtime.md`), never from screen text or an agent's relay.
- Discipline: the dock is the only pet window. Nothing in the shell enforces that; it is carried by the window-creation code having exactly one pet window constructor.

## Risks

- **Dock-only loses the "pet in the screen corner" feel.** Mitigation: the dock is itself a floating always-on-top window (`proposed/architecture/2026-12-08-nsh-shell-and-runtime-ownership.md`), so the entry point survives; only the per-factory placement is deferred.
- **The badge switcher is built before a second factory exists.** Kept deliberately: the skeleton is one badge in Phase 0 and costs less than rebuilding the window in Phase 1.
