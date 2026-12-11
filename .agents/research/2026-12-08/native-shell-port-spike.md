# Native Shell port spike: measured evidence for I-000292

- **Plan:** `34-native-shell-i292-i293`, Tasks 2–4 (issue I-000292)
- **Base:** `7220183d5c1dfe6163d9c76491185c3068b17b4a`; branch `feature/native-shell-i292-i293`
- **Date:** 2026-12-08
- **Spike (disposable, not in Git):** `/tmp/mstar-nsh-spike`; logs in `/tmp/mstar-nsh-spike/evidence/`
- **Companion inventory (committed):** `.agents/research/2026-12-08/native-shell-port-inventory.md`
- **Verdict:** **GO for I-000293.** The four mandatory contracts hold on the real latest-stable runtime — SQLite on a copy of the real schema, an explicit-environment child with a terminated process tree, the TSX/Rust boundary, and a local macOS package. Window capabilities behave as documented. Unmeasured items are listed in §7 and none is a mandatory contract.

## 1. Toolchain: latest stable, recorded, not pinned

| Evidence | Command | Observed |
| --- | --- | --- |
| Latest release at execution time | `curl -fsSL https://api.github.com/repos/longbridge/nsh/releases/latest` | `v0.8.1`, published `2026-12-04T08:59:11Z`, `prerelease=false` |
| Installed CLI | `nsh -V` (re-run for packaging, `evidence/task4-nsh-package.log`) | `nsh 0.8.1 (98b97b1)` |
| Release archive integrity | `shasum -a 256 -c nsh-macos-arm64.tar.gz.sha256` | `OK`, archive `9ecbf28fb7ecca8793c07adda622df5aaed51bf16bdd148c98738750f2f12c55` |
| Installed binary is that release | `shasum -a 256 ~/.nsh/bin/nsh` vs the archive's binary | both `2aeede7be5e19b18e72f0932a13b81a77f526cd6991f16e75dfc0d463cfbb309` |
| Spike source layout | `/tmp/mstar-nsh-spike` | mixed TSX + Rust `ext/spike-native`, `nsh.json` with **no** `"nsh"` version key |
| Host / toolchain | `sw_vers`, `cargo -V`, `rustc -V` | macOS 26.6.2 arm64; cargo 1.102.0; rustc 1.100.0 |

No nightly channel is installed and no version is pinned: `nsh.json` carries no CLI requirement; `nsh.lock` pins only the nshm's crates.

## 2. Inventory (reused unchanged)

`.agents/research/2026-12-08/native-shell-port-inventory.md` (commits `4f0d71a`…`bdc73b7`, reviewed Approved): **994 classified rows over 135 symbol keys in 46 files** — `R` 836 need a Rust nshm, `A` 43 are bounded TSX edits, `D` 38 `Buffer` uses need nothing, `N` 47 name an API without using one, `H` 20 run inside dsh's Node, `X` 10 vanish with the deleted gateway. The Rust half is three crates: `mstar-fs`, `mstar-store`, `mstar-proc`.

The inventory's evidence is reused as-is because **the production source set has not changed**: from the base to the spike's HEAD, `git diff --stat 7220183..HEAD -- packages/hub/src packages/node/src` is empty (145 files), and Tasks 2–4 added no production code. The report's own checker (inventory §13.2) re-derives `OK 994 rows, 0 differences`.

## 3. Runtime spike: claim → command → result → verdict

All probes ran in NSH's background AppKit test host (`nsh test … --target macos`); nothing took keyboard focus.

### 3.1 Window and capability behavior (Task 2)

Timings elided from this listing; the full output is in the log named on its last line.

```console
$ cd /tmp/mstar-nsh-spike && nsh test App.test.tsx --target macos
✓ two windows share one signal without IPC
✓ box-none passes empty-area clicks through to the window below
✓ declared overlay grants are accepted and the overlay never takes focus
✓ explicit quit mode keeps the app running with no windows
✓ granted modules load and the undeclared capability is denied
✓ undeclared overlay and click-through are denied (probe app)
✓ a declared overlay window without the grant fails at first use (probe app)
✓ undeclared application operations are refused (probe app)
✓ 8 tests: 8 passed, 0 failed            → evidence/main-with-denials.log
```

