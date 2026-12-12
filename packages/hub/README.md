# @mstar-factory/hub

The local Hub process. This package also carries the pinned dsh composition guard and its operator
command.

## Release lock and Hub control metadata

`src/release-lock.json` is the single app-level version lock: the app version, the owned Node build
and the `dsh` release, each an exact version, plus the Node range that release accepts. It is the
only handwritten copy of any of them; the guard, the desktop probe, the console's compatibility
verdict and the generated plugin manifest read it. The document's shape, not a version, is what this
page can show:

```json
{ "appVersion": "<app>", "node": "<owned node build>", "dsh": "<locked dsh release>", "nodeRange": "^(>= alternatives)" }
```

- `src/release-lock.ts` parses it once and exports the frozen `APP_RELEASE_LOCK`. A missing,
  malformed, non-exact or unknown key fails closed as `RELEASE_LOCK_INVALID`.
- `DSH_PIN.version` and `DSH_PIN.nodeRange` (`src/dsh/pin.ts`) are both read from this lock, so a
  re-pin moves the guard, the console and the launcher together. The detailed manifests keep their
  own evidence: `src/node-runtime-release.txt`
  holds the Node archives and digests, and `src/dsh/snapshots/` holds the pinned composition.
- The shipped launcher (`bin/hub`) makes the same check before it selects or downloads anything:
  `src/release-lock.json` is decoded as JSON by the system Perl in the tool environment and must be
  one object whose keys are `appVersion`, `node` and `dsh`, each an exact version, plus
  `nodeRange`, a `^x.y.z` / `>=x.y.z` alternative list; anything else exits
  `RELEASE_LOCK_INVALID`, and a `node` value the manifest does not pin exits
  `VERSION_LOCK_MISMATCH`. Both `hub serve` and `hub runtime install` therefore refuse before a Node
  candidate runs or an archive is fetched. `serveMain` repeats the Node check against the compiled
  `NODE_RUNTIME_PIN.version` before the Node/dsh install, the managed home and the listener, so a
  build compiled with a disagreeing Node pin also refuses. dsh has no compiled pin of its own —
  `DSH_PIN.version` is read from this same lock, so comparing the two would be a self-comparison —
  and its generation is checked only against the four independent snapshot pins (`$snapshot.pin` in
  `headless.json`, `sdk.json`, `console.json` and the top-level `pin` in `sdk-closure.json`): a
  generation that does not equal the lock's `dsh` is refused before the installer replaces a working
  dsh; `SnapshotPin` input is injectable through `ServeOptions`. `src/release-lock.test.ts`
  asserts the lock agrees with the desktop manifest, the Node manifest and the snapshot pins, and
  `src/launcher.test.ts`
  proves that a mismatched, malformed, incomplete or stale lock executes no candidate and starts no
  download.
- One live Hub owns a state directory's control metadata through `hub.control.lock`, created
  exclusively with the serving pid and a random owner token (`0600`). A second live Hub refuses with
  `HUB_METADATA_BUSY`; a lock whose pid is gone is reclaimed only while the opened inode still
  matches, so a replacement is never deleted. After the listener binds and the token is published,
  the Hub writes `hub.pid` and `hub.port` under the host-supplied state directory (staged and renamed, mode
  `0600`, the port first, so a reader sees the previous file or the new one and a pid never names a
  Hub whose port is unreadable). A failed publication stops the start (`HUB_METADATA_UNWRITABLE`)
  instead of serving unannounced. `stop()` removes both files only while they still name this server,
  then removes the lock only while its token matches. A state directory that is a symbolic link or
  not a real directory is refused with `HUB_STATE_DIR_UNSAFE` in both development and production,
  before `mkdir`/`chmod`, the lease, the bind or any control-file write. The desktop app's native
  coordinator reads that pair to decide whether an update may restart the Hub: an active cell, a
  pending landing or episode-service work defers it, and it is signalled only while the recorded pid
  is the process holding the port (`.agents/research/2026-12-10/native-shell-updater.md`).
- Re-pinning means editing `src/release-lock.json` and the detailed manifests it must agree with. An
  unchanged lock leaves the installed runtimes untouched — the dsh installer probes the published
  `runtime/` and reports `satisfied`. A new dsh version reinstalls through the application-owned
  installer, which publishes `runtime/` alone and so preserves `.credentials.yaml` and `profiles/`
  byte for byte.

