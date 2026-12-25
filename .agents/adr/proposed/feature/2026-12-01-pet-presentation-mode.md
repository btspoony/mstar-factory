# ADR: The pet is one aggregated dock from Phase 0; standalone edge-docked pets are a later client preference

Status: proposed — awaiting implementation; the `PetDock.tsx` worker shell and the `overlay` pet window in `apps/desktop/App.tsx` have landed with the single-process NSH cutover (PR #108/#109/#112), while the multi-factory badge switcher and live factory-state binding remain pending. The pet is built for the application the shell record decides rather than rebuilt from the shell being replaced, and Phase 1 still adds factories without rebuilding the window.
Date: 2026-12-01
Depends on: proposed/architecture/2026-12-08-nsh-shell-and-runtime-ownership.md (the pet is an overlay window of the application, which renders native views and carries no system webview)

## Cutover status

**Landed with PR #108/#109/#112:** the single-process NSH application mounts one `overlay` pet window in `apps/desktop/App.tsx` (`kind="overlay"`, `pointerEvents="box-none"`, 64 × 64) containing the `PetDock.tsx` worker shell: a press opens the existing console and a drag moves the window without focusing the console; the pet window is toggled by the global shortcut; `apps/desktop/src/components/PetDock.test.tsx` exercises the shell through `apps/desktop/probes/pet-overlay/App.tsx`; `apps/desktop/nsh.json` grants the `overlay` window kind with `normal` and `aboveDock` levels (`max: 2`), and `macos.activationPolicy: "regular"` shows the Dock icon. The pure-domain Hub core and in-process bus are mounted by `apps/desktop/src/single-process-hub.ts` over `mstar-store`; `agents-hub-nshm` is linked in-process.

**Still pending:** the multi-factory badge switcher, live factory-state binding of the pet to the in-process Hub bus (`packages/hub/src/bus.ts`), measured pet resident size and ten-minute hidden-window residency proof, and full VoiceOver/hotkey native acceptance. The pet currently shows only the worker shell and claims no factory, connection, activity or badge state.

## Problem

"One floating pet per factory" and "one aggregated park dock" have different window-API and screen profiles. The memory argument that once favoured the dock — one WebContent process per window, measured at a mean RSS of 93.3 MiB (n = 9) on the development machine — belonged to the shell this record no longer depends on: a window there is native views inside the one application process, so a pet per factory no longer costs a process. What remains is that N pets are N always-on-top windows the user must place, dismiss and keep clear of their work, while a dock is one.

The PRD offers both as a user switch and places `pet_window_mode = "dock" | "standalone"` in `factory.toml`. That states a property as if the configuration mechanism could carry it: a per-factory file cannot express a desktop-level preference, and it cannot express "these two factories standalone, the rest docked". Aggregation is a presentation across factories, not a property of one.

Without a decision Phase 0 builds a window that Phase 1 has to rebuild: a standalone-pet design needs the badge switcher retrofitted the moment a second factory appears.

## Proposal

The delivered pet window is the shell of Phase 0's aggregated dock: one floating, always-on-top `overlay` window with the `PetDock.tsx` worker (`apps/desktop/App.tsx`). It currently renders only the worker; the badge switcher, multi-factory selection and live factory-state binding are not yet built. The target remains that adding a second factory adds a badge to the dock, not a window, and the switcher selects which factory the dock shows.

`pet_window_mode` leaves `factory.toml`; no per-factory file carries a window-mode key. A layout with several pets independently docked to screen edges is a later client-local preference — stored on the desktop, per user — added when a user asks for it, and not part of any factory's configuration.

## Alternatives considered

- **Ship both modes in Phase 1 as the PRD states.** Roughly doubles window management, click routing and state sync, and N pets are N always-on-top windows the user must place, dismiss and keep clear of their work. Lost because no user has asked for standalone pets and the dock covers the single-factory case identically.
- **Phase 0 standalone floating window, dock in Phase 1.** Under one factory the two look the same on screen; the difference is the skeleton. A floating-pet window built first has the badge switcher bolted on in Phase 1 — the rebuild this record avoids. Lost on that cost alone.

## Acceptance criteria

- The `PetDock.tsx` worker shell renders in the `overlay` pet window and a press opens the console while a drag moves the window (landed with PR #108/#109/#112).
- Pending: a single factory renders in the dock and adding a second factory adds a badge without a window-management change.
- No per-factory file carries a window-mode key; the `factory.toml` schema refuses `pet_window_mode`.
- The pet window's resident size is measured and recorded.
- Pending: the dock's factory state comes from the in-process Hub bus (`packages/hub/src/bus.ts` mounted by `apps/desktop/src/single-process-hub.ts`, `proposed/architecture/2026-12-08-single-process-factory-runtime.md`), never from screen text or an agent's relay.
- Discipline: the dock is the only pet window. Nothing in the shell enforces that; it is carried by the window-creation code having exactly one pet window constructor.

## Risks

- **Dock-only loses the "pet in the screen corner" feel.** Mitigation: the dock is itself a floating always-on-top window (`proposed/architecture/2026-12-08-nsh-shell-and-runtime-ownership.md`), so the entry point survives; only the per-factory placement is deferred.
- **The badge switcher is built before a second factory exists.** Kept deliberately: the skeleton is one badge in Phase 0 and costs less than rebuilding the window in Phase 1.