| Claim | Command | Measured result | Verdict |
| --- | --- | --- | --- |
| Two windows share one `signal()` without IPC | suite | pressing an overlay target changed both windows' text (`shared=0 → 1`) | PASS |
| Overlay is transparent and never focused | suite + `sips` + CoreGraphics alpha sample | `screenshot` 960×720 `hasAlpha: yes`; alpha `0.0` in the empty area, `1.0` over the panel; `state()` → `{visible:true, focused:false}` | PASS |
| Click-through (`pointerEvents: "box-none"`) | suite | target under the overlay's empty area was still pressable — selector-directed, not OS-level | PASS (bounded) |
| Declared level / space membership | suite | `aboveDock` + `workspaces: "all"` accepted; NSH exposes no read-back API | **UNVERIFIED** |
| Undeclared overlay is denied at first use | `nsh test probes/no-overlay` | `overlay=ERR_ACCESS_DENIED:windows:spike-overlay clickthrough=ERR_ACCESS_DENIED:windows:spike-clickthrough` | PASS |
| Declared `<Window kind="overlay">` without the grant | `nsh test probes/declared-overlay` | bundle builds, then aborts at load: "error js bundle failed: Error: `&lt;Window&gt;`: a window of kind \`overlay\` is not granted by capabilities.windows (overlays need \`overlay: true\`)" — a hard startup failure, no error code | PASS |
| Undeclared application operations | `nsh test probes/no-application` | `login=ERR_ACCESS_DENIED:application`; `GlobalShortcut.register` still pending after 3 s; `Tray.set`/`quit` no-ops; one refusal warning logged | PASS |
| Granted shortcut registration | suite | `GlobalShortcut.register("mod+alt+f18")` resolved `true` | PASS |
| `node:sqlite` is unresolved | `nsh check` / `nsh build` in `probes/node-sqlite` | `TS2591: Cannot find name 'node:sqlite'` (exit 1); `App.tsx: nsh has no module \`node:sqlite\`` (exit 1) | PASS |
| Dynamic import and standard modules | suite | `import("./probe-dynamic")` and `os`/`path` imports resolved | PASS |
| `application.quitMode: "explicit"` keeps the app alive with no windows | suite | after closing both windows the app still answered (`windowIds() == []`) 300 ms later; quit *state* is unreadable on `--target` | PASS (300 ms only) |
| Accessory activation policy is real | `ps` + `NSRunningApplication` read-back | host ran with `--activation-policy accessory`, `policy=1` | PASS |

### 3.2 Rust nshm contracts (Task 3)

Compressed listing; full output in the three logs named on the right.

```console
$ cargo test --manifest-path ext/spike-native/Cargo.toml
test result: ok. 5 passed; 0 failed                → evidence/task3-cargo-test.log
$ nsh check                                        → ✓ checked / ✓ built   evidence/task3-nsh-check.log
$ nsh test App.test.tsx --target macos
✓ rust nshm: sqlite, explicit-env child, bytes, >8 MiB write, tar.gz
✓ 9 tests: 9 passed, 0 failed                      → evidence/task3-nsh-test-macos.log
```

| Contract | Measured result (asserted in both Rust and TSX) | Verdict |
| --- | --- | --- |
| SQLite on a `.backup` copy of the real schema, WAL, transaction survives reopen | "sqlite: sqlite_version=3.54.1;journal_mode=wal;tables=25;wal_checkpoint=0/0/0;rows_after_reopen=1;payload=persisted" — read back through a new connection | PASS |
| Child with explicit environment, piped stdio, whole tree terminated | "child: marker=explicit-env;home=<unset>;path=/usr/bin:/bin;child=22176;survivors=0;exit=signal: 9 (SIGKILL);stderr=" | PASS |
| Buffer/byte interchange and SHA-256 across TSX↔Rust | "hash=match=true;length=32;hex=ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" | PASS |
| Write > 8 MiB and read back | "large: bytes=9437184;over_8mib=true;size_on_disk=9437184;readback=ok;sha256=ef61a544dc38a8fefe9478a64c1ea6620f46f110c320e31551d8eeecb066f7da" | PASS |
| gunzip/untar a fixture | "tar: files=2;names=hello.txt,sub/nested.txt;sha256=b75b3fd8cde523c14021e32b8a7b7e8f821cff8a9c3c562a2cd49780f2f4b6ce" | PASS |

