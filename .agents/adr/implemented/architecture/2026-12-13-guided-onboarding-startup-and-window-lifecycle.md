# ADR: Start first use as guided checks and tie quit versus hide to setup completion

Status: implemented — guided onboarding is the accepted product direction for the desktop's first use, window lifecycle and Settings boundary; the native surface itself lands with its implementation plans.
Date: 2026-12-13
Scope: Desktop first-run startup, inline setup recovery, the setup window's close behavior and where updates and appearance live — not the Hub CLI, account protocol or the Factory process topology.
Supersedes: startup and close behavior only of [Let users prepare Foreman externally and verify it from the desktop](2026-12-12-external-first-foreman-onboarding.md). That record's trust constraints — external installation, the bounded native probe, the single release lock, independent account proof and cold-launch containment — stand unchanged and are restated nowhere here.
Related: [Factory Soft design language](2026-12-13-factory-soft-design-language.md) for the control language and the pinned Step Loader and Status Pill references.

## Problem

The external-first console opened on a manual action, `检查已有环境`, and put the technical outcome behind a disclosure: a heading, a short explanation, a list of what would be checked. A first-time macOS user who is unfamiliar with Terminal had to understand Node, DSH and a dedicated profile before learning whether anything was wrong, then open a separate guide and come back to press a second check. Progress was never shown in place, so a person could not tell which requirement was active or which one had already been proven.

The same window carried a console footer with host status, a diagnostic list of runtime slices and internal issue identifiers, a collapsed update drawer, and its own `退出` control beside the window's close button. Two controls ended the app with different meanings, and updates and appearance were reachable before setup finished. The window held a fixed minimum size, so expanded guidance competed with the primary action.

## Decision

- **Checks start on their own, in order.** First use opens directly into the environment checks: `Node.js · 运行 DSH`, then `DSH · 连接 Foreman`, then a separately confirmed account check. There is no routine title description and no start button. Each requirement is a row that shows waiting, active, verified, action required or uncertain as distinct text and marks, and takes its tick as soon as current evidence proves it — including Node when DSH is absent, backed by independent compatible version evidence (`nodeTickEvidence`, never by bare `found` or a fabricated `runtimeId`), while keeping the verified Node + DSH pair mandatory for runtime identity and later checks.
- **Help appears beside the row that needs it.** When a requirement is missing, incompatible, misconfigured, timed out or uncertain, the affected row opens an inline guide beside that row. Missing-tool guidance gives the verified external path (`open "https://nodejs.org/dist/v24.23.0/"` for `node-v24.23.0.pkg`; `npm install -g @deepseek-ai/dsh@0.3.0-rc.1` for DSH) with purpose, plain-language steps, an explained command box with copy feedback and the expected result on return—never `sudo` instructions or self-diagnosis commands. Incompatible-version guidance explains the impact on existing setups; dedicated-profile and account recovery remain distinct from version mismatches and reflect that their distribution/sign-in channels are still pending confirmation. Rechecking once on return happens only when installation guidance was already visible before leaving and the user returns to that same state; stop and an explicit retry stay available, and a timeout leads to recovery copy, never to an installation claim.
- **No developer surface during setup.** Raw diagnostic lists, the default negative explanations, the console footer and its drawer are absent from every setup state, and the window close button is the only way to quit.
- **The window follows its content.** The real window starts at `720 × 560` content points, measures intrinsic content height and resizes via animated `setBounds` clamped to the active display work area. A deliberate manual resize takes precedence for the session, and focus, text readability and a reachable primary action stay intact. Reduced motion disables animations (`animated: false` and direct visual cuts) throughout the journey and Settings.
- **Settings come after setup.** App updates and the fixed appearance, with its DesignMe attribution, live in an independent Hub Settings surface reachable only once setup is complete.
- **Close means two things, by stage.** Before completion, the close button exits the application together with the Pet. After completion, it hides the Hub and leaves the Pet, Dock and menu-bar entries to restore it.
- **The artwork stays.** The pixel skyline, the worker and the three stages (`环境`, `账号`, `完成`) are unchanged; the completion cue still depends on a current pass, and conversation and dispatch remain closed.

Step Loader and Status Pill from the pinned DesignMe snapshot `4af23ba27e97c8df09dd8acde2e8dd5f71e11771` are credited as interaction references. No upstream code is implemented natively, adapted or shipped for this surface.

## Alternatives considered

- **Keep the manual check and the disclosure (the r3 console).** It stays truthful and small, but it asks a novice to understand the requirements before the app has said anything about them, and it shows no progress in place. Lost on the first-connection goal.
- **An in-app install wizard that downloads Node and DSH.** Fewest user steps, but it makes Factory responsible for distribution, integrity, updates and cleanup of tools the user may already rely on, and it needs new filesystem, execute and network grants. Rejected by the external-first decision, which stands.
- **Confirm Node with its own screen, then DSH on a second one.** Clear sequencing, but it doubles the transitions and window changes for a check that takes moments. Lost to in-place rows.
- **Keep the footer but hide `退出` inside it.** Smallest edit, but it leaves a developer diagnostic surface and a second destination reachable before setup completes. Lost on the no-developer-UI requirement.
- **One fixed window size for every state.** Predictable geometry, but inline guidance would push the primary action below the fold at the compact size. Lost to content-driven sizing with a preserved manual resize.
- **Always hide on close, even before setup finishes.** One rule to learn, but a first-time user who closes during setup would be left with a running app they did not finish and may not know how to return to. Lost to stage-aware close.

## Consequences

- **Setup is no longer optional on first launch.** A returning user who already relies on a personal installation sees the checks run without asking; the checks stay read-only and the single recheck on return bounds the work. A person who needs no action reaches the account confirmation without pressing a start button.
- **Row states become contract.** Every state has to be reachable and distinguishable in text as well as color, and a tick has to be backed by current evidence for the attempt that produced it. A stale or late result must not light a row.
- **Content-driven sizing is a window-level obligation.** The implementation has to fit within the work area, avoid resize loops, and keep manual sizing; headless tests cannot establish this, so it is verified with native captures.
- **Two close meanings must be discoverable.** The window's accessible name states the current outcome, and the Pet, Dock and menu-bar entries remain the restore route after completion.
- **The r3 reference retires as guidance.** `design-system/onboarding` carries the guided scenes and the validator; the earlier studies stay as historical context for the artwork only and are no longer current guidance.
- **The superseded record stays live for its trust constraints.** Its startup and close statements are historical; everything it says about external installation, the probe, the lock and account proof still governs.