## Owned Node runtime

The Hub runs on one exact Node build it installs itself: `24.23.0`, one official archive per
committed `platform-arch` with its SHA-256. No ambient or `PATH`-resolved `node` is ever a
candidate; `serveMain` installs or verifies this build before any dsh work, and every npm CLI,
install probe, guard, headless runner, SDK resident and console materializer receives its absolute
path. The package bins (`hub` and `mstar-hub`) both point at the POSIX launcher `bin/hub`, which
selects or bootstraps that build before any JavaScript of this package runs.

```sh
hub --help                      # the usage text, printed without Node and without a state dir
hub runtime install [--json]    # install or verify the exact build
hub serve                       # install/verify, then run the full startup
```

- Every command except `--help` needs an absolute `MSTAR_HUB_STATE_DIR` before anything else: it
  names both the owned runtime (`<state>/runtime`) and the Hub's own state. There is no default and
  no cwd-relative guess.
- `serveMain` reads no directory from the environment. The standalone `hub serve` boundary resolves
  `MSTAR_HUB_STATE_DIR`, `MSTAR_DSH_HOME` and `MSTAR_LOCK_DIR` once and passes explicit
  `stateDir`, `dshHome` and `lockDir` values; a production start requires all three. A host such as
  the desktop app passes the subpaths of the NSH app-data resolver instead (`hub-state/`,
  `runtime/dsh/`, `locks/`). The shared lock root is bound explicitly before the first snapshot
  lock; there is no `~/.cache/mstar` or account-home fallback.
- The managed dsh home is prepared by the owned-Node boundary
  (`src/runtime/managed-home-node.ts`): the descriptor-bound ownership proof runs in a child of this
  process and the caller receives JSON facts (`path`, `dev`, `ino`, `ownership`, `cleanup`). The
  caller never re-opens the descriptor; `ManagedHome.verify()` re-checks the canonical path, and the
  dsh supervisor that launches the child owns the home for the session.
- The snapshot generation lock is a directory (`dsh-snapshots-<key>.lock.d`) created with `mkdir`
  and carrying an `owner.json`; release reads the owner record and removes the directory. It needs no
  descriptor and never inspects, deletes or replaces a lock it does not own.
- The launcher reads the same committed release manifest as the TypeScript installer,
  `src/node-runtime-release.txt` (one `version` line, one `<target> <sha256>` archive line and one
  `<target>.node <sha256>` interpreter line per target), so the launcher and `NODE_RUNTIME_PIN`
  cannot pin different builds.