The user's store was only read by `sqlite3 .backup`; every write went to the disposable copy.

## 4. Package result (this task)

One run, per plan lock (no second package, no cross-platform or old/new comparison):

```console
$ cd /tmp/mstar-nsh-spike && nsh package --target macos
✓ built the Rust crate spike-native (227ms)
warn app id `com.example.mstarnshspike` is a placeholder: give the app an id under a domain you own before releasing it, as apps with one id share their data
✓ built App.tsx (5.9 KB js, 7.8 KB bytecode, 6ms)
✓ built the release runner for macOS (4m 42s, 1 warning: -v shows it)
✓ packaged .nsh/out/mstar-nsh-spike.app (206ms)      exit 0   → evidence/task4-nsh-package.log
```

| Property | Value (2026-12-08 23:19 local / `2026-12-08T15:19:10Z`) |
| --- | --- |
| Bundle path | `/private/tmp/mstar-nsh-spike/.nsh/out/mstar-nsh-spike.app` (`evidence/task4-package-inspect.log`) |
| Architecture | `arm64` — Mach-O thin, the bundle's only executable |
| Size | **35,606,839 bytes** (34 MiB; `du -sk` 34,788 KiB) in 6 files |
| Executable | `Contents/MacOS/mstarnshspike`, 35,594,480 bytes, SHA-256 `6c5b66768e3a439b335957faafe32007ad248780dc40ab3e6198bc35f4a24d08` |
| Bundle content hash | SHA-256 over all 6 files' hashes, sorted: `6550c7519da9923f22f32d3722bf0996ec7e923f23ae99c8960acc30c27187f7` |
| App payload | `Contents/Resources/nsh/bundle.nshc`, 8,036 bytes; `app.json` 146; `capabilities.json` 291 |
| Info.plist | `LSUIElement true`, `LSMinimumSystemVersion 14.0`, `CFBundleIdentifier com.example.mstarnshspike`, version `1.0.0` build `1`, `NSPrincipalClass NSApplication` |
| Signing | ad-hoc (`flags=0x2(adhoc)`, `Signature=adhoc`, no TeamIdentifier); `codesign --verify --deep --strict` exit 0; `spctl` **rejected** (expected for ad-hoc, out of scope) |

Packaged `capabilities.json` verbatim (`evidence/task4-package-scan.log`):

```json
{"network":{"hosts":[],"http":[]},"process":{"execute":[],"exit":false,"env":[]},"fs":{"read":[],"write":[]},"statusBar":false,"clipboard":false,"picker":false,"application":true,"openUrl":false,"windows":{"kinds":["normal","overlay"],"levels":["normal","aboveDock"],"max":2,"overlay":true}}
```

Grant scan:

- **No Node, dsh or hc binary in the bundle.** Every file is either the one Mach-O executable, JSON, `bundle.nshc` bytecode, the plist or `CodeResources`. `find -iname '*node*' -o -iname '*dsh*' -o -iname '*hc*'` matched only `bundle.nshc` (the `*hc*` glob); no `node`/`dsh`/`hc` string appears in `app.json` or `capabilities.json`.
- **No execution, filesystem, network or environment grants.** `process.execute: []`, `process.env: []`, `fs.read/write: []`, `network.hosts/http: []`, `exit: false`.
- The only grants are the ones the spike needs: `application: true` and `windows` (`normal` + `overlay`, `overlay: true`, levels `normal` + `aboveDock`, `max: 2`). `aboveDock`/`overlay` are intended here and are the Task 4 basis for Task 5's manifest, which mounts no overlay.
- The package warns that `com.example.mstarnshspike` is a placeholder id; Task 5 must use a real owned id.

## 5. Unsupported APIs and replacements

Measured confirmations are marked; the rest is quoted from the inventory (§9) and the NSH documentation.

