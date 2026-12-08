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

## 1. Host under test

| Field | Value |
| --- | --- |
| Build | `cd apps/desktop && nsh package --target macos` |
| Ref | `fc9f8adffecbfa6e927830e962d9526afb921340` |
| Launch | `open -n ".nsh/out/Morning Star Factory.app"` (background host, no foreground activation) |
| Observed stderr | only `WARN nsh_core::platform: macos: Tokens(Tokens is not supported on this platform and is ignored` (`evidence/t7-host-run.log`) |
| Window | 720×560 logical, accessory activation policy, explicit quit mode |

## 2. Visual scenarios

All captures are window-scoped: the console window at 2× (1440×1184 px) or the status-item
menu. No desktop, wallpaper, other windows, credentials or personal data are in frame.

| # | Scenario | Artifact | URL | Outcome |
| --- | --- | --- | --- | --- |
| 1 | Readiness console, light | `t7-console-light.png` | https://github.com/user-attachments/assets/4875bfe3-947e-4699-9723-faf2f9e5d643 | PASS |
| 2 | Readiness console, dark | `t7-console-dark.png` | https://github.com/user-attachments/assets/1c5cdf19-4c24-409f-b31b-b8868aa7562a | PASS |
| 3 | Console reopened after hide | `t7-console-reopened.png` | https://github.com/user-attachments/assets/5be44232-4f7d-4c1b-b111-31327041936c | PASS |
| 4 | Tray menu: Open Console / Quit | `t7-tray-menu.png` | https://github.com/user-attachments/assets/1e5be331-4742-4bb6-9727-bf58b3a00e79 | PASS |
| 5 | Tray open flow (5.8 s) | `t7-tray-open.mov` | https://github.com/user-attachments/assets/0e738964-58fa-44ef-9ba2-e75d45dab653 | PASS |

### 2.1 Console readiness, light

- **Build / ref:** §1 (`fc9f8ad`, packaged host).
- **Command:** launch from §1; system appearance light.
- **Tool:** `computer.win.screenshot()` (window-scoped).
- **Viewport / theme:** 720×560 logical, 2×, light.
- **Expected:** `Host ready` / `主机:NSH 已就绪`, `快捷键 mod+alt+m`, registered shortcut, `开机启动:已关闭`, and every unmigrated runtime slice with its issue and a `Not migrated` marker.
- **Actual:** all of that is rendered; the list is `node-runtime I-000294`, `updater I-000295`, `pet I-000296`, `in-process-bus I-000297`, `terminal-adapter I-000298`, `panic-isolation I-000299`, `mindcore I-000300`, `sign-in I-000301`.
- **Outcome:** PASS; artifact 1.

### 2.2 Console readiness, dark

- **Command / tool / viewport:** as 2.1 with the system appearance dark.
- **Expected / actual:** the same readiness content in the dark theme from `DESIGN.dark.md`; both `隐藏控制台` and `退出` remain visible.
- **Outcome:** PASS; artifact 2.

### 2.3 Console reopened after hide

- **Command:** packaged host; console hidden with `隐藏控制台` (the window close button hides it too, `onClosePress`), then reopened from the tray's `打开控制台`.
- **Expected:** the console reappears with the same readiness state and the process never restarted.
- **Actual:** identical content to 2.2; the same host process served the reopened window.
- **Outcome:** PASS; artifact 3.

### 2.4 Tray menu

- **Tool:** `computer` window capture of the status-item menu (194×138 px).
- **Expected:** `打开控制台`, a separator and `退出`.
- **Actual:** exactly those two items and the separator.
- **Outcome:** PASS; artifact 4.

### 2.5 Tray open flow

- **Tool:** macOS `screencapture` (window region), 1440×1184, 188 frames, 5.8 s.
- **Expected:** the status-item menu opens over the console and the console is brought forward.
- **Actual:** the recording shows the console, the tray menu opened over it at ~4 s and the console focused.
- **Outcome:** PASS; artifact 5.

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

## 4. Residency and Quit

| Observation | Command / evidence | Result |
| --- | --- | --- |
| Launch | `open -n ".nsh/out/Morning Star Factory.app"`; `pgrep -fl MorningStarFactory` | pid 27321 at 2026-12-08T16:54:43Z |
| Last window closed | window close button via accessibility (`button "close"`); `computer.windows()` for the pid | no host window remained from 2026-12-08T16:54:55Z |
| Ten-minute windowless survival | `ps -p 27321 -o pid=,etime=,state=,comm=` at 2026-12-08T17:05:42Z | `27321 11:01 S MorningStarFact` — 10 min 47 s with no window, still running |
| Tray Quit | status-item menu opened through System Events (items `打开控制台`, separator, `退出`); `退出` selected at 2026-12-08T17:05:52Z | process gone within 1 s: `ps -p 27321` empty and `pgrep -fl MorningStarFactory` exit 1 at 2026-12-08T17:05:56Z |

## 5. Start at login

`开机启动:已关闭` is the state the host reads at launch; nothing was toggled. Enabling it
writes a login item for `com.mstar-factory.desktop`, so it stays **pending owner approval at
the point of risk** and is not reported as passed.

## 6. Not covered

Release signing/notarization (the signature is ad-hoc), deployed installation, cross-platform
sizes, a live account, the full pet, and the overlay (declared but not mounted by this host).