- The launcher's environment boundary is an **allowlist**, not a blacklist. Before the first
  external command it fixes `PATH=/usr/bin:/bin`, `HOME`, `TMPDIR` and `LC_ALL=C`, switches
  allexport off (`set +a`), reads `export -p` back through a here-document — no pipeline, so the
  `unset` runs in the launcher shell — and unsets every exported name outside: the four fixed values,
  `PWD`, `MSTAR_HUB_STATE_DIR`, the optional `MSTAR_DSH_HOME`/`MSTAR_HUB_PORT`/`MSTAR_LOCK_DIR`, the
  proxy variables (`http_proxy`, `https_proxy`, `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`,
  `all_proxy`, `NO_PROXY`, `no_proxy`) and the CA variables (`SSL_CERT_FILE`, `CURL_CA_BUNDLE`,
  `NODE_EXTRA_CA_CERTS`). The parser reads every listing form — `export NAME=…`,
  `readonly NAME=…`, and Bash's `declare -<flags> NAME=…` including `-rx` and `-ar` — and only a
  plain identifier is ever unset. That clears present and future loader/tool controls —
  `LD_PROFILE`, `LD_AUDIT`, `LD_PRELOAD`, `TAR_OPTIONS`, interpreter hooks — before `/usr/bin/env`
  or curl starts, including controls this script has never heard of. It **fails closed**: a name
  outside the allowlist that the shell holds read-only (Bash marks an inherited `SHELLOPTS` or any
  `readonly` export `declare -rx`) is refused by name with `HUB_ENV_UNSET_FAILED: <name>` and the
  launcher exits before starting any child — the `readonly -p` listing is checked first because
  some shells abort the whole script on an attempted `unset` of a read-only name — and a name the
  `unset` itself rejects is refused the same way. The explicit list
  (`LD_PROFILE`, `LD_AUDIT`, `LD_PRELOAD`, `LD_LIBRARY_PATH`, `NODE_OPTIONS`, `NODE_PATH`,
  `PERL5OPT`, `PERL5LIB`, `DYLD_INSERT_LIBRARIES`, `DYLD_LIBRARY_PATH`, `BASH_ENV`, `ENV`,
  `CDPATH`) is the readable statement of the same boundary and names `LD_PROFILE`/`LD_AUDIT` because
  the loader acts on the tool process itself. Behind it, defense in depth: every tool starts through
  `tool` — `/usr/bin/env -i` carrying only `PATH`, `HOME` and `TMPDIR` — and the owned Node starts
  through `run_cli`, which passes only `PATH`, `HOME`, `TMPDIR`, `MSTAR_HUB_STATE_DIR` and the
  optional Hub settings, then execs `src/cli.ts` with the caller's argv. `/usr/bin/curl` is the one
  transport command, started with `-q` so a caller's `~/.curlrc` cannot affect it, and it keeps the
  caller's proxy and CA variables. The guarantee is about the children the launcher starts, not about
  sanitizing the loader of the shell that already runs. The download goes to
  `https://nodejs.org/dist/v24.23.0/...` into a work directory the downloader knows; the launcher
  copies that file once into a private spool directory created only after the download, and seals
  the copy read-only (`0400`, plus `chflags uchg` on macOS, where a failure to set the flag refuses
  the run).
- The download is never what runs: the launcher opens the **sealed copy** once and works from that
  single descriptor — hashes it, compares the digest, rewinds, lists the archive, rewinds again and
  extracts with the system `tar`. Verification comes **first**; nothing is listed, extracted or
  executed before the archive digest matches, and after extraction the temporary `bin/node` must
  hash to the committed `<target>.node` digest before `--version` or `bootstrap-install.ts` runs.
  Extraction happens in a third, empty `mktemp -d` root created after the download, so an entry that
  already exists in the download directory — even one shaped like an archive path — is never
  overwritten by extraction and is reported as `recovery:` instead. The install then runs through
  `src/runtime/bootstrap-install.ts` with `reuse: false` — a selection the launcher already rejected
  is never probed or reused — which re-verifies and streams that same sealed copy and reports the
  one canonical executable path. The launcher validates that path as absolute under the anchored
  `<state>/runtime/releases/`, requires a regular executable, and execs **that** path on
  `src/cli.ts`; the public `runtime/node` link is only the selection source and is never executed
  after a bootstrap.
- What this bootstrap holds: fixed system tools, the official archive digest before extraction, the
  committed interpreter digest before any execution, and the installer's own re-verification before
  it publishes. An arbitrary same-UID process that can already write this checkout or the state
  directory is **outside** that boundary — it can change the launcher, the manifest or the state it
  owns. The `0700` spool, the `0400` copy and the macOS user-immutable flag reduce accidental
  damage; they are not a security boundary against the same user, and this README does not claim
  otherwise.
- The launcher never deletes recursively, and it settles by identity, not by name. Each of its
  three directories — the download work directory, the sealed spool and the extraction root — is
  settled only while it is still the directory that run created (inode and parent re-checked, and
  the extraction root must still have been empty before tar). The download, the sealed copy and
  every bookkeeping file are created exclusively (noclobber) and recorded with their inode when
  created; no bookkeeping name is ever truncated or unlinked without that identity, and the
  bookkeeping lives in the post-download spool, never in the directory the downloader knows.
  Immediately after extraction the launcher records the inode of every extracted entry; at
  settlement an entry is removed (`rm -f`/`rmdir`, files and links first, directories deepest first)
  only while its current inode and path are still the recorded ones. A replaced, added or otherwise
  unproven entry stays where it is and is reported as `recovery:` for the operator, and no state,
  release or recovery entry is ever touched.
