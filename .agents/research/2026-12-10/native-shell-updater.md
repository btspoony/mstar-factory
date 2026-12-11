# Native shell updater: measured evidence for I-000295

- **Plan:** `36-signed-app-updater`, Task 5
- **Branch:** `feature/signed-app-updater`
- **Host:** macOS 26.6.2 (Darwin 25.6.0), arm64; `nsh 0.9.0 (24aaed6)`
- **Package:** `apps/desktop/.nsh/out/Morning Star Factory.app`
- **Date:** 2026-12-10

This record covers the updater's runtime boundary — the release lock an update is one release
of, where an update comes from, what defers it, and how a failed start is undone — plus the
packaged app those claims are measured on. The release pipeline is `docs/release.md`; the
signed manifest, its patch and its signature are proven by
`tests/release/update-manifest.test.ts` and are not repeated here. The coordinator's function
contracts are `apps/desktop/README.md`; this record is what was measured and what is still
unverified.

## 1. Release identity and the version lock

| Source | Value |
| --- | --- |
| `apps/desktop/nsh.json` | `com.mstar-factory.desktop`, `Morning Star Factory`, version `0.1.0`, build `2` |
| `packages/hub/src/release-lock.json` | `appVersion` `0.1.0`, `node` `24.23.0`, `dsh` `0.2.3-alpha.3` |
| `apps/desktop/keys/update.pub` | `cw13PFxDUdTxW2qpJrru/uiBHZ7IpG31eIviI6lIT3A=` (32-byte Ed25519 public key, base64) |
| `Info.plist` (packaged) | `CFBundleShortVersionString` `0.1.0`, `CFBundleVersion` `2`, `LSMinimumSystemVersion` `14.0`, `LSUIElement` `true` |

The release lock is included in the Rust crate at build time (`include_str!`), so the app, the
Hub and the Node/dsh runtimes it installs cannot drift apart without a compile; `releaseLock()`
answers it to TSX and the console shows the locked Node and dsh. The Hub refuses
`VERSION_LOCK_MISMATCH` before it installs or starts dsh when its compiled pins disagree with
the lock, and the shipped launcher refuses before it selects a Node candidate
(`packages/hub/README.md`).

The update identity is the manifest's `version` only. NSH's `AppUpdate` exposes no build number,
so the console calls `prepareUpdate(update.version)` without one, and settlement accepts any
build of that version (`installed()` compares the version, and the build only when the marker
names one). A release that does not raise the semver version is not an update, which is why the
release workflow refuses a tag at or below the previous release.

One value, three files: the tagged workflow also requires `nsh.json` `version` and
`release-lock.json` `appVersion` to equal the tag before it packages anything, so a signed app
cannot publish a release its embedded lock and console do not display.
`tests/release/release-workflow.test.ts` runs that gate on a matching tree and on a stale lock.

`nsh package` writes the same identity into the bundle: `Contents/Resources/nsh/app.json`
carries the id and version, and `Contents/Resources/nsh/assets/nsh-updater.json` carries
`{ id, version, build, name, github, publicKey }`.

## 2. Update source and signature

- Source: GitHub Releases `btspoony/mstar-factory` (`nsh.json` `updater.github`), tags
  `v<semver>`. Each release uploads `<Name>-<version>-macos-<arch>.tar.gz`, the
  `.from-<previous>.patch`, `latest.json` and `latest.json.sig` (`docs/release.md`).
- The client trusts `apps/desktop/nsh.json` `updater.publicKey` — the key compiled into the
  package — and verifies `latest.json` against it. `apps/desktop/keys/update.pub` is the
  committed half of the same pair; the release workflow fails closed when the two disagree, so a
  release cannot be signed with a key clients do not carry.