| API | Status | Replacement | Spike confirmation |
| --- | --- | --- | --- |
| `node:sqlite` (`DatabaseSync`) | absent | `mstar-store` (rusqlite) | measured: build-time `nsh has no module 'node:sqlite'` |
| `node:fs` synchronous | absent (only `fs/promises`) | `mstar-fs` | documented |
| `fs/promises.rm`, `realpath`, `chmod`, `link`, `copyFile`, `mkdtemp`, fd I/O | absent from the export list | `mstar-fs` | documented |
| `ws` `WebSocketServer`, `node:http` `createServer` | absent (client only) | deleted transport; Rust WS server only if ever needed | documented |
| `process.execPath` | absent | the owned Node path from I-000294, passed to `mstar-proc` | documented; grant-path question open (§7) |
| `process.pid/argv/exitCode/stdout/stderr/stdin/hrtime/on/kill/cwd` | absent | `mstar-proc` | measured: explicit-env child needed Rust |
| `process.exit` | present, different meaning (closes the app surface, needs a grant) | Rust exit; never on a request path | documented |
| `process.platform` vocabulary | `macos`/`windows`/`linux` | adaptation | documented |
| `process.env` | narrowed to granted names | `capabilities.process.env`; Rust otherwise | measured: the host env was not inherited by the child |
| `node:stream`, `node:readline`, `node:string_decoder`, `node:module.createRequire` | absent | `mstar-proc` capture/line framing, Rust path resolution | documented |
| `node:os.tmpdir/userInfo`, `node:crypto.timingSafeEqual` | absent | `mstar-fs`/Rust | documented |
| `Atomics.wait`/`SharedArrayBuffer` | not part of the surface | blocking sleep in Rust | documented |
| `process.run` 8 MiB/stream, 32 children/VM, 1 MiB pending stdin | bounded | `mstar-proc` keeps the 64 MiB bound | measured: >8 MiB file and stdio capture ran through Rust |
| `Buffer` | present as a global, same API | none needed | measured: byte identity across TSX↔Rust |

## 6. Effort bands and dependency-ordered migration

From the inventory §10; unchanged by the spike.

| Batch | Content | Depends on | Effort |
| --- | --- | --- | --- |
| B0 | NSH scaffold, `nsh.json` capabilities, generated types, `process.platform`/`env` adaptation | — | S |
| B1 | `mstar-fs`: 483 synchronous `fs` rows, 11 promise rows, 3 `rm` rows | B0 | L |
| B2 | `mstar-store`: 11 `DatabaseSync` rows, statement surface, merged file, WAL, migrations | B1 | L |
| B3 | `mstar-proc`: `dsh/process`, `guard`, `installer`, `runner`, `sdk-runner`, `snapshot`, 21 `child_process` rows | B1 | L |
| B4 | Delete the gateway (`server`, `ws`, `token`, `serve`, `dev`, `env-probe`) | B2 | M |
| B5 | Entry points: `exit`/`argv`/signals, `readline`, `string_decoder`, `module` | B3 | M |
| B6 | Node-dependent children (dsh, MCP entry, sign-in, installer probe) on the owned Node | B3 **and I-000294** | L |
| B7 | Cleanup: drop `ws`, `.mjs` helpers, the Windows branch, last `node:*` imports | B1–B6 | S |

## 7. Not measured, disclosed

| Item | Status | Owner |
| --- | --- | --- |
| Above-Dock z-level and all-workspaces membership | Unverified: accepted by config, no read-back API; the CGWindow layer probe (25) is informational only | I-000296 / pet UI work |
| OS-level WindowServer hit-testing through the overlay | Unverified: evidence is selector-directed; the physical-click probe had an unresolved anomaly (2 clicks → +3) | I-000296 |
| Tray menu and tray Quit action on the packaged bundle | Unverified: only `Tray.set` as a no-op when ungranted was observed; no visual/system read-back | Task 7 (production host) |
| Launch-at-login in development | Only the denial was measured (`ERR_ACCESS_DENIED:application`); granted set/read-back was not exercised | Task 7, on explicit owner approval |
| Ten-minute windowless residency | **Not measured by owner direction** (plan lock: no extra spike residency). Only the 300 ms survival after the last window closed | Task 7 on the packaged host |
| Runtime memory footprint (RSS) | Not measured; only package size is recorded | Task 7 |
| Signing/notarization and deployed install | Out of scope; the package is ad-hoc and `spctl`-rejected by design | Release work |
| `process.execute` vs a data-dir Node | Open question from inventory §9; this package grants `process.execute: []` and must stay that way | I-000294 |
| Windows behavior of the supervisor | Untested and unneeded under the macOS-only plan | — |

