# Native shell host: measured evidence for I-000293

- **Plan:** `34-native-shell-i292-i293`, Task 7
- **Head:** `fc9f8adffecbfa6e927830e962d9526afb921340` on `feature/native-shell-i292-i293`; Task 7 adds only this document, the desktop README and the package CI inspection
- **Host:** macOS 26.6.2 (25G83), arm64; `nsh 0.8.1 (98b97b1)`
- **Package:** `apps/desktop/.nsh/out/Morning Star Factory.app`
- **Visual carrier:** https://github.com/btspoony/mstar-factory/issues/49
- **Date:** 2026-12-09

The console stills and the tray recording were taken from the package of this head built at
00:37 local; the identity block in §3 was measured on a clean rebuild of the same head
(`nsh package --target macos`, `✓ built App.tsx (6.2 KB js, 7.4 KB bytecode, 5ms)`,
`✓ packaged .nsh/out/Morning Star Factory.app (106ms)`). The source under `apps/desktop`
is identical in both builds.

Verification round fix 1 narrows two claims: the recording does not show the hide→reopen
transition or the `打开控制台` selection, and the per-capture metadata in §2.0 was not
recorded.

## 1. Host under test

| Field | Value |
| --- | --- |
| Build | `cd apps/desktop && nsh package --target macos` |
| Ref | `fc9f8adffecbfa6e927830e962d9526afb921340` |
| Launch | `open -n ".nsh/out/Morning Star Factory.app"` (background host, no foreground activation) |
| Observed stderr | only `WARN nsh_core::platform: macos: Tokens(Tokens is not supported on this platform and is ignored` (`evidence/t7-host-run.log`) |
| Window | 720×560 logical, accessory activation policy, explicit quit mode |

## 2. Visual scenarios

All captures are window-scoped: 1440×1184 px images of the 720×560 console window at 2×,
which includes the title bar/chrome (AX bounds 720×592), or the 194×138 status-item menu.
No desktop, wallpaper, other windows, credentials or personal data are in frame.

| # | Scenario | Artifact | URL | Outcome |
| --- | --- | --- | --- | --- |
| 1 | Readiness console, light | `t7-console-light.png` | https://github.com/user-attachments/assets/4875bfe3-947e-4699-9723-faf2f9e5d643 | PASS |
| 2 | Readiness console, dark | `t7-console-dark.png` | https://github.com/user-attachments/assets/1c5cdf19-4c24-409f-b31b-b8868aa7562a | PASS |
| 3 | Console after-state | `t7-console-reopened.png` | https://github.com/user-attachments/assets/5be44232-4f7d-4c1b-b111-31327041936c | NOT PROVEN (after-state still only) |
| 4 | Tray menu: Open Console / Quit | `t7-tray-menu.png` | https://github.com/user-attachments/assets/1e5be331-4742-4bb6-9727-bf58b3a00e79 | PASS |
| 5 | Tray menu over console (5.8 s) | `t7-tray-open.mov` | https://github.com/user-attachments/assets/0e738964-58fa-44ef-9ba2-e75d45dab653 | NOT PROVEN (menu shown; open selection not shown) |

### 2.0 Capture provenance and gaps

| Field | Recorded | Not recorded |
| --- | --- | --- |
| Artifact times | local mtimes 2026-12-09 00:39–00:47 | per-capture timestamps inside the run |
| Tools | `computer.win.screenshot()` for the console stills and tray menu; macOS `screencapture` 26.6.2 for the video | the exact computer-use host build and `screencapture` binary version |
| Warm-up | — | the known-color warm-up assertion required before each capture session; Screen Recording/TCC reachability is therefore unverified and the stills are treated as visual evidence only |
| Commands | §1 launch | per-capture command lines, theme-switch steps and window coordinates; light/dark is identified from the rendered pixels |
| Viewport | 1440×1184 px including chrome (720×560 content at 2×); tray menu 194×138 px | — |
| Session identity | background host pid 79495 in `evidence/t7-host-run.pid` for the recorded run (process gone) | the pid that served each individual screenshot |