- The signature is detached and Ed25519 over `nsh-updater-manifest\0` + the manifest bytes
  (NSH's framed context), so a signature cannot be replayed as another signed object of the
  same key. `tests/release/update-manifest.test.ts` also asserts that the unframed bytes do not
  verify.
- NSH's client path reads `https://github.com/<repo>/releases/latest/download/latest.json` with
  its `.sig`, checks the manifest's signature against `nsh.json` `updater.publicKey`
  (`nsh_updater::verify`), requires the update to be newer than the running version, verifies
  each download's size and SHA-256 (`nsh_updater::Download`), and — once unpacked — checks that
  the new bundle holds one runnable app which `codesign` accepts on macOS
  (`nsh-updater-0.9.0` `install.rs`). These are read from the NSH 0.9.0 sources; no test here
  invokes that client path (§9).

### Secret setup

| Secret | Source |
| --- | --- |
| `MSTAR_UPDATE_SECRET` | `.mstar/secrets/update.secret`, the base64 Ed25519 secret matching `keys/update.pub`; created with `nsh keygen`, kept offline, never printed or committed |
| `APPLE_CERTIFICATE_BASE64`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY` | a Developer ID Application certificate and its identity name |
| `APPLE_NOTARY_KEYCHAIN_PROFILE`, or `APPLE_ID` + `APPLE_APP_SPECIFIC_PASSWORD` + `APPLE_TEAM_ID` | one notarization route |

The workflow fails before packaging when a required secret is absent, imports the certificate
into a temporary keychain, and removes the keychain and the key file on every exit. Each secret
is scoped to the steps that use it, and dependencies are installed and the local release tests run
before the certificate import, so no install script or test executes beside an unlocked signing
key or keychain. The local tests never read the real secret: they generate a throwaway key with
`nsh keygen`.

### Key rotation is not supported

The manifest gate and the packaged app use one key. `.github/workflows/release.yml` verifies the
generated manifest against the release's own `nsh.json` `updater.publicKey`, and the package
carries that same key (`assets/nsh-updater.json`). Once the embedded key changes, a manifest
signed with the old key fails the release gate, while a manifest signed with the new key is one
installed clients cannot verify — they trust the key compiled into the build they run. Rotating
the key therefore needs a coordinated migration, designed and proven before the embedded key
changes; this single-key workflow has no path for it. No rotation has been performed or
attempted.

## 3. Patch flow

1. The workflow downloads the previous release's `*-macos-<arch>.tar.gz` of the same
   architecture and runs `nsh update-manifest` with the current archive positionally, the
   previous one through `--previous`, notes through `--notes <file>`, and `--base-url` pinned to
   `releases/download/<tag>` so a later release cannot move an in-flight manifest's URLs.
2. The result is the zstd patch `<current>.from-<old>.patch` plus `latest.json`, whose
   `platforms."macos-<arch>"` entry carries the archive `url`/`sha256`/`size` and `deltas[]` with
   `from`, `base` (the old app's tree digest), `url`, `sha256`, `size` and `result`.
3. The client computes its installed tree digest; when it equals a delta's `base` it downloads
   the patch, and any mismatch or patch failure falls back to the whole archive. Both paths end
   in the same verified whole-app install.
4. The generated manifest is verified against `nsh.json` `updater.publicKey` before the release
   is staged, and the release is only published after every asset is uploaded and checked
   against the draft.
5. Publication is serialized across tags (one `release` concurrency group, `cancel-in-progress:
   false`), and immediately before `latest` moves the publish step lists the published releases
   again and refuses when any of them is not older than this tag. Two tags that pass the version
   gate together therefore cannot move the moving update URL backward. Both that lookup and the
   patch-base predecessor lookup use `--exclude-drafts`: an unpublished draft is not a release,
   so it is neither a patch base nor a blocker for `latest`.

The first release of a version chain legitimately has no patch: with no previous asset there is
no delta, and the manifest installs the whole archive.

## 4. Drain and deferral

The Hub publishes `hub.pid` and `hub.port` under `MSTAR_HUB_STATE_DIR` after its listener binds
(mode `0600`, staged and renamed, the port first). The coordinator reads that pair from the
absolute `MSTAR_HUB_STATE_DIR` the app process was started with, or from `<data dir>/hub-state`
when the variable is unset; an empty or relative value is `HUB_STATE_DIR_INVALID`. Whichever path
is selected must exist and be readable before missing control files can mean "no Hub", and nothing
else decides whether an update may restart the Hub:

| Observation | Answer |
| --- | --- |
| `GET /health` → `{"ok":true}`, then `GET /status` | the Hub's own `active.cells` (queued or landing; a landed `READY` cell is finished), `active.pending` (landings awaiting recovery) and `active.episodes` (queued, running and deferred wakes, human admissions, open resident episodes) |
| any of those counts above zero | `deferred`, code `HUB_ACTIVE_WORK`, and nothing is created — no backup, marker, helper or state directory |
| recorded pid dead, port closed, nothing listening | the Hub is demonstrably gone; the install proceeds without a signal |
| a timeout, a malformed `/status`, a live pid that answers nothing, or a pid that `lsof` does not report on the port | `HUB_CONTROL_UNVERIFIED` — an unverified Hub is never installed over |
| no control pair, and the selected state directory (managed default or configured) is missing, is not a directory or is unreadable | `HUB_STATE_UNVERIFIED` — the Hub's location cannot be inspected, so it is never read as gone; nothing is prepared. The managed default is created by the Hub's first start (I-000301 onboarding) |
| no control pair, and the selected state directory exists and is readable | no Hub is running there; the install proceeds |
| idle, and the recorded pid is the one `lsof` reports on the port | one SIGINT, then wait up to 5 s for the process to exit and the port to close; otherwise `HUB_DRAIN_TIMEOUT` |

An update never force-stops active work: it reports the deferral, keeps the downloaded update,
and the user retries when the Hub is idle. Both the recorded pid and the listening pid must
agree before a signal is sent, so a stale or reused pid never kills an unrelated process.

## 5. Rollback helper and settlement

`prepareUpdate` copies the running `.app` with `ditto` into
`updates/backups/<stamp>-<name>.app`, writes `updates/pending.json` (target, target build,
previous version/build, app path, backup, health path), writes `updates/rollback.sh` and starts
it with `/bin/sh` in a process group of its own, then commits the helper's pid into the marker.
A failure before that commit withdraws everything it wrote, so a failed preparation cannot leave
a false pending update or a stray backup. A `ditto` failure removes the partial destination it
created through the same anchored ownership check settlement uses, reports `BACKUP_FAILED`, and
leaves the previous `updates/rollback.json` as the live outcome. `updates/` and
`updates/backups/` are created `0700`.

The helper supervises two phases (`ext/updater-native/src/rollback.sh`):

1. **Install.** It waits for the bundle's `CFBundleShortVersionString` + `CFBundleVersion` to
   differ from the version the attempt started from. Its 600 s deadline applies only until
   `beginInstall()` writes `updates/install-started.json`, so a slow or delayed install keeps
   its rollback path. If the deadline runs out first it writes `updates/expired.json` and stops,
   and `beginInstall()` then refuses `UPDATE_EXPIRED` instead of installing without a rollback
   path.
2. **Health.** The new app has 60 s to write `updates/health.json`. On timeout the helper copies
   the backup beside the app as `<App>.app.restoring-<epoch>-<pid>`, checks that copy's
   `Info.plist` and version, moves the failed bundle aside as `<App>.app.failed-<stamp>`, switches
   the checked copy in with one rename, removes the marker and writes
   `updates/rollback.json` (`failedCopy`, `restored`, `staging`). A copy or switch that fails
   records `restored: false` and leaves both originals in place. The record escapes one backslash
   per JSON metacharacter (`"` → `\"`, `\` → `\\`), so a path carrying either stays valid JSON for
   `updateStatus()`; `the_rollback_record_escapes_a_quote_and_a_backslash` parses a real record with
   both characters through the same reader.

The app that starts the installed version settles the attempt instead: `completeUpdate()` writes
`updates/health.json` only when the running bundle is exactly the attempt's target
(`PENDING_TARGET_MISMATCH` / `PENDING_APP_MISMATCH` otherwise), waits for the helper to exit, then
removes the attempt's private backup and clear the marker, health, install, cancel and expiry
files. `cancelUpdate()` is the withdrawal for an install that never happened — `installAndRestart`
refused, or the user changed their mind: it writes `updates/cancel.json`, the helper stops, and the
attempt is settled the same way. The running bundle is classified against the marker before any
cancel request, backup or health state is written: the installed target refuses
`PENDING_TARGET_ALREADY_RUNNING`, another app path refuses `PENDING_APP_MISMATCH`, and a same-path
bundle that is neither the target nor the recorded `previousVersion`/`previousBuild` refuses
`PENDING_BUNDLE_MISMATCH`. Only the recorded previous bundle is withdrawable. The same ownership
gate precedes `beginInstall` and the stale-attempt cleanup a new preparation performs: a marker
naming another bundle answers `PENDING_APP_MISMATCH` before the install switch is written or that
attempt's backup is removed. It is also the
recovery for an interrupted install — the app was
quit after `beginInstall()` and before the bundle was replaced, so the previous version starts
again: `completeUpdate()` answers `PENDING_TARGET_MISMATCH`, the console offers 重试撤回 instead of
a settlement that can never succeed, the withdrawal stops the helper that was waiting with no
deadline, refreshes the report and clears the settled pending snapshot. A `PENDING_APP_MISMATCH`
(the attempt belongs to another bundle) or a `PENDING_BUNDLE_MISMATCH` (a same-path bundle the
attempt does not describe) is reported with the settlement recovery and never offers a
withdrawal. That same-bundle path is proven by
`a_relaunched_app_withdraws_an_interrupted_install_and_prepares_again`; the foreign and third-
bundle refusals by `cancellation_refuses_another_app_s_pending_update` and
`cancellation_refuses_a_bundle_neither_the_target_nor_the_previous`.

`updateStatus()` answers `idle`, `pending` or `rolled-back`. After a rollback the marker is gone,
so `target` and `previousVersion` are null and `failedCopy`/`restored` come from
`updates/rollback.json`; the console keeps that report visible after the settle that reported it.
A new attempt archives `updates/rollback.json` into `updates/history/` only once it has committed
(marker written, helper started), so a preparation that fails earlier leaves the last outcome
visible.

## 6. Operator cleanup

| Left behind | Who removes it |
| --- | --- |
| `<App>.app.failed-<stamp>` beside the app | the operator, after diagnosis; the coordinator never deletes it |
| `<App>.app.restoring-*` after a failed restore | the operator; a failed restore records `restored: false` and keeps both originals |
| `updates/rollback.json`, `updates/history/*` | the operator, once the trial is diagnosed |
| `updates/backups/*` of a settled or cancelled attempt | the coordinator, and only a path proven to be its own: a child of `updates/backups`, this module's name, a real directory rather than a link, still resolving inside `updates/backups`, and the same inode it inspected |
| a partially copied `updates/backups/<stamp>-<name>.app` from a failed `ditto` | the coordinator, immediately, through that same anchored check; the failure is still reported as `BACKUP_FAILED` |
| `.nsh-updater-staged-<pid>.<seq>-*`, `.nsh-updater-old-*` from an install that was killed | NSH's next launch (`remove_leftovers`), which removes only stages whose owning process has exited |

Nothing else is deleted recursively. The app bundle's place is the only path the install swaps,
and the update state lives outside the bundle under
`~/Library/Application Support/com.mstar-factory.desktop/`.

## 7. The packaged app (measured)

`cd apps/desktop && nsh package --target macos` on this host printed:

```
✓ built the Rust crate updater-native (750ms)
✓ built App.tsx (19.8 KB js, 20.7 KB bytecode, 16ms)
✓ built the release runner for macOS (3m 28s, 1 warning: -v shows it)
✓ update archive .nsh/out/Morning-Star-Factory-0.1.0-macos-aarch64.tar.gz
✓ packaged .nsh/out/Morning Star Factory.app (1.0s)
```

The release runner is the NSH macOS host built around this app's bytecode and nshm: a cold
`nsh package` builds it (3m 28s above, LTO fat) and a later run reuses it in seconds. The local
archive is produced by the same command; the release workflow signs, notarizes and staples the
app and then builds a different archive from that stapled bundle (§3, `docs/release.md`).

### Measured by hand, once

These rows are this host's one-off command log on the local `0.1.0` build. No test repeats them.

| Check | Command | Result |
| --- | --- | --- |
| Bundle size | `du -sh` | 23 MB |
| Signature | `codesign -dv --verbose=2` | ad-hoc (`flags=0x2(adhoc)`, `TeamIdentifier=not set`), app bundle with a thin arm64 Mach-O |
| Bundle identity and minimum OS | `plutil -p Contents/Info.plist` | `com.mstar-factory.desktop`, `CFBundleShortVersionString` `0.1.0`, `CFBundleVersion` `2`, `LSMinimumSystemVersion` `14.0`, `LSUIElement` true |
| Archive contents | `tar -tzf …tar.gz` | 14 entries, `Morning Star Factory.app/` at the archive root. This is the local ad-hoc archive, not the release upload: `.github/workflows/release.yml` rebuilds its own from the signed, notarized and stapled app, named with `uname -m` (`arm64`, not `aarch64`) |

### Asserted by `tests/e2e/signed-updater.e2e.ts`

The e2e packages the app on macOS and asserts only these. It does not check the bundle's size, its
code signature, the `Info.plist` identity or minimum OS, or the archive's entries.

- The bundle holds exactly the seven expected paths — the executable, `Info.plist`,
  `_CodeSignature/CodeResources`, `app.json`, `capabilities.json`, `assets/nsh-updater.json` and
  `bundle.nshc` — so an added, renamed or removed file fails.
- Exactly one Mach-O, at `Contents/MacOS/MorningStarFactory`, content-checked with `file`.
- The three JSON configs parse, both plists pass `plutil -lint`, and `bundle.nshc` is non-empty;
  no file outside the binary carries an execute bit, and no path segment is named `node`, `dsh`
  or `hc`.
- `app.json`'s version and the release lock's `appVersion` equal `nsh.json`'s version; the packaged
  `assets/nsh-updater.json` equals `nsh.json`'s update source plus `id`, `name` and `build`; the
  committed `keys/update.pub` equals `updater.publicKey`.
- `capabilities.json` equals the unchanged grant set: `application` true with normal/overlay
  windows (`max` 2), empty `network`/`process`/`fs`, and `clipboard`, `picker`, `statusBar`,
  `openUrl` false.
- The local archive `Morning-Star-Factory-<version>-macos-aarch64.tar.gz` exists — its name only.

`.github/workflows/ci.yml`'s `package` job keeps its own narrower assertions for CI (plist keys,
one Mach-O, capabilities) and does not run this file.

