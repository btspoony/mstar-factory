# Architecture: Desktop Foreman onboarding

## Scope

Covers the desktop application's discovery-first driving-engine onboarding, saved-preference startup, model selection, readiness monitoring and content-adaptive onboarding window. External Harness discovery and binding probes run through `agents-hub-nshm` inside the single-process Native Shell; the two-step journey remains `1 选择驱动引擎` → `2 就绪` ("1 Select driving engine" → "2 Ready").

Excludes Factory-managed installation or version switching of external Harnesses, shell configuration edits, dedicated Harness profile creation, credential storage or login bridges, Foreman conversation turns, worker dispatch, and packaged `.app` LaunchServices cold-start proof. That proof belongs to the separate external E2E workflow and is not claimed here.

The governing records are [external-first Foreman onboarding](../../adr/implemented/architecture/2026-12-12-external-first-foreman-onboarding.md), [guided startup and window lifecycle](../../adr/implemented/architecture/2026-12-13-guided-onboarding-startup-and-window-lifecycle.md) and [external brain runtime](../../adr/implemented/architecture/2026-12-24-agents-hub-external-brain-runtime.md).

## Current state

- **Discovery and probing are native and in-process.** `AgentsHub.open()`, `discover()` and `probeFor(runtime, "agentic")` execute inside the linked `agents-hub-nshm` module. TypeScript `process` and `network` capabilities remain ungranted in `apps/desktop/nsh.json`. `apps/desktop/nsh.json` currently pins `agents-hub-nshm` `0.7.1` (`all-drivers`) and `mindcore-nshm` `0.7.0`; resolved versions belong to `apps/desktop/nsh.lock` and upstream manifests.
- **Built-in `PathEnrichment` is the primary discovery path.** Default discovery covers `/opt/homebrew/{bin,sbin}`, `/usr/local/{bin,sbin}`, `~/.local/bin`, `~/bin`, `~/.cargo/bin`, npm-global and pnpm locations, `~/.bun/bin`, `~/.kimi-code/bin`, version-manager shims, fnm, Volta and `NVM_DIR`. It does not depend on the LaunchServices `PATH`. `loginShell: true` is optional, not a prerequisite for Homebrew or nvm; optional `extraDirs` and binding inspection cover non-standard installations when adopted.
- **Readiness is observed, never inferred.** A probe opens no model session. `HOST_AUTH_UNAVAILABLE`, `UNTRUSTED_FILE`, timeouts and other failures map to the distinct `auth_unavailable`, `untrusted` and `probe_failed` states; cached profiles, grants, terminal text and credential-file presence are not readiness evidence.
- **Credentials remain external.** Each Harness owns its login and credential store. Factory never reads, maps or persists API keys, cookies or credential files, and never initiates a Factory-owned browser sign-in.
- **Saved preferences drive startup.** `App.tsx` loads `preferences.json` under the app-data root into one `prefs` signal: `undefined` means loading, `null` means onboarding, and a stored preference object means console. Valid saved preferences restore `id:foreman-console` directly; missing or malformed preferences show `id:onboarding`. Switching engine writes only `{ selectedEngineId }`, clearing the previous model choice.
- **Unavailable saved engines keep the console visible.** `monitorSavedEngine()` runs a background discovery/probe pass. `engineAlertFor()` names the official Harness and `更换驱动引擎` with distinct copy for `missing`, `untrusted`, `auth_unavailable`, `probe_failed` and `not_agentic`. Applying another engine clears the old alert immediately and refreshes the monitor.
- **No engine is preselected after discovery.** The P3 selection state renders every discovered engine unselected: the idle detail invites an explicit click (`选择一项查看检查结果，就绪后即可进入工厂。`), the primary action stays disabled until a ready engine is explicitly chosen, and the scene lights only for a ready selection.
- **Model selection is implemented.** `ModelDrawer` loads the real external model catalog or session-advertised models through the Hub. Selection offers `跟随引擎默认` ("follow engine default") plus catalog, session-advertised and default-only tiers without inventing model names, and exposes a `model-retry` action when a load fails.
- **Branding and switching reuse shared chrome.** `BrandMark` renders the Morning Beacon badge in the onboarding header, `EngineSwitcher` reopens the same discovery and probe flow inside the console on the `800 × 560` `ONBOARDING_CONTENT` card surface, and `ui-primitives.tsx` supplies the shared glyphs and controls.
- **URL opening is capability-bound and click-only.** `capabilities.openUrl` permits only `http` and `https`; no automatic effect or model action opens a URL. Clipboard access remains write-only on an explicit copy click.
- **Window behavior remains stage-aware.** The onboarding window opens at an `800 × 560` point content area (`ONBOARDING_CONTENT`) with a `720 × 560` minimum, fits intrinsic content within the active display, preserves a deliberate manual resize and applies changes directly under reduced motion. Closing before completion exits with the Pet; closing after completion hides the Hub and leaves the Pet, Dock and menu-bar restore route.
- **Verification boundary.** Deterministic tests use injected client fakes and the local ACP mock. A packaged `.app` cold-launched through LaunchServices still requires external evidence that standard Harness locations are discovered under a clean `PATH`.