- Layout under `MSTAR_HUB_STATE_DIR`: `runtime/releases/<version>-<archive sha256>/` holds one
  complete extracted archive, `runtime/node` is the owned symlink switched in one rename, and the
  marker `.mstar-node-runtime.json` records the version, target, archive digest and interpreter
  digest.
- Verification is by content, not by name: the marker must match the pin and record the committed
  `<target>.node` interpreter digest, the interpreter must be the regular file whose digest the
  marker recorded, and `--version` must print exactly `v24.23.0`. A freshly staged `bin/node` whose
  digest is not the committed one is refused as `NODE_RUNTIME_EXECUTABLE_MISMATCH` before it is
  executed, so an accepted archive cannot supply another interpreter. A verified selection reports
  `satisfied` without downloading again; a changed, corrupt or
  unselected release is rebuilt from the same archive under a free name, and an already published
  tree is never removed or reused as someone else's. Only the release the public link selects is
  ever probed or hashed.
- The state path is normalized before any filesystem check: `MSTAR_HUB_STATE_DIR` must be absolute,
  trailing separators are stripped, and the filesystem root or any `/./` or `/../` segment is
  refused rather than resolved through a link. A state directory that is itself a symbolic link is
  then refused with `NODE_RUNTIME_PATH_UNSAFE` — before any selection is read or an archive is
  requested — instead of silently bootstrapping into whatever the link points at on every
  invocation; an ancestor may still be a link, and the run binds to `pwd -P`. The TypeScript
  installer remains the authoritative anchored check; the shell normalization only decides what the
  shell reads.
- The launcher repeats those checks before it executes a selection at all: `<state>`, `runtime` and
  `releases` must be this user's own `0700` directories, the release and its `bin`/`lib` chain must
  be real directories of this user, `runtime/node` must name exactly
  `releases/<version>-<archive sha256>` or one `-g<digits>` generation of it, nothing from the
  releases directory to `bin/node` or the bundled npm CLI may be a symbolic link, the marker must be
  the installer's own record for that pin, target and archive digest, its interpreter digest must be
  the committed `<target>.node` one, the interpreter must be a regular executable of this user whose
  SHA-256 matches the marker, and `bin/node --version` must print the pin. A selection that fails any check is repaired from the verified archive instead of
  being executed to find out what it is, and a repaired `-gN` generation is itself reused on the
  next start.
- The install lease is one fixed loopback port for the whole **network namespace**, not per OS user
  (`NODE_RUNTIME_LEASE_PORT`): a concurrent install, a different user's install, or any other
  listener on that port refuses with `NODE_RUNTIME_BUSY` instead of racing. Different state
  directories are deliberately not independent, so wait for the other install, or, when an
  unrelated process owns the port, identify it yourself — the refusal never guesses or terminates a
  holder. e2e files therefore run serially.
- A checksum mismatch is refused by name and no candidate byte executes, but the two entry paths
  settle differently. The **shell bootstrap** compares the streamed digest before it extracts or
  runs anything and, on a mismatch, exits before any state directory exists: it removes only the
  archive it downloaded and its own work files (reporting `recovery:` residue for anything it did
  not create), so nothing is extracted and nothing is written under `MSTAR_HUB_STATE_DIR`. The
  **internal installer** (the CLI's own `runtime install`, or the bootstrap's install step) reaches
  the same refusal after it has created its anchored staging tree, so it retains that staged tree
  and reports it as `recovery:` for the operator while removing only the archive file it created.
  Unsupported platform/arch, an extracted interpreter that is not the committed executable, unsafe
  archive entries, an incomplete tree, a wrong `--version` and a failed publication are each a
  named `NODE_RUNTIME_*` refusal.
- Nothing the installer did not create in this run is ever removed. Pre-existing releases, staging
  trees, archives, `node.old-*` directories and `.node-current-*` switch links are preserved and
  listed as `recovery:` residue for the operator to delete after inspection; a failed install
  removes only the regular-file archive it created while its anchors and inode still match.
- Child environments stay restricted: the npm child gets the owned `bin` plus system defaults on
  `PATH`, and a guarded dsh child gets only `PATH=/usr/bin:/bin`, `HOME`, `DSH_HOME`, `TMPDIR` and
  `DSH_TELEMETRY_DISABLED=1`. Provider keys and Hub state paths are never inherited.