## 8. Verification

| Proof | File |
| --- | --- |
| One app's whole update life — an active cell defers, the same Hub drains for a healthy install, and the next install that never starts is restored — against a real Hub child process, real throwaway bundles and the real helper | `ext/updater-native/src/coordinator/tests.rs` (`the_update_lifecycle_defers_drains_settles_and_rolls_back`) |
| Deferral by cells, landings and episodes; the fail-closed Hub association (managed and configured paths); unresponsive and malformed Hubs; drain; delayed install; interrupted-install withdrawal; the three-way bundle identity (target / previous / third) for settlement and withdrawal; foreign-marker refusal; settlement and cancellation; failed copies; failed and unverifiable restores; archived rollback records; off-thread paths | `ext/updater-native/src/coordinator/tests.rs` |
| The producer side of the manifest, patch and signature contract: `nsh update-manifest` output and a `node:crypto` check of the framed signature, not NSH's client verifier | `tests/release/update-manifest.test.ts` |
| The release workflow's gates: version and lock parity, key verification, draft-aware predecessor selection, draft→publish, publication order across tags, fail-closed secret check, and cleanup | `tests/release/release-workflow.test.ts` |
| The packaged app's file set, version, updater config, capabilities and local archive name | `tests/e2e/signed-updater.e2e.ts` |
| The console's states, refusals and recovery over fake `nsh/updater` and `updater-native` modules | `apps/desktop/src/updater.test.ts` |