### 2.1 Console readiness, light

- **Build / ref:** §1 (`fc9f8ad`, packaged host).
- **Command:** launch from §1; system appearance light.
- **Tool:** `computer.win.screenshot()` (window-scoped).
- **Viewport / theme:** 720×560 content at 2×; the 1440×1184 image includes the title bar/chrome; light.
- **Expected:** `Host ready` / `主机:NSH 已就绪`, `快捷键 mod+alt+m`, registered shortcut, `开机启动:已关闭`, and every unmigrated runtime slice with its issue and a `Not migrated` marker.
- **Actual:** all of that is rendered; the list is `node-runtime I-000294`, `updater I-000295`, `pet I-000296`, `in-process-bus I-000297`, `terminal-adapter I-000298`, `panic-isolation I-000299`, `mindcore I-000300`, `sign-in I-000301` — the issue list as captured; the in-app owned Node onboarding that `node-runtime` names is owned by I-000301 (see the note below).
- **Outcome:** PASS; artifact 1.

> **Later runtime boundary (plan 35, Task 3).** The capture above predates the owned Node
> runtime. `apps/desktop/src/readiness.ts` now renders `node-runtime` as `Host pending`
> instead of `Not migrated`: the CLI Hub installs and launches its own Node, while the
> in-app installation/onboarding entry — with sign-in — is owned by I-000301. The other seven slices stay
> `Not migrated`, so the console shows seven of those markers plus the one host-pending line.

### 2.2 Console readiness, dark

- **Command / tool / viewport:** as 2.1 with the system appearance dark.
- **Expected / actual:** the same readiness content in the dark theme from `DESIGN.dark.md`; both `隐藏控制台` and `退出` remain visible.
- **Outcome:** PASS; artifact 2.

### 2.3 Console after-state

- **Command / tool:** not recorded per capture; the still is an after-state image of the console (window-scoped `computer.win.screenshot()`).
- **Expected:** after `隐藏控制台` the console reappears from the tray's `打开控制台` with the same readiness state and the process never restarted.
- **Actual:** the still shows the same readiness content as 2.2. It does not show the hide or the reopen action, and a second launch would look identical, so the transition is unproven.
- **Outcome:** NOT PROVEN — evidence only; artifact 3.

### 2.4 Tray menu

- **Tool:** `computer` window capture of the status-item menu (194×138 px).
- **Expected:** `打开控制台`, a separator and `退出`.
- **Actual:** exactly those two items and the separator.
- **Outcome:** PASS; artifact 4.

### 2.5 Tray menu over the console

- **Tool:** macOS `screencapture` (window region; binary version unrecorded), 1440×1184 including chrome, 188 frames, 5.8 s.
- **Expected:** the status-item menu opens over the console and selecting `打开控制台` brings the console forward.
- **Actual:** frames 0–3 s show the console; the tray menu (`打开控制台`, `退出`) is visible over it at ~4 s. The clip ends at 5.8 s without showing the selection, a hidden→visible transition, or the console focused afterwards.
- **Outcome:** NOT PROVEN for the open flow; the clip proves only that the tray menu renders. Evidence only; artifact 5.

## 3. Packaged identity

Measured with `plutil`, `lipo`, `file`, `shasum -a 256`, `find` and `codesign` on the rebuilt `.app`.

| Field | Measured |
| --- | --- |
| Path | `apps/desktop/.nsh/out/Morning Star Factory.app` |
| Architecture | `arm64` (thin; `lipo -archs` → `arm64`) |
| Size | 21,292 KiB on disk; 21,787,390 bytes in regular files |
| SHA-256 (bundle executable) | `437446f4351291c81179584249e7ab2bff461b86d6d27c0798fe49c2f26915f0` |
| SHA-256 (bundle manifest) | `458e205c6d5e0f93acbd27c00488d5e81148dfd39dd655695809182fe7b11ae1` — every regular file hashed, the sorted manifest hashed |
| Code signature | ad-hoc (`flags=0x2(adhoc)`, no TeamIdentifier), app bundle with a thin arm64 Mach-O |