`tests/e2e/owned-runtime.e2e.ts` proves the entry and the launch chain in two layers, and
`src/launcher.test.ts` asserts statically that the shipped script pins `PATH=/usr/bin:/bin`, has no
`command -v`, runs only the absolute `/usr/bin/curl`, reads no test archive/URL variable, starts
every external command through the one `tool` wrapper and both interpreter handoffs through
`run_cli`.

- **Shipped package (`packages/hub/bin/hub` directly):** `--help`, the selection admission, the
  startup-control sanitization and the refusals. The test builds an installer-shaped state from the exact local Node distribution — the
  real `bin/node` (asserted to hash to the committed `<target>.node` digest), a contained npm CLI,
  the installer's exact marker with the official archive digest, the public switch, and `0700`
  state/runtime/releases — and runs the shipped launcher on it. A valid selection (canonical and a
  `-gN` generation) reaches the owned interpreter (`hub status` against a dead port reports
  `HUB_UNREACHABLE`) with no archive request. A tampered interpreter, a symlinked interpreter and a
  widened release parent are refused before the stand-in executes, and the launcher's own bootstrap
  is pointed at a dead proxy (`https_proxy`) so it fails as `NODE_RUNTIME_DOWNLOAD_FAILED` without
  any network. The shipped cases also prove that `NODE_OPTIONS=--require <marker>` never loads into
  the owned interpreter, that a trailing-separator spelling of a symlinked state path is normalized
  and refused without executing the selection or touching its referent, and — with a state reached
  through a symlinked ancestor and a status server that accepts but never answers — that the
  process image (`ps -o comm=`) is the canonical release executable, not the admitted spelling.
  Repair from a local archive is **fixture-copy** coverage, below.
- **Fixture package root:** the shipped launcher with exactly two changes — the official download
  **base** points at a loopback HTTP server, and `src/node-runtime-release.txt` names the digests of
  an archive built from an exact `24.23.0` distribution already on the host (`MSTAR_E2E_NODE_DIST`,
  else `~/.nvm/versions/node/v24.23.0`, `/usr/local/n/versions/node/v24.23.0`, or the running
  interpreter's prefix; `bin/node --version` must print `v24.23.0` and npm must be bundled). The
  `/usr/bin/curl` download step is unmodified and the loopback answers it, so the successful install
  and the checksum-mismatch cases exercise the real download path end to end. The same copy covers
  repair: a damaged selection (tampered or symlinked interpreter) is refused and rebuilt from the
  local archive into a new verified generation, the damaged release is preserved and reported as
  `recovery:`, and a repeat run reuses the generation without another download. `PERL5OPT`/
  `PERL5LIB` pointing at a marker module prove the bootstrap's perl runs sanitized, a fixture
  `src/cli.ts` records the handoff's child environment (with `LD_PRELOAD`/`LD_AUDIT`/`LD_PROFILE`
  naming absent paths, `TAR_OPTIONS`, `NODE_OPTIONS`, `PERL5OPT`, `BASH_ENV` and an unrelated value
  exported, the CLI sees only `HOME`, `MSTAR_HUB_STATE_DIR`, `PATH`, `TMPDIR` and the optional Hub
  settings, none of the injected names, with its argv untouched; the loader diagnostic the
  already-started shell prints for an absent preload library is outside the guarantee). On Linux an
  install run with a `--checkpoint-action=exec` in `TAR_OPTIONS` proves the extraction tools never
  see it (bsdtar ignores the variable, so that case is Linux-only); a compiled
  `LD_AUDIT` library that records the name of every audited process proves only the launcher's own
  interpreter is audited, never `env`, a tool or the owned Node; and a
  self-consistent forged selection (marker digest matching its own malicious executable) is
  rejected and rebuilt through `reuse: false` without ever running the stand-in. It also covers an
  extracted interpreter that is not the committed executable, a sealed copy changed after its hash,
  a replaced extracted entry, the settlement of download-directory entries the run never created,
  and a guarded `serve`. `PATH` holds runnable decoy `node`/`dsh` executables first and the
  test asserts they never ran; the only network is the loopback. The SDK turn is a **separate**
  real-subprocess proof through `openSdkSession` — the test admits it directly, not through a
  Hub-owned episode. The CI `e2e` job runs on that exact build and exports `MSTAR_E2E_NODE_DIST`.

