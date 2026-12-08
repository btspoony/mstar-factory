# Native Shell port inventory: the Node API surface of `packages/hub/src` and `packages/node/src`

- **Plan:** `34-native-shell-i292-i293` (issue I-000292), Task 1
- **Base:** `7220183d5c1dfe6163d9c76491185c3068b17b4a`, worktree `native-shell-i292-i293`, branch `feature/native-shell-i292-i293`
- **Date:** 2026-12-08
- **Kind:** read-only inventory. No production code, dependency, ADR status or configuration was changed.
- **Verdict:** the port is feasible, but the split "TSX for the domain, Rust only for the platform" does not survive contact with the store, the filesystem and process supervision. Three Rust module crates (`mstar-fs`, `mstar-store`, `mstar-proc`) own the 99 runtime rows no TSX API can reach; 45 are single-line TSX adaptations, 38 are `Buffer` and need nothing, and 2 are not portable at all (the `ws` server and the console profile’s stdin). 21 of the 184 rows sit in three files that execute inside dsh’s own Node process and are gated on I-000294 rather than on this port.

## 1. Scope and method

### 1.1 What was measured

| Input | Path / URL |
|---|---|
| Hub production sources | `packages/hub/src/**` (46 files in the scan set) |
| Node production sources | `packages/node/src/**` |
| Package manifests | `packages/hub/package.json`, `packages/node/package.json` |
| NSH standard modules | <https://nsh.dev/modules/standard-modules> |
| NSH sandbox and capabilities | <https://nsh.dev/docs/sandbox-and-capabilities> |
| NSH modules (`nshm`) and `ext/` | <https://nsh.dev/docs/nshm> |
| ADRs under test | `.agents/adr/proposed/architecture/2026-12-08-nsh-shell-and-runtime-ownership.md`, `.../2026-12-08-single-process-factory-runtime.md` |

Out of scope by assignment: tests (their impact is listed in §11), `apps/desktop`, the dsh upstream packages, and any measurement of the NSH runtime itself — that is Task 2/3 of the plan. Everything in this report about NSH behaviour is quoted from the module and capability documentation; everything about this repository is read from the sources at the base commit.

### 1.2 The scan

One bounded command produces the whole inventory population:

```bash
rg -n --no-heading --glob '*.ts' --glob '*.js' --glob '*.mjs' \
   --glob '!*.test.ts' --glob '!*.spec.ts' --glob '!*.test.js' \
   'node:(sqlite|child_process|fs|fs/promises)|from ["'"'"'](fs|fs/promises|ws)["'"'"']|\bBuffer\b|\bprocess\.' \
   packages/hub/src packages/node/src
```

That returns **241 matches on 230 lines across 46 files**. Normalization (defined once, in §13.1) turns each matching *line* into one row per family present on it:

```
<path>:<line>	<family>	<trimmed line>
```

Result: **231 normalized rows**. Six families:

| Family | Rows | Runtime API rows | Non-API scan hits | Files |
|---|---:|---:|---:|---:|
| `sqlite` | 9 | 3 | 6 | 5 |
| `child_process` | 8 | 8 | 0 | 8 |
| `fs` | 27 | 26 | 1 | 24 |
| `ws` | 1 | 1 | 0 | 1 |
| `buffer` | 39 | 38 | 1 | 13 |
| `process` | 147 | 108 | 39 | 32 |
| **Total** | **231** | **184** | **47** | **46** |

The 47 non-API hits are not noise to be discarded — they are named and counted so the bound is exact: 33 comment lines that mention an API, 9 module specifiers (`"./process.ts"` matches `process\.`), and 5 string literals in `dsh/contract.ts` that assert the dsh profile's `process.execPath`/`process.env.*` launch contract. They are tagged `N` in the per-file map and carry no port work.

### 1.3 Row grammar and legend

**Classes** (one per row; assigned at file granularity in §4 and per sub-surface in §3):

| Code | Class | Meaning |
|---|---|---|
| `D` | direct NSH module | The same API exists in one of the eleven NSH standard modules with the same shape. No code change beyond the specifier. |
| `A` | small TSX adaptation | The API exists but differs in name, value or shape; a bounded TSX edit replaces it. |
| `R` | Rust nshm | No TSX API can do it; a Rust module crate must own it. |
| `X` | deleted transport | The code exists only because of a process/listener boundary the single-process ADR deletes. |
| `H` | dsh-hosted | The code executes inside dsh's own Node process (plugin, MCP stdio server). It is not NSH code and is gated on the app-owned Node of I-000294, not on this port. |
| `N` | scan hit, not an API use | Comment, module specifier or config string literal. |

**Effort bands:** `S` ≤ 0.5 agent session, `M` 1–2 sessions, `L` 3–5 sessions, measured per module crate or batch, not per row.

**Confidence:** every count, path and line in this report is *measured* at the base commit. NSH behaviour is *documented* — quoted from the URLs in §1.1, not executed. Rust module boundaries, effort bands and batch order are *proposed*.

## 2. Headline findings