`Contents/Info.plist`:

| Key | Value |
| --- | --- |
| `CFBundleIdentifier` | `com.mstar-factory.desktop` |
| `CFBundleExecutable` | `MorningStarFactory` |
| `CFBundleShortVersionString` / `CFBundleVersion` | `0.0.0` / `1` |
| `LSMinimumSystemVersion` | `14.0` |
| `LSUIElement` | `true` |
| `NSPrincipalClass` | `NSApplication` |

Packaged `Contents/Resources/nsh/capabilities.json`:

```json
{"network":{"hosts":[],"http":[]},"process":{"execute":[],"exit":false,"env":[]},"fs":{"read":[],"write":[]},"statusBar":false,"clipboard":false,"picker":false,"application":true,"openUrl":false,"windows":{"kinds":["normal","overlay"],"levels":["normal","aboveDock"],"max":2,"overlay":true}}
```

- The only grants are `application` and normal/overlay windows; filesystem, process, network, clipboard and status-bar access are empty or false. The tray works without `statusBar` because the packaged host uses NSH's own `Tray`.
- Resources are `nsh/app.json`, `nsh/capabilities.json` and `nsh/bundle.nshc`.
- One Mach-O in the bundle: `Contents/MacOS/MorningStarFactory`. `find` for `*node*`, `*dsh*` or `hc` finds nothing, and grep over `Contents/Resources` for `dsh`, `/hc` or `node_modules` finds nothing — no Node runtime, dsh or `hc` payload.

Later boundary (I-000295, 2026-12-10): that capture is the 2026-12-09 build and stays as
measured. The current package declares `0.1.0` build `2`, carries
`Contents/Resources/nsh/assets/nsh-updater.json` (`github` `btspoony/mstar-factory` and the
committed `updater.publicKey`), and `nsh package` also writes the local ad-hoc archive
`Morning-Star-Factory-0.1.0-macos-aarch64.tar.gz` beside it. That archive is not the release
upload: `.github/workflows/release.yml` signs, notarizes and staples the app and then builds its
own archive from the stapled bundle (`uname -m`, so `arm64`). The current bundle, its file set
and the updater's runtime boundary are `.agents/research/2026-12-10/native-shell-updater.md`.

## 4. Residency and Quit

| Observation | Command / evidence | Result |
| --- | --- | --- |
| Launch | `open -n ".nsh/out/Morning Star Factory.app"`; `pgrep -fl MorningStarFactory` | pid 27321 at 2026-12-08T16:54:43Z |
| Last window closed | window close button via accessibility (`button "close"`); `computer.windows()` for the pid | no host window remained from 2026-12-08T16:54:55Z |
| Ten-minute windowless survival | `ps -p 27321 -o pid=,etime=,state=,comm=` at 2026-12-08T17:05:42Z | `27321 11:01 S MorningStarFact` — 10 min 47 s with no window, still running |
| Tray Quit | status-item menu opened through System Events (items `打开控制台`, separator, `退出`); `退出` selected at 2026-12-08T17:05:52Z | process gone at the 17:05:56Z check — ≤4 s after the selection: `ps -p 27321` empty and `pgrep -fl MorningStarFactory` exit 1 |

## 5. Start at login

`开机启动:已关闭` is the state the host reads at launch; nothing was toggled. Enabling it
writes a login item for `com.mstar-factory.desktop`, so it stays **pending owner approval at
the point of risk** and is not reported as passed.

## 6. Not covered

Release signing/notarization (the signature is ad-hoc), deployed installation, cross-platform
sizes, a live account, the full pet, and the overlay (declared but not mounted by this host).