## `hub dsh assert`

Proves that one explicit dsh executable matches the factory's pinned composition (the `dsh` version
in `src/release-lock.json`, read as `DSH_PIN.version` in `src/dsh/pin.ts`) for
the `headless`, `sdk` and `console` profiles. For each
requested profile the guard runs `--dump-config` once, normalizes the tree, compares it against
`src/dsh/snapshots/` and applies the boundary rules in `src/dsh/contract.ts`. The two foreman
profiles must also show dsh's four condensation rows closed and a literal
`system-prompt.personaPrefix`, so no foreman session can replace admitted history
(`.agents/adr/proposed/architecture/2026-12-03-foreman-continuous-timeline-and-cache-episodes.md`). A wrong version stops
the guard after `--version`, before any dump. Once the version passes, each requested profile is
dumped and checked independently: a snapshot, boundary or dump failure on one profile is recorded
and the next requested profile still runs, so one report names every failing profile. The guard
never starts a turn. It terminates the process group a stage led and reports `DESCENDANTS_ALIVE`
when that group outlives the stage; a descendant that starts its own session (`setsid`, or a
detached spawn) leaves the group and is not reaped (see [Isolation](#isolation)).

### Usage

```sh
hub dsh assert --executable <path> --dsh-home <path> --node <path> [--profile <id>] [--json]
```

| Flag | Required | Meaning |
|------|----------|---------|
| `--executable <path>` | yes | Absolute path to `<prefix>/node_modules/@deepseek-ai/dsh/lib/bin.js`. A relative path is a usage error. |
| `--dsh-home <path>` | yes | Absolute path to an isolated, already created `DSH_HOME`. A relative path is a usage error. |
| `--node <path>` | yes | Absolute path to the owned Node interpreter; the ambient process is never used. |
| `--profile <id>` | no | One of `headless`, `sdk`, `console`. Omitted runs all three. |
| `--json` | no | Print the `GuardReport` as one JSON object instead of the human table. |

Only the complete exact version output is accepted: the lock's `dsh` string alone passes, while
`<dsh>-evil`, `dsh <dsh>` and `v<dsh>` — with `<dsh>` that same string — fail as a `version`
violation. No flag takes a token, and the Hub's token is not passed to the child through its
environment.

Every string that leaves the guard — the `GuardReport` and both output modes — is shape-redacted:
`sk-` keys, `Bearer` tokens, a 43-character base64url run that is not a hex digest (the Hub token
shape), PEM private-key blocks, and `key: value` / `key=value` pairs whose name is an api-key,
token, secret or password. Each match becomes `[redacted]`. Versions, row ids, snapshot paths, rule
names, exit codes and the guard's own diagnostics match none of the shapes and are preserved
verbatim. The same shapes scan every accepted Phase 0 child text as it arrives (there is no
cumulative cutoff that could skip a later stage) and the evidence, and Phase 0's own diagnostics —
including a refused child version — are redacted before they are written or retained.

Redaction is shape-based, not a confidentiality boundary: a secret matching none of these shapes, a
value split across two fields, or binary output is not caught. An explicitly supplied executable can
still emit sensitive data in a form the shapes do not cover; treat stdout and stderr as sensitive
when that is possible, and do not forward them to shared logs or CI artifacts without checking.

### Isolation

The executable and the home come only from the flags. The guard never resolves `dsh` on `PATH` and
never loads a dsh configuration from the real home.

The real home is the account home, `os.userInfo().homedir`, never the process `HOME`: pointing
`HOME` at another directory does not move the refusal boundary. `--dsh-home` equal to that home,
inside it, equal to canonical `~/.dsh`, or inside canonical `~/.dsh` is refused with
`TARGET_INVALID: FORBIDDEN_DSH_HOME` before any process runs and before anything is copied. Paths
are canonicalized, so a symlink alias of either is refused too.

For the console profile the guard copies the factory-owned fixtures into `<dsh-home>/profiles/`.
Every copy destination — `profiles`, `profiles/factory-console` and
`profiles/factory-console/signin` — must canonicalize to the home or a descendant of it; a symlink
that resolves outside is refused with `TARGET_INVALID: PROFILE_DESTINATION_OUTSIDE_HOME` before any
process runs and before anything is copied, and a destination that exists but cannot resolve is
refused the same way. The approved home's canonical path and device/inode identity are re-checked
before the copy and before the generated write, so a replaced or same-inode-relocated directory is
refused with `TARGET_INVALID: HOME_CHANGED` instead of redirecting the guard-owned copy.

- `--executable`, `--dsh-home` and `--node` must be absolute.
- `--dsh-home` must already exist and be a directory.
- The child environment is the allowlist `PATH=/usr/bin:/bin`, `HOME=<dsh-home>`,
  `DSH_HOME=<dsh-home>`, `TMPDIR`, and `DSH_TELEMETRY_DISABLED=1`; provider keys are never present.

The executed program is not sandboxed: `HOME` and `DSH_HOME` point at `--dsh-home`, but the child
can write anywhere its user can. Guard-owned writes are `--dsh-home`, its console fixtures, and the
shared lock root under the account home — `<account home>/.cache/mstar`, created `0700` when absent,
or an absolute `MSTAR_LOCK_DIR`. That lock root is the one deliberate guard-owned write inside the
real home; it exists so two processes with different `HOME` or `TMPDIR` values meet on one slot.

Every child runs as a supervised process tree under a deadline. On POSIX the child leads its own
process group; the guard signals the group and polls for at most 2 s until only `ESRCH` proves it
gone. On Windows it runs `taskkill /PID <pid> /T /F` under its own 10 s bound. Two limits remain: a
descendant that starts its own session (`setsid`, or a detached spawn) leaves the group and is not
reaped, and on Windows only the leader is verified — no descendant proof is claimed there. A group
that outlives its stage is reported as `DESCENDANTS_ALIVE` beside that stage's result. Phase 0
meters a stage's combined output at byte ingress, before any decoding or line framing, and caps it
at 64 MiB; an overflow terminates the group and reports `BAD_OUTPUT`, and every Phase 0 stage —
including the SDK smoke's early refusals — disposes and verifies its own process group before
returning.

The stored generation is validated before any executable starts. A generation that violates its own
contract fails at step 0b with a `boundary` violation prefixed `BASELINE:`, and zero process calls.

### Exit codes

| Exit | When | Output |
|------|------|--------|
| `0` | Every requested profile passes | Human: `dsh <version> pass <n>/<n> profiles` and one line per profile. JSON: the `GuardReport`. |
| `0` | `--help` as the only argument | The usage text. |
| `1` | Any violation: `version`, `launch`, `snapshot`, `boundary` or `snapshot_pin` | Human: one line per violation naming the kind, profile and path or row. JSON: the `GuardReport` with its `violations`. |
| `2` | Usage error: missing required flag, relative path, unknown profile, unknown flag, repeated flag, positional argument | The usage text with a fixed diagnostic. |

There is no other exit code. The command contacts no Hub.

### Re-pinning the composition (one script, one transaction)

`src/release-lock.json` (`dsh`, `nodeRange` when the floor moves, and `node` when the owned Node
moves) is the only input. The copied console fixture's `engines.dsh` and the Node range check are
derived from the pin at run time; no second copy of either exists.

Prerequisites: `dsh` on `PATH` resolving to the same install as `DSH_PHASE0_EXECUTABLE` (the pre-
and post-run fingerprint compares `readlink -f "$(command -v dsh)"` and `dsh --version`; a changed
install is a stop), Node inside `DSH_PIN.nodeRange`, an evidence directory that is absent, empty or
holds only Phase 0 artifacts (unrelated entries are preserved; an owned name of the wrong type is
refused before anything is touched; the root is normalized once, and a final symlink, a `..`
spelling or an unresolved existing entry is refused; the resolved directory is used for the lock,
preflight, marker and cleanup), and `MSTAR_LOCK_DIR` when the account home must not be written. The prerequisite gate stops a Node or exact-version mismatch before any fixture is
materialized, any profile is dumped or any turn starts.

The pin and the snapshots move together. Re-pin in one change:

1. Edit `src/release-lock.json` (`dsh`, and `nodeRange` when the floor moves).
2. Regenerate and validate. Validate mode runs the Phase 0 must-tests and writes a candidate
   generation — `headless.json`, `sdk.json`, `console.json` and `sdk-closure.json` — plus
   `phase0-report.json` under `DSH_PHASE0_OUT`; it never writes `snapshots/`.

   ```sh
   DSH_PHASE0_EXECUTABLE=<abs>/lib/bin.js \
   DSH_PHASE0_NODE=<abs>/bin/node \
   DSH_PHASE0_OUT=<abs evidence dir> \
     pnpm --filter @mstar-factory/hub exec vite-node --script src/dsh/phase0.ts
   ```

3. Publish. `--publish` accepts only a `go: true` report with an unconsumed candidate, replaces
   `snapshots/` as one directory transaction, and consumes the report and candidate:

   ```sh
   DSH_PHASE0_OUT=<abs evidence dir> \
     pnpm --filter @mstar-factory/hub exec vite-node --script src/dsh/phase0.ts --publish
   ```

4. Commit `snapshots/` only after validation exits `0` **and** publish exits `0`. A consumed pair
   cannot be replayed (`PUBLISH_REFUSED: REPORT_CONSUMED`); a new publish needs a new validate run.

Do not edit `snapshots/` by hand. A stored snapshot whose `$snapshot.pin` differs from
`DSH_PIN.version` is a `SNAPSHOT_PIN_MISMATCH` violation, and an incomplete directory is
`SNAPSHOTS_INCOMPLETE: <names>`.

### Snapshots-directory lock

Every read and every publication of `snapshots/` runs under one exclusive per-slot lock. The path is
derived from the slot, never from the directory's current state or the process environment:

```
<lock root>/dsh-snapshots-<sha256 of "<realpath of the snapshots parent>/snapshots">.lock
```

- The lock root is `MSTAR_LOCK_DIR` when that absolute path is set. Otherwise it is
  `<passwd home>/.cache/mstar`, using `os.userInfo().homedir` — not `HOME` or `TMPDIR`, so processes
  with different values of those variables still meet on one lock. A relative `MSTAR_LOCK_DIR`
  fails closed.
- The parent of `snapshots/` is canonicalized, while the final segment stays the literal
  `snapshots`. One slot therefore serves `snapshots/` when it is absent, a real directory or a
  symlink, and every alias of its parent.
- A parent that cannot be resolved fails closed with
  `SNAPSHOTS_LOCK_PATH_UNRESOLVED: <cause>`, and nothing is touched.
- The lock is created atomically with `wx`. A present lock is never inspected, deleted or replaced
  in-process, and it is released owner-only through the rename-to-releasing sequence below.

`SNAPSHOTS_LOCKED: <lock path>` means another operation — `hub dsh assert`, a Phase 0 validation or
a publication — holds the lock. Wait for it to finish, or recover it by hand:

1. Read the recorded pid from the lock file (`{"purpose": …, "pid": …, "owner": …}`).
2. Confirm that process is gone: `kill -0 <pid>` must report no such process.
3. Remove the lock file by hand, then re-run the command.

Remove a lock by hand only after `kill -0` confirms the holder is dead. The guard removes only the
lock it created and still owns when its operation ends; it never removes another holder's lock, and
it never treats a stale lock as removable in-process. Phase 0's evidence lock shares this root:
`dsh-phase0-<sha256 of the canonical evidence slot>.lock`, where the slot is the evidence path's
nearest existing ancestor canonicalized plus the remaining segments. One physical directory therefore
has one lock through a parent alias, with a trailing slash, before it exists, and across processes
with different `TMPDIR` or `HOME` values; a final symlink is refused rather than resolved. Phase 0
**validation** takes only the evidence lock; the snapshots lock is taken by `--publish` through
`publishSnapshots`.

Both locks release by renaming the lock to `<lock>.releasing.<owner>` (unique per release, so
overlapping releases cannot replace each other), re-reading the owner under that name, and only then
removing it. A foreign owner found there is restored with a no-overwrite link and reported
`NOT_OWNER`; a lock acquired during the release therefore keeps the canonical path. A tombstone left
by a crash never blocks acquisition and is removed by hand.