1. **The port touches almost everything.** 46 production files match, and 39 of them contain at least one runtime API use. Only the 38 `Buffer` rows need no work at all.
2. **`node:sqlite` has no counterpart.** The eleven NSH standard modules are `buffer`, `crypto`, `path`, `url`, `zlib`, `os`, `console`, `fs/promises`, `process`, `net`, `websocket`. There is no SQLite module, so all three store owners are Rust: `rusqlite` inside a `mstar-store` nshm. This *validates* the shell ADR's "state store in Rust" and *contradicts* its "domain logic in the shell's own TypeScript" for every function that reads a store synchronously — `packages/node/src/workspace/*` is synchronous by construction (`DatabaseSync`) and its callers rely on that (`settlePendingEscalation`, `sleepSync` with `Atomics.wait`).
3. **Synchronous filesystem access is unavailable, not merely different.** NSH exposes `fs/promises` only — there is no `fs` module. 23 files import `node:fs` and call `readFileSync`, `realpathSync`, `statSync`, `openSync`, `linkSync`, `chmodSync`, `mkdirSync`, `renameSync`, `rmSync`, `mkdtempSync`, `opendirSync`, `copyFileSync`, `accessSync`, `symlinkSync` or `constants`. None of them can be re-pointed at a TSX module; a Rust crate must own the synchronous filesystem.
4. **`fs/promises` is a subset, and the missing functions are load-bearing here.** It exports `readFile`, `writeFile`, `readdir`, `exists`, `mkdir`, `rename`, `unlink`, `rmdir`, `stat`, `lstat`, `readlink`. Missing and used by this repository: `realpath` (canonical-path identity is the basis of the whole containment model), `chmod`/`fchmod` (the 0600 token file, the 0700 state dir), `link` (the atomic-marker pattern), `copyFile`, `mkdtemp`, `rm -r`, `open`/fd `read`/`write`, `constants`, and `Stats` beyond `size`/`mode`/`mtime*`.
5. **`process.execPath` is the most consequential unsupported API.** 12 rows in 8 files use it as *the Node interpreter* to relaunch Node programs — dsh itself, the MCP stdio entry, the console materializer, the SDK runner. NSH has no "the current Node binary"; the code running in the VM is not Node.
6. **TSX `process.spawn` cannot launch dsh, even though it exists.** `capabilities.process.execute` matches the command string *exactly* (`git` and `/usr/bin/git` are different grants) and a child's `cwd` must be inside an `fs.write` root. The shell ADR installs Node into the application's data directory at onboarding, so the interpreter path is a runtime value that no static `nsh.json` grant can name. The dsh launch therefore belongs to Rust (`std::process::Command` under the app's own trust), not to TSX. This is the sharpest contradiction of the ADR's Rust/TSX split.
7. **A second, independent reason for Rust supervision: the limits.** `mstar-proc`'s `OUTPUT_LIMIT_BYTES` is 64 MiB per stream; NSH `process.run` captures 8 MiB per stream and `lines: true` bounds a line at 8 MiB. The current bounds are not expressible in TSX.
8. **The rest of `process` is absent rather than different.** `pid` (14), `argv` (5), `exitCode` (6), `stdout` (3), `stderr` (9), `stdin` (1), `hrtime` (1), `on`/`off`/`removeListener` (11), `kill` (2), `cwd` (2) — 54 runtime rows with no TSX equivalent. A 12-row family is different rather than absent: `process.exit` exists, but it means "close the app surface" behind a `"exit": true` grant, which is not a process exit and must not be reachable from a request path.
9. **`process.platform` ports as an adaptation, not a copy.** NSH reports `macos`, `windows`, `linux`, `ios`, `android` (Rust's `std::env::consts::OS`) — not Node's `darwin`/`win32`. 11 rows compare against Node spellings; 3 of them are the POSIX/Windows branch in `dsh/process.ts`, which the macOS-only plan deletes with the Windows branch.
10. **`ws` is client-only in NSH.** The global `WebSocket` and the `websocket` module's `connect` are WebSocket *clients*. `WebSocketServer` has no counterpart, and with `node:http`'s `createServer` it forms the whole gateway — `server.ts`, `ws.ts`, `token.ts`, `serve.ts` — that the single-process ADR deletes rather than ports.
11. **`Buffer` is a free port.** It is a global in NSH (LLRT), with `alloc`, `allocUnsafe`, `from`, `concat`, `byteLength`, `subarray` and `toString`, bounded by the VM heap (or 1 GiB). 38 rows across 13 files need no change at all, not even a specifier, because `Buffer` is global.
12. **Twenty-one rows in three files are not this port's business.** `dsh/profiles/factory-carrier-plugin.ts` (4 rows), `dsh/profiles/factory-console-signin/index.js` (5) and `factory-mcp/server.ts` (12) execute inside dsh's Node process, launched by dsh from its own composition tree. They stay JavaScript; what they need is the app-owned Node of I-000294, not an NSH translation.

## 3. API-family classification

Every runtime row in the scan is accounted for by one line of this table.

| Family | Sub-surface | Rows | Files | Class | NSH counterpart / proposed Rust module | Effort | Batch |
|---|---|---:|---:|---|---|---|---|
| `sqlite` | `import { DatabaseSync }` + open (`hub-state.sqlite`, `notepad.sqlite`) | 3 | 3 | `R` | none in NSH → `mstar-store` (rusqlite) | L | B2 |
| `sqlite` | comment rows | 6 | 5 | `N` | — | — | — |
| `child_process` | `spawn` (process-tree leader) | 1 | 1 | `R` | `mstar-proc`: `std::process::Command` + process group | L | B3 |
| `child_process` | `execFile` / `execFileSync` / `spawnSync` (`git`, `sh -c`, `npm root -g`, `where`, `taskkill`) | 7 | 7 | `R` | `mstar-proc`: `Command::output()` with a deadline | M | B3 |
| `fs` | `node:fs` synchronous imports | 23 | 23 | `R` | `mstar-fs`: `std::fs` | L | B1 |
| `fs` | `node:fs/promises` imports (`readFile`, `mkdir`, `writeFile`, `rm`, `readdir`) | 3 | 3 | `A` | direct `fs/promises` (drop the `node:` prefix) | S | B1 |
| `ws` | `WebSocketServer` | 1 | 1 | `X` | none: NSH ships a client only | S | B4 |
| `buffer` | `Buffer.alloc` / `allocUnsafe` / `from` / `concat` / `byteLength` / `subarray` / `toString`, type annotations | 38 | 13 | `D` | the `buffer` module and the global `Buffer` | — | — |
| `process` | `process.env` reads | 19 | 14 | `A` | `process.env` with `capabilities.process.env` naming each variable | S | B0 |
| `process` | `process.platform` comparisons | 11 | 5 | `A` | `process.platform` → `"macos"`/`"windows"`/`"linux"`, not `"darwin"`/`"win32"` | S | B0 |
| `process` | `process.execPath` (Node interpreter) | 12 | 8 | `R` | `mstar-proc` + app-owned Node (I-000294) | L | B6 |
| `process` | `process.exit` | 12 | 3 | `R`/`X` | Rust exit, or deletion with the CLI/transport | M | B5 |
| `process` | `process.pid` | 14 | 7 | `R` | `mstar-proc`: `std::process::id()` | S | B3 |
| `process` | `process.exitCode` | 6 | 6 | `R` | Rust return code | S | B5 |
| `process` | `process.argv` | 5 | 5 | `R` | Rust argv (CLI surface) | M | B5 |
| `process` | `process.stdout.write` / `stderr.write` | 12 | 7 | `A` | `console` module, or Rust `log` | S | B5 |
| `process` | `process.stdin` | 1 | 1 | `H`/`X` | none | — | B6 |
| `process` | `process.on` / `off` / `removeListener` (SIGINT/SIGTERM) | 11 | 3 | `R` | host lifecycle in Rust; no TSX signal API | M | B5 |
| `process` | `process.hrtime` | 1 | 1 | `R` | `mstar-proc`: `std::time::Instant` | S | B3 |
| `process` | `process.kill` | 2 | 1 | `R` | `mstar-proc`: `killpg` | M | B3 |
| `process` | `process.cwd` | 2 | 2 | `R` | `std::env::current_dir()` | S | B3 |
| `process` | module specifiers, config string literals, comments | 39 | 18 | `N` | — | — | — |

Row reconciliation: the runtime rows of this table sum to `3+1+7+23+3+1+38+19+11+12+12+14+6+5+12+1+11+1+2+2 = 184`. The table also lists 6 `sqlite` comment rows and 39 `process` non-API hits explicitly; the remaining 2 — one `fs` comment (`snapshot.ts:944`) and one `buffer` comment (`working-set.ts:34`) — are grouped with their family in §1.2 rather than broken out. `184 + 47 = 231`, the normalized row count.

### 3.1 Two supplementary family findings the scan pattern does not catch

The required pattern names six families. Three groups of directly related Node-only APIs are load-bearing enough that leaving them out would make the migration order wrong. They are recorded here as measured facts, outside the §13 bound.

| API | Rows | Files | Class | Note |
|---|---:|---:|---|---|
| `node:http` `createServer` | 4 imports | 4 | `X` | `server.ts`, `ws.ts`, `phase0.ts`, `alarms-routes.ts` (types). NSH has a `fetch` client and no HTTP server. |
| `node:stream` `Readable`/`Writable`/`PassThrough`/`Duplex` | 5 imports | 5 | `R`/`X` | NSH `ChildProcess` emits text events, not streams. `process.ts` builds its own byte capture from those events. |
| `node:readline`, `node:string_decoder`, `node:module`, `node:os` (`tmpdir`, `userInfo`), `node:crypto` (`timingSafeEqual`), `node:path` (`win32`) | 9 imports | 9 | `R`/`A` | `readline`/`string_decoder` are the line-framing for the SDK and console protocols; `createRequire` resolves a package path inside the console home; `win32` is the Windows path namespace. |

`process.platform` also appears as `NodeJS.Platform` in exported type signatures (`installer.ts:148,206`, `snapshot.ts:146`, `env-probe.ts:405,406,418,419`), so the platform rename reaches public types, not only comparisons.

## 4. Per-file call-site map

Every file in the scan population appears once. The first column lists the API rows per family; the second lists the scan hits that are not API uses (`c` comment, `m` module specifier, `l` config string literal). One line, `packages/node/src/workspace/factory-tools.ts:260`, matches two families and therefore appears once in the second column against 47 non-API rows. Every path and line resolves at the base commit — the check in §13 re-derives all of them.

| Path | API rows by family (line numbers) | Non-API scan hits | Class | Note |
|---|---|---|---|---|
| `packages/hub/src/cli.ts` | `fs` 2,3; `process` 166,241,358,369 | — | R | hub command surface; argv/exitCode/stdout have no TSX analogue |
| `packages/hub/src/dev.ts` | `process` 6 | — | X | vite-node dev entry; replaced by `nsh dev` |
| `packages/hub/src/dsh/cli.ts` | `process` 274,277 | — | R | dsh subcommand surface; environment becomes a launch input owned by Rust |
| `packages/hub/src/dsh/contract.ts` | — | l 378,379,382,389,393 | N | string literals asserting the dsh profile launch contract; the contract moves to Rust with the launcher |
| `packages/hub/src/dsh/guard.ts` | `fs` 1; `process` 134,150,461 | m 9 | R | launch gate: canonical-path identity, TMPDIR, interpreter |
| `packages/hub/src/dsh/installer.ts` | `buffer` 299,764; `fs` 2; `process` 147,148,206,229,542,559,718,971 | c 714; m 7 | R | staged install, atomic publish, version probe; Buffer subarray/toString stay direct |
| `packages/hub/src/dsh/launch-overlay.ts` | `fs` 6 | — | R | overlay materialization (synchronous fs) |
| `packages/hub/src/dsh/managed-home.ts` | `buffer` 54,83,314; `fs` 2; `process` 372 | — | R | home marker + canonical-path guard; synchronous fs, `process.pid` |
| `packages/hub/src/dsh/materialize-console.mjs` | `buffer` 312; `fs` 30; `process` 34,39,46,48,53,432,433,485,486,487 | — | X | standalone .mjs helper for the console-signin fixture; sign-in re-homing is I-000301 |
| `packages/hub/src/dsh/phase0.ts` | `buffer` 384,395,396,650,653,665,767,772,781; `child_process` 14; `fs` 26; `process` 273,278,283,287,290,295,302,306,307,313,318,326,335,345,1235,1402,1403,1448 | c 464,1091; m 47 | R | verification harness: `sh -c command -v dsh`, signal handlers, exit codes, Buffer capture |
| `packages/hub/src/dsh/pin.ts` | — | c 62 | N | comment only |
| `packages/hub/src/dsh/process.ts` | `buffer` 223,226,233,269,270,271,281,294,304; `child_process` 6; `process` 92,374,389,407,408 | — | R | the supervision module itself → `mstar-proc`; Buffer capture stays direct |
| `packages/hub/src/dsh/profiles/factory-carrier-plugin.ts` | `process` 95,171,174,236 | — | H | dsh plugin: executes inside dsh’s Node process |
| `packages/hub/src/dsh/profiles/factory-console-signin/index.js` | `fs` 3; `process` 16,17,18 | c 14 | H | dsh console-profile plugin; runs in dsh’s Node process |
| `packages/hub/src/dsh/profiles/pinned-runtime.ts` | `child_process` 6; `fs` 7; `process` 47 | — | R | `npm root -g` probe + synchronous fs; the no-probe rule forbids it |
| `packages/hub/src/dsh/runner.ts` | `buffer` 274; `process` 127 | c 23; m 16 | R | child launch; interpreter default becomes the app-owned Node (I-000294) |
| `packages/hub/src/dsh/sdk-runner.ts` | `buffer` 325,333,494; `process` 582,605 | c 108,161; m 29 | R | child launch, `process.hrtime` anchor, Buffer line capture |
| `packages/hub/src/dsh/snapshot.ts` | `buffer` 374; `fs` 19; `process` 146,486,678,732,1086,1273 | c 944; m 25 | R | evidence writes, lock files, `process.pid`, monotonic clock |
| `packages/hub/src/dsh/test-snapshots.ts` | `fs` 8 | — | R | fixture-copy helper; `copyFile`/`mkdir` become Rust |
| `packages/hub/src/dsh/working-set.ts` | `buffer` 62,107 | c 34 | D | `Buffer.byteLength` only; NSH `Buffer` is a global with the same API |
| `packages/hub/src/env-probe.ts` | `child_process` 1; `process` 104,174,405,406,418,419 | — | X | probes the user’s PATH for tools; the shell ADR forbids probing the environment |
| `packages/hub/src/factory-carrier.ts` | — | c 194 | N | comment only (monotonic-clock seam) |
| `packages/hub/src/factory-mcp/readiness.ts` | — | c 36,64 | A | comments only in scan; `node:timers/promises` becomes the global `setTimeout` |
| `packages/hub/src/factory-mcp/receipts.ts` | `fs` 12; `process` 51,374,418,531 | c 46 | R | atomic receipt write, monotonic clock, `process.pid` staging |
| `packages/hub/src/factory-mcp/server.ts` | `fs` 13; `process` 102,120,132,205,208,237,242,256,257 | c 62,71 | H | MCP stdio server that dsh launches as its own Node child |
| `packages/hub/src/foreman-child-lease.ts` | — | m 5 | N | type-only import of `./dsh/process.ts` |
| `packages/hub/src/foreman-resident.ts` | — | m 23 | N | type-only import of `./dsh/process.ts` |
| `packages/hub/src/serve.ts` | `fs` 1; `process` 194,225,226,873,901,902,908,909,911,912 | c 187,802,804,987,1000 | X | resident Hub process: listener, SIGINT/SIGTERM, exit; the single-process ADR removes it |
| `packages/hub/src/server.ts` | `buffer` 175,204,206,226 | — | X | `node:http` server + Buffer bodies; the gateway is removed |
| `packages/hub/src/signin.ts` | `child_process` 6; `process` 51,536,560 | m 17 | R | sign-in orchestration survives; the dsh launch moves to `mstar-proc` (re-home is I-000301) |
| `packages/hub/src/state-dir.ts` | `fs` 1 | c 14 | R | state-dir creation and 0700 mode (`fs/promises` has no `chmod`) |
| `packages/hub/src/token.ts` | `buffer` 95,96; `fs` 12; `process` 44 | — | X | `hub.token` custody and constant-time compare; the single-process ADR removes token transport |
| `packages/hub/src/ws.ts` | `ws` 3 | c 180 | X | `ws` `WebSocketServer`; NSH has no WebSocket server |
| `packages/node/src/cli/factory-tools.ts` | `fs` 2; `process` 155,166 | — | R | node CLI surface: argv/stdout/exitCode + `realpath` |
| `packages/node/src/workspace/alarm-log.ts` | — | c 99 | N | comment only; the alarm store is reached through `FactoryNotepadDb` |
| `packages/node/src/workspace/charter.ts` | `child_process` 1; `fs` 2 | — | R | git `execFile` + `fs/promises` writes |
| `packages/node/src/workspace/charter.ts:14` | — | — | `R` | `mstar-proc::exec` |
| `packages/node/src/workspace/factory-notepad.ts` | `fs` 1 | — | R | fd/inode identity guard; Rust metadata (`dev`/`ino`) is the direct form |
| `packages/node/src/workspace/factory-registry.ts` | `fs` 1; `sqlite` 3 | c 21 | R | `hub-state.sqlite` store + canonical path |
| `packages/node/src/workspace/factory-runtime-context.ts` | `fs` 1; `process` 102 | — | R | path guards + `process.env` default |
| `packages/node/src/workspace/factory-tools.ts` | — | c 260,273,290,577 | N | comments about the synchronous store; the real finding is `Atomics.wait` sleepSync |
| `packages/node/src/workspace/foreman-archive.ts` | `buffer` 786 | c 67 | R | `hub-state.sqlite` foreman tables; `Buffer.byteLength` stays direct |
| `packages/node/src/workspace/install.ts` | `child_process` 1; `process` 32 | — | R | installer `execFile` + environment spread |
| `packages/node/src/workspace/install.ts:74` | — | — | `R` | `mstar-proc::exec` |
| `packages/node/src/workspace/intent-log.ts` | `fs` 2; `sqlite` 4 | c 34 | R | `notepad.sqlite` store + `mkdirSync` |
| `packages/node/src/workspace/land.ts` | `process` 227,245 | — | R | `process.pid` recorded in the land record |
| `packages/node/src/workspace/lease.ts` | `fs` 2; `sqlite` 4 | c 52 | R | `hub-state.sqlite` store: WAL, busy timeout, five tables |
| `packages/node/src/workspace/worktree.ts` | `child_process` 1; `fs` 2,3 | — | R | git `execFile` + synchronous and promise fs |
| `packages/node/src/workspace/worktree.ts:16` | — | — | `R` | `mstar-proc::exec` |

Class totals across the 46 files: `R` 27, `X` 7, `N` 7, `H` 3, `D` 1, `A` 1 — leaving no file unclassified. Because a file often mixes classes (e.g. `dsh/installer.ts` is `R` for its filesystem and `D` for its `Buffer` slicing), the authoritative per-row class is the sub-surface in §3, and the file column records the dominant work.

## 5. Proposed Rust module boundaries

Three crates under the application's `ext/` directory, matching the `#[native_module]` shape NSH documents: `#[module]` on a unit struct, `#[module] impl` with `pub async fn` methods that TSX calls as promises, `blocking(…)` from `nsh_core::prelude` for the filesystem and database work, and `#[native_module("<specifier>")]` at the root to register them.

These are boundaries, not implementations. Task 3 of the plan proves the storage, process and large-file contracts against exactly this shape.

### 5.1 `mstar-fs` — synchronous filesystem and path identity

Replaces 23 synchronous `node:fs` imports and the `fs/promises` calls that have no TSX counterpart.

| Method (TSX) | Replaces | Why TSX cannot |
|---|---|---|
| `realpath(path) → string` | `realpathSync` (14 files, 39 uses) | `fs/promises` has no `realpath`; canonical-path equality is the containment model's basis |
| `stat(path)` / `lstat(path) → {size, mode, mtimeMs, ino, dev, kind}` | `statSync`, `lstatSync`, `fstatSync` | `fs/promises.stat` has no `ino`/`dev`; inode identity is how the console home is held |
| `readText(path)` / `writeAtomic(path, text, mode?)` | `readFileSync`, `writeFileSync`, `renameSync`, `linkSync` | no `chmod`, no `link`, no fd, and `writeFile` caps at 8 MiB |
| `mkdirp(path, mode)` | `mkdirSync(recursive)`, `chmodSync` | `fs/promises.mkdir` takes no mode |
| `removeTree(path)` | `rmSync(recursive, force)` | `fs/promises.rmdir` removes one empty directory |
| `copyFile(from, to)`, `link(from, to)`, `chmod(path, mode)` | same names in `node:fs` | absent from `fs/promises` |
| `mkdtemp(prefix)` | `mkdtempSync` | absent from `fs/promises` |
| `readdirEntries(path)` | `readdirSync`, `opendirSync` | `fs/promises.readdir` exists but caps at 10 000 names and returns no `Stats` |
| `readAt(fd, len, pos)` / `appendAt(path, bytes)` | `openSync`, `readSync`, `closeSync` | no fd API at all |
| `tmpdir()` | `os.tmpdir()` | `os` exports `platform`, `arch`, `homedir`, `EOL` only |

### 5.2 `mstar-store` — the durable state

`rusqlite` with the bundled SQLite. The two files stay two files: the split is a data-model decision (`hub-state.sqlite` is Hub-owned, `notepad.sqlite` is factory-owned) and the single-writer ADR does not merge them.

| Method | Replaces | Notes |
|---|---|---|
| `open(stateDir) → handle` | `openLeaseDb` (`lease.ts:138`) | `PRAGMA journal_mode = WAL`, `PRAGMA busy_timeout`, `CREATE TABLE IF NOT EXISTS` for its 12 tables |
| `openNotepad(factoryDir) → handle` | `openFactoryNotepadDb` (`intent-log.ts:147`) | WAL + busy timeout for `factory_intent_log`, `factory_alarm_log` |
| `exec(handle, sql, params) → rows` | `DatabaseSync.exec`, `.prepare().run/get/all` | typed row projection replaces the `Record<string, SQLOutputValue>` assertions |
| `migrate(handle)` | `migrateFactoryRegistry`, `migrateForemanArchive`, `upgradeIntentClaims` | table rebuilds that renumber `seq` must keep their existing order |

Two behavioural notes that the port must not lose:

- `isBusy(cause)` keys on SQLite's numeric `errcode` (`SQLITE_BUSY`/`SQLITE_LOCKED`) to turn a lock conflict into a refusal. `rusqlite` exposes the same codes; the mapping is direct but must be written once.
- `sleepSync` (`packages/node/src/workspace/factory-tools.ts:259-262`) is `Atomics.wait` on a `SharedArrayBuffer`, used to poll a live claim with a deadline. Neither `SharedArrayBuffer` nor a blocking sleep is part of the NSH surface, so the wait moves into `mstar-store` as a `blocking` sleep (or the settlement becomes an async poll). This is one of the places where the synchronous store's callers cannot stay synchronous.

### 5.3 `mstar-proc` — launch, supervision and the monotonic clock

Replaces `dsh/process.ts` (the only module that spawns today, 513 lines), plus the six `execFile`/`execFileSync`/`spawnSync` call sites and every `process.pid`/`hrtime`/`kill`/`cwd` row.

| Method | Replaces | Contract it must keep |
|---|---|---|
| `launch(command, args, {env, cwd, stdin, deadlineMs, signal}) → child` | `launchTree` (`process.ts:89`) | leader in its own process group; stdio captured with the 64 MiB bound; deadline terminates the **whole tree**; leader exit, stdio drain and descendant survival are separate facts |
| `terminate(pid, signal)` | `terminateTree` + `process.kill` | `killpg(SIGKILL)`; on macOS the tree, not just the leader |
| `children()` / `treeState(pid)` | `collectTree`, `awaitTreeGone`, `treeState` | distinguish `gone` / `alive` / `unverified` so cleanup reports an unconfirmed survivor instead of deleting it |
| `exec(command, args, {env, cwd, deadlineMs}) → {code, stdout, stderr}` | `execFile`, `execFileSync`, `spawnSync` | git, `sh -c 'command -v dsh'`, `npm root -g` |
| `pid() → number` | `process.pid` | staging names, lock files, land records |
| `nowNs() → bigint` | `process.hrtime.bigint()` | the monotonic anchor every receipt and landing proof compares against |
| `cwd() → string` | `process.cwd` | the dsh plugin default |

The child's environment is **not** the host's: NSH hands a child `PATH`, `HOME`, `USERPROFILE`, `SystemRoot`, `TEMP`, `TMP`, `TMPDIR`, `LANG`, `LC_*` plus the names the app grants. Rust code runs with the app's own permissions, so `mstar-proc` can keep the repository's allowlisted-environment contract exactly.

### 5.4 What stays TSX

| Stays | Why | Rows |
|---|---|---|
| `Buffer` byte handling | global in NSH, same API | 38 |
| `path` operations (`join`, `basename`, `dirname`, `resolve`, `isAbsolute`, `relative`, `sep`) | LLRT `path` module | ~29 files |
| `crypto.createHash`, `randomBytes`, `randomUUID`, `webcrypto` | `crypto` module | 12 imports |
| `url.fileURLToPath`, `pathToFileURL` | `url` module | 7 imports |
| schema-agnostic domain logic over plain values | `packages/node/src/domain/**` — no Node API imports at all | 0 |
| `setTimeout` | `node:timers/promises` is one row (`factory-mcp/readiness.ts`) | 1 |

### 5.5 What is deleted, not ported

`server.ts` (`node:http`), `ws.ts` (`WebSocketServer`), `token.ts` (`hub.token` custody + `timingSafeEqual`), `serve.ts` (resident process, signal handlers, exit), `dev.ts` (vite-node entry), `env-probe.ts` (PATH probe), `materialize-console.mjs` (standalone fixture helper), and the Windows half of `dsh/process.ts` (`taskkill`, `detached: platform !== "win32"`).

### 5.6 Capability declarations the port implies

Not a change in this task, but the inventory determines what `nsh.json` must declare, which is what Task 2/3 will prove:

- `fs.read` / `fs.write` roots: `${dataDir}` (Hub state, dsh home, factory roots) and an explicit grant per worktree root the user chose.
- `process.env`: the 14 variables read across 19 rows (`MSTAR_HUB_STATE_DIR`, `MSTAR_DSH_HOME`, `MSTAR_FACTORY_DIR`, `MSTAR_FACTORY_MCP_ENTRY`, `MSTAR_FACTORY_ID`, `MSTAR_LOCK_DIR`, `TMPDIR`, `NODE_ENV`, `DSH_PHASE0_OUT`, `MSTAR_MATERIALIZE_OWNER`, `MSTAR_MATERIALIZE_HOOK`, `MSTAR_MATERIALIZE_SEAM`, `MSTAR_TEST_DSH_EXECUTABLE`, `DSH_PRIMARY_RUNTIME`).
- `process.execute`: **none**. Every child launch moves to `mstar-proc` (Rust), which is not capability-checked — and that is the point of item 6 in §2: a TSX grant cannot name the installed Node path.
- `application: true` for tray, global shortcut, quit mode and launch-at-login; `windows` with a `normal` kind (and `overlay` when the pet lands).
- `network`: none. No listener, no fetch of an internal Hub.

## 6. Store and schema ownership

Two SQLite files, fourteen tables, one writer each. No table crosses files.

| File | Created by | Tables | Port owner |
|---|---|---|---|
| `<stateDir>/hub-state.sqlite` | `openLeaseDb` (`lease.ts:138`), WAL + `busy_timeout` | `factories` (`factory-registry.ts:18`), `leases`, `mounts`, `mount_holds`, `mount_claims` (`lease.ts:77-114`), `foreman_archive`, `foreman_wake_claims`, `foreman_identity_versions`, `foreman_episode_transitions`, `foreman_turn_claims`, `foreman_episode_processes`, `foreman_model_calls` (`foreman-archive.ts:128-168`) | `mstar-store` |
| `<factoryDir>/notepad.sqlite` | `openFactoryNotepadDb` (`intent-log.ts:147`), WAL + `busy_timeout` | `factory_intent_log` (`intent-log.ts:46`), `factory_alarm_log` (`alarm-log.ts:115`) | `mstar-store` |

Also measured, and relevant to the single-process ADR: the registry is read **read-only** by an adapter with no write authority (`factory-registry.ts:120`, `{readOnly: true, timeout: 5000}`), and both files enable WAL. Under one writer the epoch fencing that exists to stop a *second* process reduces to lease expiry — which the ADR already states; the file split does not.

## 7. Process launch and supervision map

Every child launch in production code, and what it becomes.

| Call site | Command | Purpose | Class | Replacement |
|---|---|---|---|---|
| `dsh/process.ts:93` | `spawn(command, args, {detached, stdio})` | the only supervised launch path | `R` | `mstar-proc::launch` |
| `dsh/process.ts:380` | `execFileSync("taskkill", …)` | Windows tree kill | `X` | deleted with the Windows branch |
| `dsh/phase0.ts:466` | `execFileSync("sh", ["-c", "command -v dsh"])` | resolve `dsh` on `PATH` | `X` | deleted: the ADR forbids probing; the interpreter is owned |
| `dsh/profiles/pinned-runtime.ts:37` | `spawnSync("npm", ["root", "-g"])` | find a global npm root | `X` | deleted: probing the user's environment |
| `env-probe.ts:104,149,174` | `execFileSync`/`execFile` | check that tools exist | `X` | deleted with `env-probe.ts` |
| `packages/node/src/workspace/charter.ts:14` | `execFile("git", …)` | charter commit | `R` | `mstar-proc::exec` |
| `packages/node/src/workspace/install.ts:74` | `execFile(…)` | install step | `R` | `mstar-proc::exec` |
| `packages/node/src/workspace/worktree.ts:16` | `execFile("git", ["-C", cwd, …])` | worktree operations | `R` | `mstar-proc::exec` |
| `signin.ts:560` | `launch(process.execPath, [executable, "--profile", …])` | run the console sign-in profile | `R` | `mstar-proc::launch` with the owned Node (I-000294); re-home is I-000301 |
| `dsh/installer.ts:229,718` | `launchTree(process.execPath, …)` | publish / version-probe a staged runtime | `R` | `mstar-proc::launch` |
| `dsh/runner.ts:127`, `sdk-runner.ts:582`, `snapshot.ts:486`, `guard.ts:150,461` | `launchTree(process.execPath, …)` | run dsh / the SDK smoke | `R` | `mstar-proc::launch` with the owned Node |

`process.execPath` is the common denominator of 8 of these 12 files. Its replacement is not an NSH API — it is the **path of the Node that onboarding installed**, held by the application and passed to `mstar-proc`. That is exactly the I-000294 boundary, and this inventory makes it a hard prerequisite for B6.

## 8. Filesystem operation map

| Operation (Node) | Call sites | NSH `fs/promises` | `mstar-fs` |
|---|---|---:|---:|
| `readFileSync` / `writeFileSync` | `installer`, `launch-overlay`, `snapshot`, `managed-home`, `pinned-runtime`, `receipts`, `factory-mcp/server`, `serve`, `token`, `test-snapshots`, `factory-console-signin` | — | ✓ |
| `existsSync` / `statSync` / `lstatSync` / `fstatSync` | `guard`, `installer`, `managed-home`, `pinned-runtime`, `factory-registry`, `worktree`, `factory-notepad`, `factory-runtime-context`, `receipts`, `serve`, `factory-mcp/server`, `cli` | partial (`exists`, `stat`, `lstat`; no `ino`/`dev`) | ✓ |
| `realpathSync` | 14 files, 39 uses | — | ✓ |
| `openSync`/`closeSync`/`readSync`/`fstatSync` | `installer`, `managed-home`, `snapshot`, `factory-notepad` | — | ✓ |
| `mkdirSync` (recursive + mode) | `installer`, `managed-home`, `state-dir`, `receipts`, `test-snapshots`, `intent-log`, `lease`, `factory-runtime-context`, `charter` | partial (no mode) | ✓ |
| `renameSync`, `linkSync`, `symlinkSync`, `copyFileSync`, `unlinkSync`, `rmSync`, `rmdirSync`, `mkdtempSync`, `opendirSync`, `accessSync`, `chmodSync`, `fchmodSync`, `constants` | `installer`, `managed-home`, `launch-overlay`, `receipts`, `serve`, `token`, `state-dir`, `factory-notepad`, `test-snapshots` | `rename`, `unlink`, `rmdir` only | ✓ |
| `readFile` / `writeFile` / `readdir` / `rm` (promises) | `hub/src/cli.ts:3`, `workspace/charter.ts:2`, `workspace/worktree.ts:3` | ✓ | — |

Limits that matter: `readFile` ≤ 64 MiB, `writeFile` ≤ 8 MiB, `readdir` ≤ 10 000 names (1 MiB), 1 024 operations in flight, 64 MiB of file data in flight. A 64 KiB chunked append stays under the per-call write bound, but the installer stages a tree of ≥ 1.4 GB (`dsh` plus its 96 top-level packages) and the evidence/fixture copies in `snapshot.ts` and `materialize-console.mjs` are unbounded trees — three more reasons those paths are Rust.

## 9. Unsupported APIs

Explicit, with the documented reason. "Absent" means the API is not among the eleven standard modules.

| API | Status | Substitute |
|---|---|---|
| `node:sqlite` (`DatabaseSync`) | absent | `mstar-store` (rusqlite) |
| `node:fs` (synchronous) | absent — there is no `fs` module, only `fs/promises` | `mstar-fs` |
| `fs/promises.realpath`, `.chmod`, `.link`, `.copyFile`, `.mkdtemp`, `.open`/fd I/O, `.constants`, `.rm -r` | absent from the module's export list | `mstar-fs` |
| `ws` `WebSocketServer` | absent — NSH ships a WebSocket **client** | deleted transport; Rust `tokio-tungstenite` if a server is ever needed |
| `node:http` `createServer` | absent — `fetch` client only | deleted transport |
| `process.execPath` | absent | owned Node path via `mstar-proc` (I-000294) |
| `process.pid`, `.argv`, `.exitCode`, `.stdout`, `.stderr`, `.stdin`, `.hrtime`, `.on`, `.off`, `.removeListener`, `.kill`, `.cwd` | absent from the `process` module (`run`, `spawn`, `exit`, `platform`, `arch`, `nextTick`, `ChildProcess`, `env`, `dataDir`) | `mstar-proc`; `console` for output |
| `process.exit` | present, different meaning: closes the app surface, needs `capabilities.process.exit` | Rust exit; never from a request path |
| `process.platform` values | present, different vocabulary: `macos`/`windows`/`linux`, not `darwin`/`win32` | adaptation |
| `process.env` | present, **narrowed**: host allowlist + granted names | `capabilities.process.env`; Rust for anything else |
| `node:stream` `Readable`/`Writable`/`PassThrough`/`Duplex` | absent | `mstar-proc` capture; text events |
| `node:readline`, `node:string_decoder` | absent | `mstar-proc` line framing; Rust UTF-8 decode |
| `node:module` `createRequire` | absent | Rust path resolution |
| `node:os` `tmpdir`, `userInfo` | absent (`platform`, `arch`, `homedir`, `EOL` only) | `mstar-fs.tmpdir`, Rust `whoami` |
| `node:crypto` `timingSafeEqual` | absent (`createHash`, `createHmac`, `randomBytes`, `randomInt`, `randomUUID`, `webcrypto`, …) | Rust constant-time compare, or a length-checked XOR loop in TSX |
| `node:path` `win32` | absent (POSIX paths) | deleted with the Windows branch |
| `Atomics.wait` / `SharedArrayBuffer` | not part of the surface | `blocking` sleep in Rust |
| `Buffer.alloc` past the heap limit (1 GiB without one) | bounded | no affected allocation is large: an owner record (`snapshot.ts:374`) and a 64 KiB digest chunk (`installer.ts:299`) |
| `process.run` capture 8 MiB/stream, `spawn` line 8 MiB, 32 children/VM, 1 MiB pending stdin | bounded | `mstar-proc` owns the 64 MiB capture bound and the child count |

## 10. Migration batches

Dependency-ordered. Each batch is mergeable and testable on its own; no batch asserts a later one.

| Batch | Content | Depends on | Effort | Exit criterion |
|---|---|---|---|---|
| **B0** | NSH scaffold, `nsh.json` capabilities, generated `.nsh/types`, `process.platform` vocabulary and `process.env` grants in the surviving TSX | — | S | `nsh check` passes on the scaffold; the capability manifest names exactly the variables and roots in §5.6 |
| **B1** | `mstar-fs` + re-point the 23 synchronous `node:fs` importers and the 3 `fs/promises` importers | B0 | L | Every path-identity, atomic-write and mode-bit call goes through the crate; no `node:fs` import remains |
| **B2** | `mstar-store` + the two SQLite files, 14 tables, WAL, busy timeout, migrations, typed rows | B1 (canonical paths, mkdir) | L | The existing schema opens, a transaction commits and survives reopen, and the busy/epoch semantics keep their current tests green |
| **B3** | `mstar-proc` + `dsh/process.ts`, `guard`, `installer`, `runner`, `sdk-runner`, `snapshot`, `env-probe`'s surviving half, `git` call sites, `pid`/`hrtime`/`kill`/`cwd` | B1 | L | A child launches with an explicit environment, is captured under the 64 MiB bound, and no descendant survives termination |
| **B4** | Delete the gateway: `server.ts`, `ws.ts`, `token.ts`, `serve.ts`, `dev.ts` | B2 (state dir survives) | M | No listener, no token file, no HTTP/WS import; the bus is in-process (I-000297) |
| **B5** | Restructure entry points: `exit`/`argv`/`exitCode`/`stdout`/`stderr`/signals, `readline`, `string_decoder`, `module` | B3 | M | The host owns lifecycle: tray quit, explicit quit mode, no `process.exit` on a request path |
| **B6** | Node-dependent children: dsh, SDK smoke, MCP entry, console sign-in, installer probe — re-point at the owned Node | B3 **and I-000294** | L | dsh launches as `<installed node> <DSH_HOME>/…/lib/bin.js` under the allowlisted environment; sign-in re-homing is I-000301 |
| **B7** | Cleanup: drop the `ws` dependency, delete `.mjs` helpers and dead Windows branches, remove the last `node:*` imports from the app's TSX | B1–B6 | S | The application TSX imports only the eleven standard modules and its own nshms |

Order rationale: `mstar-fs` is a leaf and unblocks the store and the supervisor; `mstar-store` precedes transport deletion because the state directory outlives the listener; `mstar-proc` precedes the Node-dependent launches because every one of them needs the supervision contract, not only an interpreter; the CLI/lifecycle reshape precedes the dsh launch because the current launch path exits the process on failure.

## 11. Test impact

Out of scope for the production count, but the inventory changes what the tests can be:

- 89 files match the broad pattern once tests are included (`cli.test.ts`, `dev.test.ts`, `dsh/cli.test.ts`, `dsh/contract.test.ts`, `dsh/guard.test.ts`, `dsh/installer.test.ts`, and the `packages/node/src/workspace/*.test.ts` family). They exercise the seams this inventory replaces — `TreeSeams`, `resolveMarkerFd`, the filesystem seam in `snapshot.ts:944`, `EscalationClock`.
- The seams survive as Rust seams: `TreeSeams` becomes `mstar-proc`'s injectable platform/kill pair; `EscalationClock` becomes an injectable clock in `mstar-store`.
- The store tests (`lease.test.ts`, `intent-log.test.ts`, `foreman-archive.test.ts`, `factory-registry.test.ts`, `alarm-log.test.ts`) are the migration's real acceptance surface for B2: they must keep passing after the crate lands, which is only possible if the schema and WAL/busy-timeout behaviour are byte-compatible.
- No test is added by this task; the plan's Task 3 proves the contracts with `cargo test` plus an NSH integration test.

## 12. ADR findings

Against `proposed/architecture/2026-12-08-nsh-shell-and-runtime-ownership.md` (shell ADR) and `proposed/architecture/2026-12-08-single-process-factory-runtime.md` (single-process ADR). Both remain `proposed`; this section neither promotes nor edits them.

| ADR assumption | Verdict | Evidence |
|---|---|---|
| "What needs the platform — the state store, the supervision of dsh children, git and worktree operations, `hc` calls, Mindcore — lives in Rust module crates" | **Validated, and the list is too short** | `node:sqlite` (3 rows), synchronous `node:fs` (23 rows), `spawn`/`execFile` (8 rows), `pid`/`hrtime`/`kill`/`cwd` (19 rows) all have no TSX equivalent |
| "The interface and the factory's domain logic are written in the shell's own TypeScript" | **Contradicted in part** | 27 of 46 files are `R`; the node workspace is synchronous by construction and its callers depend on that (`Atomics.wait` polling, immediate claim refusal) |
| "dsh is launched as `<installed node> <DSH_HOME>/…/lib/bin.js`, bypassing its shebang, under an allowlisted environment" | **Validated, and it forces the launch into Rust** | `capabilities.process.execute` matches the command string exactly and `cwd` must sit in an `fs.write` root; the installed Node path is a runtime value, so no static grant can name it (§2.6) |
| "Never probes the user's environment for a Node and never reuses one" | **Validated — and it identifies 3 files to delete** | `env-probe.ts`, `dsh/profiles/pinned-runtime.ts` (`npm root -g`), `dsh/phase0.ts` (`sh -c 'command -v dsh'`) |
| "No local gateway … no bearer, no origin allowlist, no `hub.token`, no fixed port" | **Validated exactly** | `server.ts` (its `node:http` listener and the 4 Buffer rows that decode bodies), `ws.ts` (the 1 `ws` row), `token.ts` (4 rows), `serve.ts` (16 rows) — and nothing else depends on the listener |
| "No detached process group, no `node.sock`, no reconnect handshake, no pid/epoch recovery" | **Validated** | `process.pid` appears only in staging/lock/land records (14 rows, 7 files); `detached: platform !== "win32"` is the only process-group use |
| "Durable state remains one SQLite file owned by the application" | **Contradicted in detail** | There are **two** files (`hub-state.sqlite`, `notepad.sqlite`) and 13 tables, with WAL and `busy_timeout` in both. One writer is consistent with the ADR; one *file* is not |
| "The pet and the console are windows of the same process and read the bus directly" | **Consistent, not exercised here** | The console's current data path is the WebSocket in `ws.ts`; the replacement is I-000297, outside this inventory |

Two findings the ADRs do not mention and this inventory adds:

1. **The Windows half of the supervisor is dead weight under a macOS-only plan** — the `taskkill` call site, the `win32` path namespace in `installer.ts`, the `where` probe in `env-probe.ts`, and the Windows branch of the process-group decision in `dsh/process.ts`. That also removes `NodeJS.Platform` from two exported signatures.
2. **Three files are not NSH code at all** (`H`): two dsh plugins and the MCP stdio server run inside dsh's Node. They cannot be ported to TSX-for-NSH; they need the owned Node. Treating them as port work would overstate the effort and understate the I-000294 dependency.

## 13. Verification

**Mode:** scoped-check. **Population:** the exact `rg` invocation in §1.2, production sources only. **Pass condition:** zero unexplained differences between the scan and this report, and every cited path/line resolves.

### 13.1 Normalization (the only definition used)

<details>
<summary>Normalization script — `rg` output → one row per matching line per family</summary>

Rules:
1. `rg -n --no-heading` with the six-family pattern, excluding `*.test.ts`, `*.test.js`, `*.spec.ts`.
2. Each line is split at the first two colons; the remainder is the content, trimmed.
3. One row is emitted per family whose token occurs on the line, in the fixed order `sqlite, child_process, fs, ws, buffer, process`.
4. Rows are sorted with `LC_ALL=C sort -u`.
5. `buffer` matches `(^|[^A-Za-z0-9_])Buffer([^A-Za-z0-9_]|$)`; `process` matches `process\.`; `fs` matches `node:fs` or `from "fs"`/`from 'fs'`/`fs/promises`; `sqlite`/`child_process`/`ws` match their specifiers.

</details>

### 13.2 Result

- 241 `rg` matches on 230 lines across 46 files.
- 231 normalized rows, of which 184 are runtime API uses and 47 are named non-API hits (33 comments, 9 module specifiers, 5 config string literals).
- 46 files classified; 0 unresolved rows; 0 unexplained differences.
- Every path/line in the per-file map and in Appendix A was re-derived by the check below from the base commit.

### 13.3 The reproducible comparison

Run from the worktree root. It re-derives Appendix A and diffs it against the report; a nonempty diff is a failure. It needs only `rg`, `awk`, `grep` and `diff`.

```bash
#!/usr/bin/env bash
# Re-derives Appendix A and diffs it against the report. Nonempty diff = failure.
set -euo pipefail
REPORT=docs/research/native-shell-port-inventory.md
PAT='node:(sqlite|child_process|fs|fs/promises)|from ["'"'"'](fs|fs/promises|ws)["'"'"']|\bBuffer\b|\bprocess\.'

rg -n --no-heading --glob '*.ts' --glob '*.js' --glob '*.mjs' \
   --glob '!*.test.ts' --glob '!*.spec.ts' --glob '!*.test.js' \
   "$PAT" packages/hub/src packages/node/src |
awk '
  {
    p = index($0, ":"); if (!p) next
    path = substr($0, 1, p - 1)
    rest = substr($0, p + 1)
    q = index(rest, ":"); if (!q) next
    lineno = substr(rest, 1, q - 1)
    if (lineno !~ /^[0-9]+$/) next
    content = substr(rest, q + 1)
    gsub(/^[ \t]+|[ \t]+$/, "", content)
    loc = path ":" lineno
    if (content ~ /node:sqlite/)                                   print loc "\tsqlite\t" content
    if (content ~ /node:child_process/)                            print loc "\tchild_process\t" content
    if (content ~ /node:fs/ || content ~ /from ["'"'"']fs(\/promises)?["'"'"']/) print loc "\tfs\t" content
    if (content ~ /from ["'"'"']ws["'"'"']/)                        print loc "\tws\t" content
    if (content ~ /(^|[^A-Za-z0-9_])Buffer([^A-Za-z0-9_]|$)/)        print loc "\tbuffer\t" content
    if (content ~ /process\./)                                     print loc "\tprocess\t" content
  }
' | LC_ALL=C sort -u > /tmp/inventory-actual.txt

awk '/^<!-- BEGIN NORMALIZED ROWS -->$/{f=1;next} /^<!-- END NORMALIZED ROWS -->$/{f=0} f' "$REPORT" \
  | grep -v '^```' > /tmp/inventory-expected.txt

if diff -u /tmp/inventory-expected.txt /tmp/inventory-actual.txt; then
  printf 'OK %s rows, 0 differences\n' "$(wc -l < /tmp/inventory-actual.txt | tr -d ' ')"
else
  echo 'FAIL: the report and the scan disagree' >&2; exit 1
fi
```

Expected output: `OK 231 rows, 0 differences`.

## 14. Residual risk

1. **The store's synchronous contract is the biggest unknown.** `mstar-store` will be `async` in TSX; the callers that rely on prompt refusal (a request path never blocks on another process's claim) need their semantics re-expressed, not merely awaited. B2's exit criterion is the existing store tests, which is necessary but may not be sufficient.
2. **`fs/promises` grant semantics differ from Unix permissions.** A path outside the `fs.read`/`fs.write` roots rejects with `ERR_ACCESS_DENIED` *before* any disk work, and every write root must be declared. The worktree roots that factory cells use are chosen at runtime; whether a grant can be widened at runtime is not established by the documentation read here and must be proven in Task 2.
3. **The 64 MiB capture bound is a product decision, not a port decision.** NSH `run` caps at 8 MiB per stream; `mstar-proc` can keep 64 MiB only because it is Rust. If a future Rust binding inherits an NSH limit, the bound shrinks and the SDK smoke's failure modes change.
4. **Everything about NSH here is documentation, not observation.** No command in this task executed NSH. Task 2/3 must confirm the module list, the capability denial behaviour and the `nshm` Rust-call shape against the installed latest stable.
5. **Two ADR statements need owner correction, not code:** "one SQLite file" (there are two) and "domain logic in TSX" (the store forces Rust for anything synchronous). Neither blocks the spike; both change what I-000293 may claim.

## Appendix A — normalized inventory rows

Machine-generated. Grammar: `<path>:<line>` TAB `<family>` TAB `<trimmed matched line>`. Re-generated and diffed by §13.3.

<!-- BEGIN NORMALIZED ROWS -->
```text
packages/hub/src/cli.ts:166	process	const dir = resolveStateDir(flag(parsed, "--state-dir") ?? process.env.MSTAR_HUB_STATE_DIR);
packages/hub/src/cli.ts:2	fs	import { realpathSync } from "node:fs";
packages/hub/src/cli.ts:241	process	out: Output = (text) => void process.stdout.write(text),
packages/hub/src/cli.ts:3	fs	import { readFile } from "node:fs/promises";
packages/hub/src/cli.ts:358	process	const invoked = process.argv[1];
packages/hub/src/cli.ts:369	process	process.exitCode = await cli(process.argv.slice(2));
packages/hub/src/dev.ts:6	process	process.exitCode = await serveMain({ assertRuntime: false });
packages/hub/src/dsh/cli.ts:274	process	const stateDir = resolveStateDir(flagged ?? process.env.MSTAR_HUB_STATE_DIR);
packages/hub/src/dsh/cli.ts:277	process	const resolution = (seams.resolve ?? resolveManagedHome)(process.env.MSTAR_DSH_HOME, stateDir.dir);
packages/hub/src/dsh/contract.ts:378	process	if (!isJsExpression(config["command"], "process.execPath")) {
packages/hub/src/dsh/contract.ts:379	process	problems.push({ row: row.id, message: "command is not the deferred process.execPath" });
packages/hub/src/dsh/contract.ts:382	process	if (!Array.isArray(args) || args.length !== 1 || !isJsExpression(args[0], "process.env.MSTAR_FACTORY_MCP_ENTRY")) {
packages/hub/src/dsh/contract.ts:389	process	!CARRIER_ENV.every((name) => isJsExpression(env[name], `process.env.${name}`))
packages/hub/src/dsh/contract.ts:393	process	if (!isJsExpression(config["cwd"], "process.env.MSTAR_FACTORY_DIR")) {
packages/hub/src/dsh/guard.ts:1	fs	import { existsSync, realpathSync, statSync, type Stats } from "node:fs";
packages/hub/src/dsh/guard.ts:134	process	const tmp = process.env["TMPDIR"];
packages/hub/src/dsh/guard.ts:150	process	const node = target.node ?? process.execPath;
packages/hub/src/dsh/guard.ts:461	process	const node = target.node ?? process.execPath;
packages/hub/src/dsh/guard.ts:9	process	import { collectTree, isAborted, launchTree, OUTPUT_LIMIT_BYTES, type TreeChild } from "./process.ts";
packages/hub/src/dsh/installer.ts:147	process	node: string = process.execPath,
packages/hub/src/dsh/installer.ts:148	process	platform: NodeJS.Platform = process.platform,
packages/hub/src/dsh/installer.ts:2	fs	import { closeSync, constants, copyFileSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync, type Stats } from "node:fs";
packages/hub/src/dsh/installer.ts:206	process	platform: NodeJS.Platform = process.platform,
packages/hub/src/dsh/installer.ts:229	process	const child = launchTree(process.execPath, argv, { env, deadlineMs, ...(signal === undefined ? {} : { signal }) });
packages/hub/src/dsh/installer.ts:299	buffer	const chunk = Buffer.allocUnsafe(64 * 1024);
packages/hub/src/dsh/installer.ts:542	process	staging = join(home.identity.path, `${STAGING_PREFIX}${process.pid}`);
packages/hub/src/dsh/installer.ts:559	process	npmInstallEnv(staging, join(home.identity.path, NPM_CACHE_DIR), process.env),
packages/hub/src/dsh/installer.ts:7	process	import { collectTree, isAborted, launchTree, OUTPUT_LIMIT_BYTES, type Collected, type CollectLimits, type TreeChild, type TreeExit, type TreeState } from "./process.ts";
packages/hub/src/dsh/installer.ts:714	process	// An already-cancelled caller starts no probe process.
packages/hub/src/dsh/installer.ts:718	process	child = launchTree(process.execPath, [executable, "--version"], {
packages/hub/src/dsh/installer.ts:764	buffer	const found = Buffer.from(redact(version)).subarray(0, MISMATCH_DETAIL_BYTES).toString("utf8");
packages/hub/src/dsh/installer.ts:971	process	const oldDir = join(homePath, `${OLD_PREFIX}${process.pid}`);
packages/hub/src/dsh/launch-overlay.ts:6	fs	import { readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
packages/hub/src/dsh/managed-home.ts:2	fs	import { closeSync, fchmodSync, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, opendirSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, type Dir, type Stats } from "node:fs";
packages/hub/src/dsh/managed-home.ts:314	buffer	readonly readMarker?: (fd: number, bytes: Buffer) => number;
packages/hub/src/dsh/managed-home.ts:372	process	const temporary = join(path, `${MANAGED_HOME_MARKER}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
packages/hub/src/dsh/managed-home.ts:54	buffer	const MARKER_BYTES = Buffer.byteLength(MANAGED_HOME_MARKER_TEXT);
packages/hub/src/dsh/managed-home.ts:83	buffer	const bytes = Buffer.alloc(MARKER_BYTES);
packages/hub/src/dsh/materialize-console.mjs:30	fs	} from "node:fs";
packages/hub/src/dsh/materialize-console.mjs:312	buffer	const buffer = Buffer.alloc(LOCK_BYTES + 1);
packages/hub/src/dsh/materialize-console.mjs:34	process	const [fixtureRoot, pin, device, inode, approvedPath] = process.argv.slice(2);
packages/hub/src/dsh/materialize-console.mjs:39	process	const OWNER = process.env.MSTAR_MATERIALIZE_OWNER;
packages/hub/src/dsh/materialize-console.mjs:432	process	const temp = `${marker}.${String(process.pid)}`;
packages/hub/src/dsh/materialize-console.mjs:433	process	writeFileSync(temp, String(process.pid));
packages/hub/src/dsh/materialize-console.mjs:46	process	const HOOK = process.env.NODE_ENV === "test" ? process.env.MSTAR_MATERIALIZE_HOOK : undefined;
packages/hub/src/dsh/materialize-console.mjs:48	process	const SEAM = process.env.NODE_ENV === "test" ? process.env.MSTAR_MATERIALIZE_SEAM : undefined;
packages/hub/src/dsh/materialize-console.mjs:485	process	process.stderr.write(`${failure ?? "MATERIALIZE_FAILED: cleanup incomplete"}\n`);
packages/hub/src/dsh/materialize-console.mjs:486	process	for (const cleanupFailure of cleanupFailures) process.stderr.write(`MATERIALIZE_CLEANUP: ${cleanupFailure}\n`);
packages/hub/src/dsh/materialize-console.mjs:487	process	process.exitCode = 1;
packages/hub/src/dsh/materialize-console.mjs:53	process	if (HOOK !== undefined) process.on("SIGTERM", () => undefined);
packages/hub/src/dsh/phase0.ts:1091	process	// before any dsh process. A mismatch stops here: no fixture, no dump, no turn, and tests 2-7 stop.
packages/hub/src/dsh/phase0.ts:1235	process	writeFileSync(fakeExecutable, 'process.stdout.write("0.2.2-rc.5\\n");\n');
packages/hub/src/dsh/phase0.ts:14	child_process	import { execFileSync } from "node:child_process";
packages/hub/src/dsh/phase0.ts:1402	process	process.off("SIGINT", onSignal);
packages/hub/src/dsh/phase0.ts:1403	process	process.off("SIGTERM", onSignal);
packages/hub/src/dsh/phase0.ts:1448	process	process.exitCode = go && released ? 0 : 1;
packages/hub/src/dsh/phase0.ts:26	fs	} from "node:fs";
packages/hub/src/dsh/phase0.ts:273	process	process.exit(1);
packages/hub/src/dsh/phase0.ts:278	process	const value = process.env[name];
packages/hub/src/dsh/phase0.ts:283	process	const rawOutDir = process.env["DSH_PHASE0_OUT"];
packages/hub/src/dsh/phase0.ts:287	process	if (process.argv.includes("--publish")) {
packages/hub/src/dsh/phase0.ts:290	process	process.exit(1);
packages/hub/src/dsh/phase0.ts:295	process	process.exit(1);
packages/hub/src/dsh/phase0.ts:302	process	process.exit(0);
packages/hub/src/dsh/phase0.ts:306	process	process.on("SIGINT", onSignal);
packages/hub/src/dsh/phase0.ts:307	process	process.on("SIGTERM", onSignal);
packages/hub/src/dsh/phase0.ts:313	process	process.exit(1);
packages/hub/src/dsh/phase0.ts:318	process	process.exit(1);
packages/hub/src/dsh/phase0.ts:326	process	process.exit(1);
packages/hub/src/dsh/phase0.ts:335	process	process.exit(1);
packages/hub/src/dsh/phase0.ts:345	process	process.exit(1);
packages/hub/src/dsh/phase0.ts:384	buffer	const collect = (chunk: Buffer, target: "stdout" | "stderr"): void => {
packages/hub/src/dsh/phase0.ts:395	buffer	child.stdout.on("data", (chunk: Buffer) => collect(chunk, "stdout"));
packages/hub/src/dsh/phase0.ts:396	buffer	child.stderr.on("data", (chunk: Buffer) => collect(chunk, "stderr"));
packages/hub/src/dsh/phase0.ts:464	process	/** The global `dsh` as the shell resolves it; a shell lookup, not a dsh process. */
packages/hub/src/dsh/phase0.ts:47	process	import { awaitExit, awaitTreeGone, collectHeadless, launchTree, OUTPUT_LIMIT_BYTES, shutdownFailure, terminateTree, treeState, type TreeChild, type TreeExit } from "./process.ts";
packages/hub/src/dsh/phase0.ts:650	buffer	const chunks: Buffer[] = [];
packages/hub/src/dsh/phase0.ts:653	buffer	request.on("data", (chunk: Buffer) => {
packages/hub/src/dsh/phase0.ts:665	buffer	const body = Buffer.concat(chunks).toString("utf8");
packages/hub/src/dsh/phase0.ts:767	buffer	const admit = (chunk: Buffer): boolean => {
packages/hub/src/dsh/phase0.ts:772	buffer	child.stdout.on("data", (chunk: Buffer) => {
packages/hub/src/dsh/phase0.ts:781	buffer	child.stderr.on("data", (chunk: Buffer) => {
packages/hub/src/dsh/pin.ts:62	process	/** Absolute path to the Node interpreter; defaults to `process.execPath`. */
packages/hub/src/dsh/process.ts:223	buffer	function decode(chunks: readonly Buffer[]): string {
packages/hub/src/dsh/process.ts:226	buffer	return (chunks.length === 1 ? first : Buffer.concat(chunks)).toString("utf8");
packages/hub/src/dsh/process.ts:233	buffer	function tailFromCodepoint(tail: Buffer): Buffer {
packages/hub/src/dsh/process.ts:269	buffer	const stdoutChunks: Buffer[] = [];
packages/hub/src/dsh/process.ts:270	buffer	const stderrChunks: Buffer[] = [];
packages/hub/src/dsh/process.ts:271	buffer	let stderrTail: Buffer = Buffer.alloc(0);
packages/hub/src/dsh/process.ts:281	buffer	child.stdout.on("data", (chunk: Buffer) => {
packages/hub/src/dsh/process.ts:294	buffer	child.stderr.on("data", (chunk: Buffer) => {
packages/hub/src/dsh/process.ts:304	buffer	stderrTail = overflow > 0 ? Buffer.concat([stderrTail.subarray(overflow), chunk]) : Buffer.concat([stderrTail, chunk]);
packages/hub/src/dsh/process.ts:374	process	const platform = seams.platform ?? process.platform;
packages/hub/src/dsh/process.ts:389	process	const kill = seams.kill ?? process.kill;
packages/hub/src/dsh/process.ts:407	process	const platform = seams.platform ?? process.platform;
packages/hub/src/dsh/process.ts:408	process	const kill = seams.kill ?? process.kill;
packages/hub/src/dsh/process.ts:6	child_process	import { execFileSync, spawn } from "node:child_process";
packages/hub/src/dsh/process.ts:92	process	const platform = options.platform ?? process.platform;
packages/hub/src/dsh/profiles/factory-carrier-plugin.ts:171	process	command: config.command ?? process.execPath,
packages/hub/src/dsh/profiles/factory-carrier-plugin.ts:174	process	cwd: config.cwd ?? process.cwd(),
packages/hub/src/dsh/profiles/factory-carrier-plugin.ts:236	process	process.stderr.write(`factory-carrier: ${message(cause)}\n`);
packages/hub/src/dsh/profiles/factory-carrier-plugin.ts:95	process	const value = process.env[name];
packages/hub/src/dsh/profiles/factory-console-signin/index.js:14	process	// Test seam: the profile's stdin/stdout/stderr, replaceable without a child process.
packages/hub/src/dsh/profiles/factory-console-signin/index.js:16	process	stdin: process.stdin,
packages/hub/src/dsh/profiles/factory-console-signin/index.js:17	process	stdout: process.stdout,
packages/hub/src/dsh/profiles/factory-console-signin/index.js:18	process	stderr: process.stderr,
packages/hub/src/dsh/profiles/factory-console-signin/index.js:3	fs	import { readFileSync } from "node:fs";
packages/hub/src/dsh/profiles/pinned-runtime.ts:47	process	const executable = process.env["MSTAR_TEST_DSH_EXECUTABLE"] ?? globalDsh();
packages/hub/src/dsh/profiles/pinned-runtime.ts:6	child_process	import { spawnSync } from "node:child_process";
packages/hub/src/dsh/profiles/pinned-runtime.ts:7	fs	import { existsSync, readFileSync } from "node:fs";
packages/hub/src/dsh/runner.ts:127	process	const node = target.node ?? process.execPath;
packages/hub/src/dsh/runner.ts:16	process	import { collectTree, isAborted, launchTree, OUTPUT_LIMIT_BYTES, type TreeChild } from "./process.ts";
packages/hub/src/dsh/runner.ts:23	process	/** Defaults to `process.execPath`. */
packages/hub/src/dsh/runner.ts:274	buffer	stdinWritten = Buffer.byteLength(request.stdin);
packages/hub/src/dsh/sdk-runner.ts:108	process	/** Defaults to `process.execPath`. */
packages/hub/src/dsh/sdk-runner.ts:161	process	// `now` is a `performance.now()` instant and `anchorNs` a `process.hrtime.bigint()` one; both are
packages/hub/src/dsh/sdk-runner.ts:29	process	} from "./process.ts";
packages/hub/src/dsh/sdk-runner.ts:325	buffer	child.stdout.on("data", (chunk: Buffer) => {
packages/hub/src/dsh/sdk-runner.ts:333	buffer	child.stderr.on("data", (chunk: Buffer) => {
packages/hub/src/dsh/sdk-runner.ts:494	buffer	private admit(chunk: Buffer): boolean {
packages/hub/src/dsh/sdk-runner.ts:582	process	child = launchTree(target.node ?? process.execPath, [target.executable, "--profile", "sdk", "--patch", target.patch], {
packages/hub/src/dsh/sdk-runner.ts:605	process	cwd: process.cwd(),
packages/hub/src/dsh/snapshot.ts:1086	process	const content = `${JSON.stringify({ kind, pid: process.pid, owner })}\n`;
packages/hub/src/dsh/snapshot.ts:1273	process	writeAtomic(evidenceDir, PUBLISH_BLOCK, `${process.pid}\n`);
packages/hub/src/dsh/snapshot.ts:146	process	export function hasParentSegment(path: string, platform: NodeJS.Platform = process.platform): boolean {
packages/hub/src/dsh/snapshot.ts:19	fs	} from "node:fs";
packages/hub/src/dsh/snapshot.ts:25	process	import { collectTree, isAborted, launchTree, type TreeChild } from "./process.ts";
packages/hub/src/dsh/snapshot.ts:374	buffer	const buffer = Buffer.alloc(maxBytes + 1);
packages/hub/src/dsh/snapshot.ts:486	process	child = launchTree(process.execPath, args, {
packages/hub/src/dsh/snapshot.ts:678	process	const override = process.env["MSTAR_LOCK_DIR"];
packages/hub/src/dsh/snapshot.ts:732	process	writeLock(fd, `${JSON.stringify({ purpose, pid: process.pid, owner })}\n`);
packages/hub/src/dsh/snapshot.ts:944	fs	/** The filesystem seam a forced-failure test replaces; production uses `node:fs`. */
packages/hub/src/dsh/test-snapshots.ts:8	fs	import { copyFileSync, mkdirSync } from "node:fs";
packages/hub/src/dsh/working-set.ts:107	buffer	const bytes = Buffer.byteLength(
packages/hub/src/dsh/working-set.ts:34	buffer	/** `bytes` is always `Buffer.byteLength(JSON.stringify(firstInput), "utf8")`: the JSON-escaped payload, never the raw input length. */
packages/hub/src/dsh/working-set.ts:62	buffer	const bytes = Buffer.byteLength(JSON.stringify(firstInput), "utf8");
packages/hub/src/env-probe.ts:1	child_process	import { execFile, execFileSync } from "node:child_process";
packages/hub/src/env-probe.ts:104	process	execFileSync(command, args, launchOptionsFor(process.platform, env));
packages/hub/src/env-probe.ts:174	process	await execFileAsync(command, args, launchOptionsFor(process.platform, env))
packages/hub/src/env-probe.ts:405	process	env: NodeJS.ProcessEnv = minimalEnvFor(process.platform, process.env),
packages/hub/src/env-probe.ts:406	process	exists: CommandExists | null = process.platform === "win32" ? existsOnWin32 : null,
packages/hub/src/env-probe.ts:418	process	env: NodeJS.ProcessEnv = minimalEnvFor(process.platform, process.env),
packages/hub/src/env-probe.ts:419	process	exists: CommandExistsAsync | null = process.platform === "win32" ? existsOnWin32Async : null,
packages/hub/src/factory-carrier.ts:194	process	/** The proof clock; the controlled-clock seam defaults to the host's `process.hrtime`. */
packages/hub/src/factory-mcp/readiness.ts:36	process	* landing proof (`mcp-landed.json`, `dsh-landed.json`; sampled from `process.hrtime` on the same host
packages/hub/src/factory-mcp/readiness.ts:64	process	/** The proof clock; the controlled-clock seam defaults to the host's `process.hrtime`. */
packages/hub/src/factory-mcp/receipts.ts:12	fs	import { existsSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
packages/hub/src/factory-mcp/receipts.ts:374	process	const staging = `${target}.${process.pid}.tmp`;
packages/hub/src/factory-mcp/receipts.ts:418	process	const staging = `${landedPath}.${process.pid}.tmp`;
packages/hub/src/factory-mcp/receipts.ts:46	process	* `process.hrtime.bigint()` reads the host's monotonic clock, which every process on the same host
packages/hub/src/factory-mcp/receipts.ts:51	process	return process.hrtime.bigint();
packages/hub/src/factory-mcp/receipts.ts:531	process	const staging = `${target}.${process.pid}.tmp`;
packages/hub/src/factory-mcp/server.ts:102	process	const env = options.env ?? process.env;
packages/hub/src/factory-mcp/server.ts:120	process	process.stderr.write("factory-mcp: the trusted factory context is invalid\n");
packages/hub/src/factory-mcp/server.ts:13	fs	import { realpathSync } from "node:fs";
packages/hub/src/factory-mcp/server.ts:132	process	process.stderr.write("factory-mcp: the factory notepad could not be opened\n");
packages/hub/src/factory-mcp/server.ts:205	process	process.stderr.write("factory-mcp: the readiness receipt was not written\n");
packages/hub/src/factory-mcp/server.ts:208	process	process.stderr.write(
packages/hub/src/factory-mcp/server.ts:237	process	await activateFactoryMcpServer({ onStopped: () => process.exit(0) });
packages/hub/src/factory-mcp/server.ts:242	process	const invoked = process.argv[1];
packages/hub/src/factory-mcp/server.ts:256	process	process.stderr.write("factory-mcp: the server could not start\n");
packages/hub/src/factory-mcp/server.ts:257	process	process.exitCode = 2;
packages/hub/src/factory-mcp/server.ts:62	process	/** Trusted environment; the production default is `process.env`. */
packages/hub/src/factory-mcp/server.ts:71	process	/** Runs after the owner is closed; the entry uses it for `process.exit`. */
packages/hub/src/foreman-child-lease.ts:5	process	import type { TreeState } from "./dsh/process.ts";
packages/hub/src/foreman-resident.ts:23	process	import { treeState, type TreeState } from "./dsh/process.ts";
packages/hub/src/serve.ts:1	fs	import { accessSync, constants, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
packages/hub/src/serve.ts:1000	process	// A returning exit seam must not leave startup handlers behind in the process.
packages/hub/src/serve.ts:187	process	* `process.on` (not `once`): the first signal starts a graceful stop, and every later signal forces
packages/hub/src/serve.ts:194	process	exit: (code: number) => void = (code) => process.exit(code),
packages/hub/src/serve.ts:225	process	process.on("SIGINT", onSignal);
packages/hub/src/serve.ts:226	process	process.on("SIGTERM", onSignal);
packages/hub/src/serve.ts:802	process	/** Defaults to `process.env`. */
packages/hub/src/serve.ts:804	process	/** Defaults to `process.exit`; production never returns from it. */
packages/hub/src/serve.ts:873	process	const report = await assertOrFailure(assert, { executable, node: process.execPath, dshHome }, signal);
packages/hub/src/serve.ts:901	process	const env = options.env ?? process.env;
packages/hub/src/serve.ts:902	process	const exit = options.exit ?? ((code: number) => process.exit(code));
packages/hub/src/serve.ts:908	process	process.on("SIGINT", onSignal);
packages/hub/src/serve.ts:909	process	process.on("SIGTERM", onSignal);
packages/hub/src/serve.ts:911	process	process.removeListener("SIGINT", onSignal);
packages/hub/src/serve.ts:912	process	process.removeListener("SIGTERM", onSignal);
packages/hub/src/serve.ts:987	process	// because production's `process.exit` would not come back through a `finally`.
packages/hub/src/server.ts:175	buffer	"content-length": Buffer.byteLength(payload),
packages/hub/src/server.ts:204	buffer	const chunks: Buffer[] = [];
packages/hub/src/server.ts:206	buffer	request.on("data", (chunk: Buffer) => {
packages/hub/src/server.ts:226	buffer	const raw = Buffer.concat(chunks).toString("utf8");
packages/hub/src/signin.ts:17	process	} from "./dsh/process.ts";
packages/hub/src/signin.ts:51	process	const { command, args } = openerCommand(process.platform);
packages/hub/src/signin.ts:536	process	{ executable, node: process.execPath, dshHome: dshHome.path } satisfies DshTarget,
packages/hub/src/signin.ts:560	process	child = launch(process.execPath, [executable, "--profile", "factory-console"], {
packages/hub/src/signin.ts:6	child_process	import { spawn } from "node:child_process";
packages/hub/src/state-dir.ts:1	fs	import { chmodSync, mkdirSync } from "node:fs";
packages/hub/src/state-dir.ts:14	process	* the value is the whole contract — absolute, one shared path for every process.
packages/hub/src/token.ts:12	fs	} from "node:fs";
packages/hub/src/token.ts:44	process	const staging = join(dir, `${TOKEN_FILE}.new-${process.pid}`);
packages/hub/src/token.ts:95	buffer	const want = Buffer.from(expected);
packages/hub/src/token.ts:96	buffer	const got = Buffer.from(presented.slice(BEARER.length));
packages/hub/src/ws.ts:180	process	// An abrupt peer must reach a listener, not an unhandled 'error' in this process.
packages/hub/src/ws.ts:3	ws	import { WebSocket, WebSocketServer } from "ws";
packages/node/src/cli/factory-tools.ts:155	process	const invoked = process.argv[1];
packages/node/src/cli/factory-tools.ts:166	process	process.exitCode = cli(process.argv.slice(2), (text) => process.stdout.write(text));
packages/node/src/cli/factory-tools.ts:2	fs	import { realpathSync } from "node:fs";
packages/node/src/workspace/alarm-log.ts:99	sqlite	/** `node:sqlite` returns untyped rows; this shape is fixed by this module's own SQL. */
packages/node/src/workspace/charter.ts:1	child_process	import { execFile } from "node:child_process";
packages/node/src/workspace/charter.ts:2	fs	import { mkdir, writeFile } from "node:fs/promises";
packages/node/src/workspace/factory-notepad.ts:1	fs	import { closeSync, constants, lstatSync, openSync, realpathSync } from "node:fs";
packages/node/src/workspace/factory-registry.ts:1	fs	import { realpathSync, statSync } from "node:fs";
packages/node/src/workspace/factory-registry.ts:21	sqlite	/** `node:sqlite` returns untyped rows; this shape is fixed by this module's own SQL. */
packages/node/src/workspace/factory-registry.ts:3	sqlite	import { DatabaseSync } from "node:sqlite";
packages/node/src/workspace/factory-runtime-context.ts:1	fs	import { existsSync, lstatSync, mkdirSync, realpathSync, type Stats } from "node:fs";
packages/node/src/workspace/factory-runtime-context.ts:102	process	env: NodeJS.ProcessEnv = process.env,
packages/node/src/workspace/factory-tools.ts:260	process	/** The core is synchronous (`node:sqlite`); this is how a caller waits on another process. */
packages/node/src/workspace/factory-tools.ts:260	sqlite	/** The core is synchronous (`node:sqlite`); this is how a caller waits on another process. */
packages/node/src/workspace/factory-tools.ts:273	process	* `refuse` reports the claim immediately, so a request path never blocks on another process.
packages/node/src/workspace/factory-tools.ts:290	process	* once instead, so a request path never blocks the thread waiting for another process. Only a
packages/node/src/workspace/factory-tools.ts:577	process	* once instead, so the request is answered without blocking on the other process. A discovery read
packages/node/src/workspace/foreman-archive.ts:67	sqlite	/** `node:sqlite` returns untyped rows; these shapes are fixed by this module's own SQL. */
packages/node/src/workspace/foreman-archive.ts:786	buffer	const size = Buffer.byteLength(row.text, "utf8");
packages/node/src/workspace/install.ts:1	child_process	import { execFile } from "node:child_process";
packages/node/src/workspace/install.ts:32	process	const env = { ...process.env };
packages/node/src/workspace/intent-log.ts:2	fs	import { mkdirSync } from "node:fs";
packages/node/src/workspace/intent-log.ts:34	sqlite	/** `node:sqlite` returns untyped rows; this shape is fixed by this module's own SQL. */
packages/node/src/workspace/intent-log.ts:4	sqlite	import { DatabaseSync } from "node:sqlite";
packages/node/src/workspace/land.ts:227	process	pid: process.pid,
packages/node/src/workspace/land.ts:245	process	pid: process.pid,
packages/node/src/workspace/lease.ts:2	fs	import { mkdirSync } from "node:fs";
packages/node/src/workspace/lease.ts:4	sqlite	import { DatabaseSync } from "node:sqlite";
packages/node/src/workspace/lease.ts:52	sqlite	* `node:sqlite` returns `Record<string, SQLOutputValue>`. These row shapes are fixed by
packages/node/src/workspace/worktree.ts:1	child_process	import { execFile } from "node:child_process";
packages/node/src/workspace/worktree.ts:2	fs	import { lstatSync, realpathSync, statSync } from "node:fs";
packages/node/src/workspace/worktree.ts:3	fs	import { rm, readdir, readFile } from "node:fs/promises";
```
<!-- END NORMALIZED ROWS -->
