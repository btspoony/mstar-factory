# apps/desktop

The Morning Star Factory desktop host (`@mstar-factory/desktop`), an [NSH](https://nsh.dev)
TSX app: one regular window with a branded Dock icon, a monochrome menu-bar item, a
non-activating Pet overlay, a global shortcut and start-at-login. Before first-run setup
completes, closing the window exits the app together with the Pet; after setup completes,
closing hides the Hub while the Pet, Dock and menu-bar item remain available to restore it.

`nsh.json` declares macOS 14, the regular activation policy, a square first-party app icon
and the `application` capability plus normal/overlay windows, `${dataDir}` app-data storage,
and owner-approved `clipboard: true` (strictly write-only for explicit command copy, never read).
It names `theme.json` as the runtime theme and sets `appearance: "dark"`, the fixed appearance:
the shell has no mode switching or stored preference. It grants no network, `homeDir`, `env` or
process execution capability.

`theme.json` carries the `DESIGN.md`/`DESIGN.dark.md` colors and measured tokens under
runtime token names, because Tailwind's palette would win over a same-named theme color.
`src/design-contract.ts` checks that theme, the hull's token classes and both DESIGN files
agree; `src/design-contract.test.mjs` runs it with nonzero coverage.

First launch opens guided external-first Foreman onboarding directly with an inline `工厂引擎`
selector (default `DSH ▾`, only real shipped choice `DSH · DeepSeek Harness`, auto-started;
adapter-owned ordered rows rather than globally hard-coded Node/DSH, with active engine display
and `更换引擎` on the account stage). For the DSH adapter, bounded native discovery
(`ext/runtime-probe`) checks external `Node.js` (`24.23.0`, range `^24.22.3 || >=26.13.1`) and
`DSH` (`0.3.0-rc.1`) in order, ticks Node independently on compatible `nodeTickEvidence` when DSH
is absent (without synthesizing `runtimeId`), and keeps the verified pair mandatory for runtime
identity and later checks. Inline guidance appears beside the affected row with click-only exact
command copy (accurate success/failure feedback, zero clipboard reads), offers explicit
`创建 Foreman 配置` only when the dedicated `${dataDir}` profile directory is genuinely absent
(refusing and preserving existing, linked or unsafe entries, then rechecking), triggers a single
application-lifecycle return recheck only when returning to an already-shown installation guide,
and keeps account verification explicit and separate (guiding sign-in/expiry via the displayed
dedicated `HOME` + `DSH_HOME` + `workspace` `dsh web` command—never bare `dsh web` or personal
paths—so the user confirms identity in the browser account UI and returns to press `检查账号`,
without executing sign-in automatically or claiming a live login run). Incompatible-version guidance explains
impact on existing setups; dedicated-profile and account recovery stay distinct from version
mismatches; no `sudo` instructions, self-diagnosis commands, raw developer diagnostic list,
default negative disclaimer, retired console drawer or pre-setup Settings surface is exposed
during onboarding.

The window starts at a `720 × 560` point minimum content area, measures intrinsic content height
and animates `setBounds` within the active display work area, preserves deliberate manual
resizing, and disables animations under reduced motion. Once setup completes, the window moves to the Hub and exposes independent **Hub Settings**
for app updates (`src/updater.ts`), the fixed Factory Soft dark appearance notice and the shipped
DesignMe MIT licence (`src/components/AppearanceSettings.tsx`). `src/shortcut.ts` holds the
shortcut's real registration state (`pending`, `registered`, `unavailable`) without claiming Hub
connectivity or a service that does not exist.

## Commands

Run from this directory; install the latest stable NSH first
(`curl -fsSL https://nsh.dev/install.sh | sh`, then `nsh -V`).

| Command | What it does |
|---------|--------------|
| `pnpm dev` | `nsh dev`: the app with hot reload |
| `pnpm typecheck` | `nsh check`; also generates the ignored `.nsh/` declarations |
| `pnpm test` | `nsh test`: the whole desktop suite headless (`App.test.tsx`, `App.lifecycle.test.ts`, readiness, shortcut and login state) |
| `pnpm design:check` | checks `theme.json`, the hull's token classes and `DESIGN.md`/`DESIGN.dark.md` |
| `cd ext/updater-native && cargo test` | the native updater coordinator: deferral, Hub drain, backup, settlement and rollback |
| `nsh test App.test.tsx --target macos` | the app suite on the macOS development host, with the real system shortcut and login |
| `nsh package --target macos --sign -` | builds the ad-hoc signed `.nsh/out/Morning Star Factory.app` and its update archive; CI inspects it before uploading |
| `pnpm e2e tests/e2e/signed-updater.e2e.ts` (repo root) | packages the app (macOS; the first run builds the release host) and asserts its identity, one Mach-O with no Node/dsh/`hc` payload, the updater config and public key, and unchanged capabilities |

The local package is the acceptance artifact: `Contents/Info.plist` must keep
`LSMinimumSystemVersion` 14.0, omit `LSUIElement` (the regular Dock policy), name
`CFBundleIconFile` `AppIcon`, and keep bundle id `dev.42ch.mstar-factory`; the bundle must
hold exactly one Mach-O; and the packaged `capabilities.json` must keep the
`application` grant with normal/overlay windows, the filesystem grant at the host app-data
root (`${dataDir}` for read and write), and empty process and network grants. The `package` job in `.github/workflows/macos.yml` asserts exactly those
things. `tests/e2e/signed-updater.e2e.ts` adds the parts CI does not check — the payload
scan and the packaged updater config — on a fresh local package, and
`.agents/research/2026-12-10/native-shell-updater.md` records the measured bundle, its archive and the
updater's runtime boundary.

## Signed updates

`nsh.json` names the update source — GitHub Releases `btspoony/mstar-factory` — and the Ed25519
key manifests are verified with: `updater.publicKey` is `keys/update.pub`. The app is `0.1.0`
build `2`, and `packages/hub/src/release-lock.json` names the exact Node and dsh of that release,
which the Hub checks against its own pins before it starts. The private update key is a release
secret and never lives in this tree.

`ext/updater-native` is the app's Rust crate (`nsh.json` `"dependencies"`), the native half of a
whole-app update. TSX keeps its empty filesystem, process and network grants: the module owns the
loopback Hub reads, the update state and the rollback helper. Its one unit module `Updater` answers
`Promise<string>` carrying JSON, which `src/updater.ts` parses — the resolved boundary for this
module, so no caller needs a typed class bridge over the engine; the controller, its states and
its tests live in `src/updater.ts` and `src/updater.test.ts` (see "The update flow" below) — and
every call runs the process,
socket and disk work off the NSH engine thread (`tokio::task::spawn_blocking`).

| Function | Answers |
|----------|---------|
| `releaseLock()` | `{ appVersion, node, dsh }`, the lock this build carries |
| `hubStatus()` | `{ reachable, port, pid, activeCells, pendingLandings, activeEpisodes, code, reason }`; `code` is `HUB_CONTROL_UNVERIFIED` when `hub.pid` is not the process holding `hub.port`, or the Hub cannot be proven gone, `HUB_STATE_UNVERIFIED` when the selected state directory (managed default or configured) is missing or unreadable, and `HUB_STATE_DIR_INVALID` when `MSTAR_HUB_STATE_DIR` is set to an empty or relative value |
| `prepareUpdate(target, build?)` | `{ status: "prepared" \| "deferred" \| "unavailable", code, reason }`; the target version is required |
| `beginInstall()` | `{ status: "begun" \| "idle" \| "unavailable", code, reason }`; called immediately before `installAndRestart` |
| `completeUpdate()` | `{ status: "cleared" \| "idle" \| "waiting" \| "unavailable", code, reason }` |
| `cancelUpdate()` | `{ status: "cancelled" \| "idle" \| "unavailable", code, reason }` |
| `updateStatus()` | `{ status: "idle" \| "pending" \| "rolled-back", target, previousVersion, previousBuild, backup, healthVersion, helperRunning, cancelled, failedCopy, restored }` |

`prepareUpdate` answers `deferred` (`HUB_ACTIVE_WORK`) while the Hub reports work in flight — its
own `active.cells` (queued or landing cells; a landed `READY` cell is finished and never defers),
`active.pending` (landings awaiting recovery) and `active.episodes` (the episode service's count of
queued, running and deferred wakes, human admissions and open resident episodes) — and touches
nothing when it does. The episode count is the Hub's own, so an episode still running for a cell
that is already `READY` defers the update too. The control pair is read from `<data dir>/hub-state`,
which the host resolves through `nsh_core::data_dir()`: the Hub, the CLI and this app must resolve
the same directory, and no environment variable selects another one. That directory must exist and
be a readable directory before its missing control files may mean "no Hub": an absent,
non-directory or unreadable association refuses `HUB_STATE_UNVERIFIED` and prepares nothing, so
this app never installs over a Hub it cannot locate — it is created by the Hub's first start. A Hub with a verifiable state directory is
otherwise only treated as absent when
its recorded pid is dead and its port is closed; a timeout, a malformed `/status` or a live pid
that says nothing refuses `HUB_CONTROL_UNVERIFIED`, so an unresponsive Hub is never installed
over. An
idle, verified Hub is signalled once with SIGINT (the recorded pid must be the process `lsof`
reports on the port) and the drain waits for the port to close (`HUB_DRAIN_TIMEOUT` otherwise). It
then copies the current `.app` with `ditto` into `updates/backups/`, writes `updates/pending.json`
with the target and the version it replaces, and starts `updates/rollback.sh` with `/bin/sh` in a
process group of its own. One attempt runs at a time: a second `prepareUpdate` while a helper is
live refuses `UPDATE_IN_PROGRESS` and leaves the marker alone. A preparation that cannot write its
script, start the helper or commit the marker's helper pid withdraws what it wrote — the backup,
the marker, any health or cancel file — so a failed attempt never leaves a false pending update
behind. A `ditto` failure likewise removes exactly the partial destination it created, through
the same anchored ownership check settlement uses, and reports the original `BACKUP_FAILED` with
the previous rollback record untouched, so a half-copied tree cannot consume the free space a
retry needs.

`beginInstall` is the install phase's switch: the rollback helper waits ten minutes for the
install to start, and `beginInstall` writes `updates/install-started.json` as the console calls it
immediately before `installAndRestart`. If the helper's wait runs out first it records
`updates/expired.json` and stops, and `beginInstall` then refuses `UPDATE_EXPIRED` instead of
installing without a rollback path (`ROLLBACK_UNAVAILABLE` when nothing supervises the attempt).

`updates/rollback.sh` supervises two phases. It waits for the install to replace the bundle — the
previous version stays in place until it does; the ten-minute deadline applies only until
`beginInstall`, and after it the helper waits for the replacement with no deadline — and only then
starts the 60-second health window, so a slow or delayed install cannot outlive its own rollback. When the
window runs out it copies the backup beside the app, checks that copy, moves the failed bundle
aside as `<App>.app.failed-<stamp>`, switches the checked copy in with one rename, relaunches it
with `open`, and records both paths in `updates/rollback.json`; the attempt's marker is removed,
so `updateStatus()` reports `rolled-back`. A failed copy or switch leaves both originals in place
and records `restored: false`.

`completeUpdate` writes `updates/health.json` only when the running bundle is exactly the version
the attempt installed (`PENDING_TARGET_MISMATCH` and `PENDING_APP_MISMATCH` otherwise), waits for
the helper to exit, then removes the attempt's private backup under `updates/backups/` and clears
the marker. `cancelUpdate` is the withdrawal for an install that never happened —
`installAndRestart` refused, or the user changed their mind: it writes `updates/cancel.json`, the
helper stops, and the attempt is settled the same way. Withdrawal is eligible only for the exact
bundle the attempt started from (`previousVersion`/`previousBuild`). The installed update itself
refuses `PENDING_TARGET_ALREADY_RUNNING`, another app path refuses `PENDING_APP_MISMATCH`, and a
same-path bundle that is neither the target nor the recorded previous one refuses
`PENDING_BUNDLE_MISMATCH` — all before any cancel request, backup or health state is written.
Settlement classifies the same way: the target clears, the recorded previous bundle answers
`PENDING_TARGET_MISMATCH` (the interrupted install), and a third bundle answers
`PENDING_BUNDLE_MISMATCH`. The same ownership gate precedes `beginInstall` and the stale-attempt
cleanup a new preparation performs: a marker naming another bundle answers `PENDING_APP_MISMATCH`
before the install switch is written or that attempt's backup is removed. It is also the recovery
for an interrupted
install: when the app starts again after `beginInstall` but before the bundle was replaced,
settlement refuses `PENDING_TARGET_MISMATCH` and the console offers 重试撤回, because retrying a
settlement that the running version can never satisfy would leave the helper waiting with no
deadline. Neither `PENDING_APP_MISMATCH` nor `PENDING_BUNDLE_MISMATCH` offers a withdrawal; both
keep the settlement recovery. The withdrawal stops that helper and settles the
attempt, refreshes `updateStatus()` and clears a pending report that is now idle, and a new
preparation — a new download included — can start. The backup removal is the one recursive
delete the coordinator performs, and only for a path proven to be its own: a child of
`updates/backups`, this module's name, a real directory rather than a link, still resolving inside
`updates/backups`, and the same inode that was inspected. The failed installed app and any path
outside that anchor are never deleted recursively. A new attempt moves the previous
`updates/rollback.json` into `updates/history/` once it is committed — its marker written and the
rollback helper started — so a preparation that fails earlier (a drain timeout, a refused backup,
an unreadable bundle) leaves the last outcome visible as `rolled-back` instead of hiding it.

Everything lives under the host app-data directory (`~/Library/Application Support/dev.42ch.mstar-factory/`
on the macOS development host): `hub-state/` (read for `hub.pid` and `hub.port`; it must already
exist and be readable), `runtime/dsh/` for the managed dsh home, `locks/`, `logs/`, `artifacts/`
and `updates/`. `src/app-data.ts` is the one resolver for those subpaths; it reads
`process.dataDir` and has no environment, account-home or cwd fallback. The Hub prepares
`runtime/dsh/` through its owned-Node helper and takes the snapshot lock as a directory under
`locks/`, so neither path needs a descriptor in the application process. `updates/` holds
the attempt's marker and health file, `backups/` while an attempt is open, `history/` of earlier
rollback records, and `rollback.json` for the last restore. After a rollback the restored attempt keeps its
own backup, and the failed copy beside the app, `updates/rollback.json` and `updates/history/`
are the operator's to remove once diagnosed.

`cargo test` in `ext/updater-native` covers the deferral (cells, landings and episodes), the drain
of a real signalled process, an unresponsive and a malformed Hub, a live-attempt retry, the install
phase with its expiry, the backup and marker identity, repeated healthy and cancelled settlements,
a delayed install, a failed-start restore, an unverifiable restore, the archived rollback records,
both off-thread paths against throwaway bundles, and one app's whole life in sequence — an active
cell defers, the same Hub drains for a healthy install, and the next install that never starts is
restored.

Guided onboarding verifies the user's external Node and DSH solely through the bounded native
`ext/runtime-probe` extension (`apps/desktop/nsh.json` keeps empty TypeScript `execute`, `env`
and `network` grants and no `homeDir`). Conversation and worker dispatch remain closed after setup
completes, and no unmigrated Hub runtime surface is claimed.

## The update flow

`src/updater.ts` is the typed controller post-setup Hub Settings and the tray use. The tray's
`检查更新` and the Hub Settings update action drive the same `check → download → restart` flow over
NSH's `nsh/updater` (`checkForUpdate`, `downloadUpdate`, `installAndRestart`; `installOnQuit` is
deliberately not used — the user restarts explicitly from the ready state), and Settings always
shows the current app version, the locked Node and dsh of this build's release lock, and the
update state (`idle`, `checking`, `available`, `downloading`, `ready`, `deferred`, `installing`,
`verifying`, `error`) with download progress and every refusal's named code.

