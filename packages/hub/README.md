# @mstar-factory/hub

The local Hub process. This package also carries the pinned dsh composition guard and its operator
command.

## `hub dsh assert`

Proves that one explicit dsh executable matches the factory's pinned composition
(`0.2.3-alpha.3`, `src/dsh/pin.ts`) for the `headless`, `sdk` and `console` profiles. For each
requested profile the guard runs `--dump-config` once, normalizes the tree, compares it against
`src/dsh/snapshots/` and applies the boundary rules in `src/dsh/contract.ts`. A wrong version stops
the guard after `--version`, before any dump. Once the version passes, each requested profile is
dumped and checked independently: a snapshot, boundary or dump failure on one profile is recorded
and the next requested profile still runs, so one report names every failing profile. The guard
never starts a turn and leaves no child process behind.

### Usage

```sh
hub dsh assert --executable <path> --dsh-home <path> [--node <path>] [--profile <id>] [--json]
```

| Flag | Required | Meaning |
|------|----------|---------|
| `--executable <path>` | yes | Absolute path to `<prefix>/node_modules/@deepseek-ai/dsh/lib/bin.js`. A relative path is a usage error. |
| `--dsh-home <path>` | yes | Absolute path to an isolated, already created `DSH_HOME`. A relative path is a usage error. |
| `--node <path>` | no | Absolute path to the Node interpreter. Defaults to the interpreter running the command. |
| `--profile <id>` | no | One of `headless`, `sdk`, `console`. Omitted runs all three. |
| `--json` | no | Print the `GuardReport` as one JSON object instead of the human table. |

Only the complete exact version output is accepted: `0.2.3-alpha.3` passes, while
`0.2.3-alpha.3-evil`, `dsh 0.2.3-alpha.3` and `v0.2.3-alpha.3` fail as a `version` violation. No
flag takes a token, and the Hub's token is not passed to the child through its environment.

Output is not a confidentiality boundary, and it is not redacted or checked for the Hub's token or
any other secret. The command prints the version, paths and rows, the child's stderr when a dump
fails, and the snapshot `expected`/`found` values taken from the dump. An explicitly supplied
executable can therefore emit sensitive data — including data it reads itself — into the report, on
stderr, or in its version output. Treat stdout and stderr as sensitive when the executable, its dump
or its errors may carry such data, and do not forward them to shared logs or CI artifacts without
checking.

### Isolation

The executable and the home come only from the flags. The guard never resolves `dsh` on `PATH` and
never loads a dsh configuration from the real home. Guard-owned writes are intended for `--dsh-home`
and its transaction lock under the lock root documented in
[Snapshots-directory lock](#snapshots-directory-lock), normally `<passwd home>/.cache/mstar`, which
includes creating that lock directory recursively.

The guard canonicalizes the home itself, not its existing descendants, and imposes no sandbox on its
own copies. If `<dsh-home>/profiles` is a symlink to a directory outside the home, the
console-fixture copy follows it and writes there.

The executed program is not sandboxed. `HOME` and `DSH_HOME` point at `--dsh-home` and `TMPDIR` is
inherited, but that is not a filesystem boundary: the child can write anywhere its user can,
including through absolute paths, symlink targets, and the lock root.

- `--executable`, `--dsh-home` and `--node` must be absolute.
- `--dsh-home` must already exist and be a directory.
- `--dsh-home` equal to the real home, inside the real home, equal to canonical `~/.dsh`, or inside
  canonical `~/.dsh` is refused with `TARGET_INVALID: FORBIDDEN_DSH_HOME` before any process runs
  and before anything is copied. Paths are canonicalized, so a symlink alias of the real home or of
  `~/.dsh` is refused too.
- The child environment is the allowlist `PATH=/usr/bin:/bin`, `HOME=<dsh-home>`,
  `DSH_HOME=<dsh-home>`, `TMPDIR`, and `DSH_TELEMETRY_DISABLED=1`; provider keys are never present.
- For the console profile the guard copies the factory-owned profile fixtures into
  `<dsh-home>/profiles/` before the dump. The intended location is inside the home; a symlinked
  `profiles` descendant redirects that guard-owned copy, as described above.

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

The pin and the snapshots move together. Re-pin in one change:

1. Edit `src/dsh/pin.ts` (`DSH_PIN.version`).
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
  in-process, and it is released owner-only.

`SNAPSHOTS_LOCKED: <lock path>` means another operation — `hub dsh assert`, a Phase 0 validation or
a publication — holds the lock. Wait for it to finish, or recover it by hand:

1. Read the recorded pid from the lock file (`{"purpose": …, "pid": …, "owner": …}`).
2. Confirm that process is gone: `kill -0 <pid>` must report no such process.
3. Remove the lock file by hand, then re-run the command.

Remove a lock by hand only after `kill -0` confirms the holder is dead. The guard removes only the
lock it created and still owns when its operation ends; it never removes another holder's lock, and
it never treats a stale lock as removable in-process. The Phase 0 validation and publication also
share an evidence-directory lock under the OS temp directory
(`mstar-phase0-<sha256 of the canonical evidence dir>.lock`), so validation and `--publish` exclude
each other.