## 9. Not verified

- No live GitHub Release, no Developer ID signing, no notarization, staple or `spctl`
  assessment. The workflow is statically validated and its gates run under stubs; Apple's verdict
  and a host's Gatekeeper behaviour are operator-only.
- No real HTTPS download of a published `latest.json`, archive or patch, and NSH's client
  verifier was not invoked. Task 4's fixture checks the manifest signature producer-side with
  `node:crypto`; client-side signature, version, size and digest enforcement are unverified here.
- No real install-and-restart of a signed update. The swap is NSH's (`staged` scratch beside the
  app, `codesign` check, renames); this repository never installed its own package.
- The 600 s install window and the 60 s health window are the production constants, but every
  test shortens them (2 s health) and none measured the full wait.
- The lifecycle test uses throwaway bundles with an `Info.plist` version, not signed apps; the
  helper's restore is proven on those bundles. A rollback of a genuinely signed installed app
  was not performed.
- No test launches `hub serve` and the app together: the native fixtures inject the Hub's state
  directory (the managed default or an absolute `MSTAR_HUB_STATE_DIR`), so "the app and the Hub
  resolve one directory" is proven at the path contract, not by two live processes sharing it.
  Until a Hub has started there once, the fail-closed association refuses every update as
  `HUB_STATE_UNVERIFIED`; establishing the managed directory is the I-000301 onboarding's job,
  and no local fixture runs that flow.
- Only an arm64 local package exists here. `x86_64` packages and cross-architecture patches are
  the runner's architecture in CI and were not built.
- The packaged app is ad-hoc signed, so NSH's `codesign` acceptance of a staged update was not
  exercised with a Developer ID identity.