Restarting is guarded by the native coordinator: the controller calls
`prepareUpdate(AppUpdate.version)` — the version is the update identity, NSH's `AppUpdate` names
no build — and `beginInstall()` immediately before `installAndRestart`. A `deferred` answer keeps
the downloaded update and tells the user active Hub work must finish; a `deferred`, expired or
refused preparation never installs. A tray or panel check while a step runs does nothing, so an
in-flight operation keeps owning the state and its native attempt. An `installAndRestart` failure
preserves the install error and calls `cancelUpdate()`; a refused or rejected withdrawal stays
visible with a 重试撤回 action that returns to the retained update. Every native answer is parsed
and validated at the controller boundary; malformed JSON or a wrong shape is a named error, never
an unhandled throw.

After the app mounts, the shell settles the attempt with `completeUpdate()` (the health file that
keeps the rollback helper from restoring the backup is written only by the version the attempt
installed), retryable from the panel as 重试完成更新 when it refuses or an ancillary read fails —
settlement is attempted even then and runs on its own lifecycle, so an overlapping check can never
suppress its error. A settlement that refuses the running version (`PENDING_TARGET_MISMATCH`) is an
interrupted install instead: the panel offers 重试撤回, and the successful withdrawal refreshes the
report, clears the idle pending snapshot and returns to idle so a fresh check can start. An
attempt outside this bundle's identity (`PENDING_APP_MISMATCH`) or a same-path bundle the attempt
does not describe (`PENDING_BUNDLE_MISMATCH`) is reported but never offers a withdrawal — that
attempt is not this app's to cancel. The initial interrupted state carries no withdrawal-failure
detail (`recoveryCode`/`recoveryReason` stay null); only an actual cancellation refusal or
rejection fills them. Both recovery operations are
single-flight before their first await, so a second press of 重试完成更新 or 重试撤回 while one runs
is ignored instead of running the same native mutation twice. The panel keeps the rollback/trial
report visible after the settle that
reported it: `updateStatus()`'s rolled-back result, with the failed copy's path (`failedCopy`) and
the restore outcome (`restored`, null until a rollback records it); after marker removal the
report carries no version details and the line says so instead of claiming them. The controller
carries focused tests with fake `nsh/updater` and `updater-native` modules (`src/updater.test.ts`).