## Invariants

- The native dependency set and capability grants are owned by `apps/desktop/nsh.json`; resolved versions are owned by `apps/desktop/nsh.lock`. JavaScript `process` and `network` remain ungranted, `fs` remains scoped to `${dataDir}`, and `openUrl` remains click-only `http`/`https`.
- Factory never installs or switches external Harnesses, edits shell startup files, creates or repairs Harness profiles, opens Terminal, or initiates browser login. Copy-to-clipboard writes only the exact displayed command on explicit click and never reads the clipboard.
- Factory holds no provider credentials. A timeout, ambiguous probe, cancellation or observation failure never classifies as `ready`.
- Saved preferences restore the console without re-running onboarding; absent or malformed preferences enter onboarding; switching engines discards stale model preferences and stale alerts.
- Only results from the current adapter, cycle and stage attempt may update the UI or complete onboarding. Superseded checks are ignored.
- Any session opened for verification closes with a verified reclamation proof. Onboarding probes themselves open no model session.
- Packaged cold-start discovery is not reported as passed without evidence from the separate external E2E workflow.

## Where it lives

- `apps/desktop/nsh.json`, `apps/desktop/nsh.lock` — capability grants, native dependencies and resolved versions.
- `apps/desktop/App.tsx`, `apps/desktop/src/app-startup.ts`, `apps/desktop/src/preferences.ts` — preference loading, startup routing, engine monitoring and alert copy.
- `apps/desktop/src/engine-flow.ts`, `agents-hub-engine.ts`, `agents-hub-catalog.ts`, `agents-hub-brain.ts` — selection flow, discovery/probe adapter, catalog and external-session adapter.
- `apps/desktop/src/components/OnboardingView.tsx`, `FactoryScene.tsx`, `ReadinessHull.tsx`, `ModelDrawer.tsx`, `EngineSwitcher.tsx`, `BrandMark.tsx`, `ui-primitives.tsx`, `PetDock.tsx` — onboarding, readiness, engine switching, model selection, shared primitives and Pet surfaces.
- `apps/desktop/src/guide-copy.ts`, `onboarding-window.ts`, `login.ts`, `readiness.ts` — click-only copy, window lifecycle, start-at-login and readiness helpers.
- `apps/desktop/src/agents-hub-nshm.probe.test.ts`, `apps/desktop/tests/mock-acp.mjs`, `apps/desktop/probes/onboarding/` — deterministic native-boundary and UI probes.
- Decision records: [external-first onboarding](../../adr/implemented/architecture/2026-12-12-external-first-foreman-onboarding.md), [guided startup](../../adr/implemented/architecture/2026-12-13-guided-onboarding-startup-and-window-lifecycle.md), [external brain runtime](../../adr/implemented/architecture/2026-12-24-agents-hub-external-brain-runtime.md).

## Change obligations

- Changing a native dependency updates `apps/desktop/nsh.json` and `apps/desktop/nsh.lock`; this page names the manifests rather than copying version values.
- Changing discovery options, probe classification, preference loading, startup routing, engine alerts, model selection or URL opening updates this page and the focused onboarding/startup tests in the same change.
- Adding a discovery extension requires evidence of a missed standard location. Widening `process`, `network`, filesystem roots or URL schemes requires explicit Owner approval and a superseding ADR before code changes.
- Changing onboarding geometry, manual-resize precedence, reduced motion, stage-aware close or the post-setup Settings boundary updates the window fixtures and this page together.
- Introducing app-managed installation, Factory Harness profiles, browser login bridges, credential custody or clipboard reads requires a superseding ADR; those behaviors are not incremental onboarding changes.