The recurring `Tokens(Tokens is not supported on this platform and is ignored)` warning is NSH's own; the spike uses no `token()`.

## 8. I-000292 acceptance mapping

| Acceptance item | Evidence | Verdict |
| --- | --- | --- |
| Reviewed inventory of `node:sqlite`, `node:child_process`, `process`, `fs`, `Buffer`, `ws` in `packages/hub` + `packages/node` | `.agents/research/2026-12-08/native-shell-port-inventory.md`, 994 rows / 46 files, checker `OK 994 rows, 0 differences`, reviewed Approved (`task-1-review.md`) | MET |
| Map each to an in-process NSH API or a Rust module | inventory §3–§5 (`mstar-fs`, `mstar-store`, `mstar-proc`, 836 `R` rows) | MET |
| Record the latest stable NSH version used | §1: v0.8.1, `nsh 0.8.1 (98b97b1)`, unpinned | MET |
| Disposable macOS compatibility spike: TS runtime, SQLite, overlay windows, module loading | SQLite: §3.2 PASS on a real-schema copy; TS runtime/modules: §3.1 (`node:sqlite` unresolved, dynamic import works); overlay windows: §3.1 PASS with z-order/Space disclosed | MET |
| Record unsupported APIs, replacements, effort bands, dependency-ordered migration | §5 and §6 | MET |
| No production migration and no old/new comparison | no production file touched (only this report is committed); no size or behavior comparison made | MET |
| Mandatory runtime contracts (the plan's STOP list) | install, SQLite on the existing schema, explicit-env child, local package: all pass | MET |

## 9. STOP outcomes and gate decision

- **No STOP condition was hit.** NSH installed (0.8.1), rusqlite opened the existing schema copy, Rust launched a child with an explicit environment and killed its tree, and `nsh package --target macos` produced a launch-ready bundle.
- **GO for I-000293**, with these carry-forwards: keep `process.execute`/`fs`/`network` grants empty; mount no overlay in this plan (its level/Space behavior is unverified); bound any `GlobalShortcut.register` with a timeout (a denied call stayed pending); a declared window whose grant is missing aborts startup rather than rejecting; treat "not measured" items in §7 as Task 7's, not as assumptions.

## 10. Artifacts

| Path | What |
| --- | --- |
| `/tmp/mstar-nsh-spike/{nsh.json,App.tsx,App.test.tsx,probe-dynamic.ts,tsconfig.json}` | Spike app (console + overlay + Rust contract panel) |
| `/tmp/mstar-nsh-spike/ext/spike-native/**` | Rust nshm and its 5 contract tests |
| `/tmp/mstar-nsh-spike/probes/{no-overlay,declared-overlay,no-application,node-sqlite}` | Capability-denial and module-resolution probes |
| `/tmp/mstar-nsh-spike/evidence/task4-nsh-package.log` | `nsh package --target macos` output, exit 0 |
| `/tmp/mstar-nsh-spike/evidence/task4-package-inspect.log` | Path, arm64, sizes, hashes, tree, Info.plist |
| `/tmp/mstar-nsh-spike/evidence/task4-package-scan.log` | Capabilities, file types, Node/dsh/hc scan, codesign/spctl |
| `/tmp/mstar-nsh-spike/evidence/{main-with-denials,main-denial-red-proof,nsh-test-macos,nsh-version,macos-activation-policy}.log` | Task 2 suite and capability evidence |
| `/tmp/mstar-nsh-spike/evidence/{task3-cargo-test,task3-nsh-check,task3-nsh-test-macos}.log` | Task 3 Rust and integration evidence |
| `/tmp/mstar-nsh-spike/evidence/{probe-no-overlay,probe-declared-overlay,probe-no-application,node-sqlite-probe}.log` | Exact denial and resolution errors |
| `.nsh/out/mstar-nsh-spike.app` (under `/tmp/mstar-nsh-spike`) | The packaged spike bundle (`nsh package`) |
| `.agents/research/2026-12-08/native-shell-port-inventory.md` | Task 1 inventory (committed) |

Only this report is committed. The spike, its logs and the bundle stay in `/tmp` and are reproducible from the commands above.
