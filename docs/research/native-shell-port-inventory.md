# Native Shell port inventory: the Node API surface of `packages/hub/src` and `packages/node/src`

- **Plan:** `34-native-shell-i292-i293` (issue I-000292), Task 1
- **Base:** `7220183d5c1dfe6163d9c76491185c3068b17b4a`, worktree `native-shell-i292-i293`, branch `feature/native-shell-i292-i293`
- **Date:** 2026-12-08
- **Kind:** read-only inventory. No production code, dependency, ADR status or configuration was changed.
- **Verdict:** the port is feasible. 299 classified rows — 164 have no TSX counterpart and need Rust, 47 are bounded TSX edits, 39 are `Buffer` and need nothing, 47 are the named non-API scan hits, 1 is a deleted transport, 1 is a dsh-hosted child's stdin. Three Rust module crates (`mstar-fs`, `mstar-store`, `mstar-proc`) carry the Rust half; the Rust/TSX line falls where the synchronous store, the synchronous filesystem and process supervision are, not where the domain logic is.

## 1. Scope and method

### 1.1 What was measured

| Input | Path / URL |
|---|---|
| Hub production sources | `packages/hub/src/**` |
| Node production sources | `packages/node/src/**` |
| Package manifests | `packages/hub/package.json`, `packages/node/package.json` |
| NSH standard modules | <https://nsh.dev/modules/standard-modules> |
| NSH sandbox and capabilities | <https://nsh.dev/docs/sandbox-and-capabilities> |
| NSH modules (`nshm`) and `ext/` | <https://nsh.dev/docs/nshm> |
| ADRs under test | `.agents/adr/proposed/architecture/2026-12-08-nsh-shell-and-runtime-ownership.md`, `.agents/adr/proposed/architecture/2026-12-08-single-process-factory-runtime.md` |

Out of scope: tests (their impact is in §11), `apps/desktop`, the dsh upstream packages, and any measurement of the NSH runtime itself — that is plan Tasks 2/3. Everything about NSH here is quoted from the module, capability and nshm documentation; nothing was executed. Everything about this repository is read from the sources at the base commit.

### 1.2 Two-level derivation

**Level 1 — the scan population.** One bounded command:

```bash
rg -n --no-heading --glob '*.ts' --glob '*.js' --glob '*.mjs' \
   --glob '!*.test.ts' --glob '!*.spec.ts' --glob '!*.test.js' \
   'node:(sqlite|child_process|fs|fs/promises)|from ["'"'"'](fs|fs/promises|ws)["'"'"']|\bBuffer\b|\bprocess\.' \
   packages/hub/src packages/node/src
```

That is **241 matches on 230 lines across 46 files**. Normalized to one row per matching line per family present on it: **231 scan rows** (184 API lines, 47 lines that mention an API without using it).

| Family | Scan rows | API lines | Non-API lines | Files |
|---|---:|---:|---:|---:|
| `sqlite` | 9 | 3 | 6 | 5 |
| `child_process` | 8 | 8 | 0 | 8 |
| `fs` | 27 | 26 | 1 | 24 |
| `ws` | 1 | 1 | 0 | 1 |
| `buffer` | 39 | 38 | 1 | 13 |
| `process` | 147 | 108 | 39 | 32 |
| **Total** | **231** | **184** | **47** | **46** |

**Level 2 — the classified inventory.** A scan row on an import line names a file's API *surface*, not its uses, so each row is expanded to one classified row per symbol:

- an **import line** yields one row per imported symbol (`worktree.ts:3` → `rm`, `readdir`, `readFile`);
- any other line in a file that imports the family yields one row per symbol it uses (`worktree.ts:498` → `rm`);
- a line that mentions an API without using it yields one row of kind `artifact` with the family token as its symbol (a comment, a `"./process.ts"` specifier, a dsh config string literal).

That gives **299 classified rows over 70 symbol keys**, carrying exact site, family, symbol, class and replacement:

| Class | Rows | Meaning |
|---|---:|---|
| `R` | 164 | No TSX API can do it; a Rust nshm must own it |
| `A` | 47 | The API exists in a standard module with a different name, value or option; bounded TSX edit |
| `D` | 39 | `Buffer`, which is a global in NSH with the same API |
| `N` | 47 | Scan hit that is not an API use |
| `X` | 1 | Deleted transport |
| `H` | 1 | Code that runs inside dsh's own Node process |

Family totals of the classified rows: `process` 147, `fs` 92, `buffer` 40, `child_process` 10, `sqlite` 9, `ws` 1.

### 1.3 Row grammar and legend

- **Site** — `path:line`, resolved against the base commit.
- **Symbol** — the exact identifier as it appears on that line (`sat`) or, for an import-block tail, the specifier it closes (`node:fs`).
- **Kind** — `row` for an API use, `artifact` for a scan hit that is not one.
- **Class** — the six codes above.
- **Replacement** — the NSH module or Rust method that owns the row, or `—` for `N`/`H`.
- **Effort bands:** `S` ≤ 0.5 agent session, `M` 1–2, `L` 3–5, per crate or batch.
- **Confidence:** counts, paths and lines are *measured*; NSH behaviour is *documented* (not executed); crate boundaries, effort and batch order are *proposed*.

## 2. Headline findings

1. **The port touches almost everything.** 46 files produce 231 scan rows, which expand to 299 classified rows over 70 symbol keys. 164 of those rows are Rust work and 47 are one-line TSX edits; 39 are `Buffer` and need nothing.
2. **`node:sqlite` has no counterpart.** The eleven standard modules are `buffer`, `crypto`, `path`, `url`, `zlib`, `os`, `console`, `fs/promises`, `process`, `net`, `websocket`. There is no SQLite module, so all three store owners are Rust (`rusqlite` in `mstar-store`). This validates the shell ADR's "state store in Rust" and contradicts its "domain logic in the shell's own TypeScript" for everything that reads a store synchronously: `packages/node/src/workspace/*` is synchronous by construction (`DatabaseSync`), and its callers depend on that (`settlePendingEscalation`, the `Atomics.wait` sleep in `workspace/factory-tools.ts:259-262`).
3. **Synchronous filesystem access is unavailable, not merely different.** NSH exposes `fs/promises` only; there is no `fs` module. 23 files import `node:fs` and call the synchronous API (81 classified rows; four more rows are import-block tails).
4. **`fs/promises` is a strict subset, and `rm` is missing.** The module exports `readFile`, `writeFile`, `readdir`, `exists`, `mkdir`, `rename`, `unlink`, `rmdir`, `stat`, `lstat`, `readlink`. `packages/node/src/workspace/worktree.ts:3` imports `rm` and calls it at `worktree.ts:498` and `worktree.ts:528` with `{ recursive: true, force: true }` to remove a worktree tree; that call has **no** NSH counterpart and needs `mstar-fs.removeTree` (§5.1, §9). The other `fs/promises` symbols (`readFile`, `writeFile`, `readdir`, `mkdir`) do port directly.
5. **`process.execPath` is the most consequential unsupported API.** 12 runtime rows in 8 files (plus 5 doc comments that name it) use it as *the Node interpreter* to relaunch Node programs — dsh itself, the MCP stdio entry, the console materializer, the SDK runner. NSH has no "the current Node binary": the code in the VM is not Node. Every one of those launches stays a child process (dsh is Node and cannot be removed), so the interpreter becomes the path of the Node that onboarding installed (I-000294), and the launcher is Rust. *Whether that path could instead be named in a static `process.execute` grant is unproven — see §9.*
6. **The rest of `process` is absent rather than different.** `pid` 14, `argv` 5, `exitCode` 6, `stdout` 3, `stderr` 9, `stdin` 1, `hrtime` 1, `on`/`off`/`removeListener` 11, `kill` 2, `cwd` 2 — 54 rows with no TSX equivalent. `process.exit` (12 rows) exists but means "close the app surface" behind a `"exit": true` grant, which is not a process exit and must not be reachable from a request path.
7. **A second, independent reason for a Rust supervisor: the limits.** `OUTPUT_LIMIT_BYTES` is 64 MiB per stream; NSH `process.run` captures 8 MiB per stream and `lines: true` bounds a line at 8 MiB. The current bounds are not expressible in TSX, whatever the grant question in finding 5 resolves to.
8. **`process.platform` ports as an adaptation.** NSH reports `macos`, `windows`, `linux`, `ios`, `android` (Rust's `std::env::consts::OS`), not Node's `darwin`/`win32`. 13 rows compare against Node spellings, and `NodeJS.Platform` appears in five exported signatures.
9. **`ws` is client-only in NSH.** The global `WebSocket` and the `websocket` module's `connect` are clients. `WebSocketServer` has no counterpart, and with `node:http`'s `createServer` it forms the gateway — `server.ts`, `ws.ts`, `token.ts`, `serve.ts` — that the single-process ADR deletes rather than ports.
10. **`Buffer` is a free port.** It is a global in NSH (LLRT) with `alloc`, `allocUnsafe`, `from`, `concat`, `byteLength`, `subarray` and `toString`, bounded by the VM heap (or 1 GiB). 39 rows across 12 files need no change, not even a specifier.
11. **21 rows in three files are not this port's business.** `dsh/profiles/factory-carrier-plugin.ts` (4), `dsh/profiles/factory-console-signin/index.js` (5) and `factory-mcp/server.ts` (12) execute inside dsh's Node process, launched from dsh's own composition tree. They stay JavaScript; what they need is the app-owned Node of I-000294.
12. **The Windows half of the supervisor is dead weight under a macOS-only plan** — the `taskkill` call site, the `win32` path namespace in `installer.ts`, the `where` probe in `env-probe.ts`, and the Windows branch of the process-group decision.

## 3. Classification

### 3.1 Families

| Family | Scan rows | Classified rows | Class | Documented NSH counterpart | Rust module |
|---|---:|---:|---|---|---|
| `sqlite` (`DatabaseSync`) | 3 | 3 | `R` | none | `mstar-store` (rusqlite) |
| `sqlite` (mentions) | 6 | 6 | `N` | — | — |
| `child_process` (`spawn`) | 1 | 2 | `R` | `process.spawn` exists but see §9 (grants, 8 MiB/32 children) | `mstar-proc.launch` |
| `child_process` (`execFile`, `execFileSync`, `spawnSync`) | 7 | 8 | `R` | `process.run` exists but see §9 | `mstar-proc.exec` |
| `fs` (`node:fs`, synchronous) | 23 | 81 | `R` | none: there is no `fs` module | `mstar-fs` |
| `fs` (import-block tails) | — | 4 | `R` | none | `mstar-fs` |
| `fs` (`readFile`, `writeFile`, `readdir`, `mkdir`) | 3 | 5 | `A` | `fs/promises`, direct | — |
| `fs` (`rm`) | 1 | 1 | `R` | **absent** from `fs/promises` | `mstar-fs.removeTree` |
| `fs` (mention) | 1 | 1 | `N` | — | — |
| `ws` (`WebSocketServer`) | 1 | 1 | `X` | client only | — |
| `buffer` | 39 | 39 | `D` | global `Buffer` (LLRT) | — |
| `buffer` (mention) | — | 1 | `N` | — | — |
| `process` (runtime) | 108 | 108 | `R` 65, `A` 42, `H` 1 | `process.*` subset | `mstar-proc` |
| `process` (mentions) | 39 | 39 | `N` | — | — |
| **Total** | **231** | **299** | | | |

The `process` split is exact in §3.2; the row counts here are the family rollup the checker re-derives.

### 3.2 Symbol contract

The class and replacement of every classified row are decided here, once per (family, symbol, kind). Appendix A cites this table; the verification in §13 requires every row's class and replacement to match it, and requires every row of this table to be used at least once.

Rows and files are counts the checker re-derives from the sources.

<!-- BEGIN SYMBOL CONTRACT -->
| Family | Symbol | Kind | Class | Replacement | Rows | Files |
|---|---|---|---|---|---:|---:|
| `buffer` | `Buffer` | artifact | N | — | 1 | 1 |
| `buffer` | `Buffer` | row | D | `Buffer` (NSH global) | 20 | 5 |
| `buffer` | `Buffer.alloc` | row | D | `Buffer` (NSH global) | 5 | 5 |
| `buffer` | `Buffer.allocUnsafe` | row | D | `Buffer` (NSH global) | 1 | 1 |
| `buffer` | `Buffer.byteLength` | row | D | `Buffer` (NSH global) | 6 | 5 |
| `buffer` | `Buffer.concat` | row | D | `Buffer` (NSH global) | 4 | 3 |
| `buffer` | `Buffer.from` | row | D | `Buffer` (NSH global) | 3 | 2 |
| `child_process` | `execFile` | row | R | `mstar-proc.exec` | 4 | 4 |
| `child_process` | `execFileSync` | row | R | `mstar-proc.exec` | 3 | 3 |
| `child_process` | `spawn` | row | R | `mstar-proc.launch` | 2 | 2 |
| `child_process` | `spawnSync` | row | R | `mstar-proc.exec` | 1 | 1 |
| `fs` | `Dir` | row | R | `mstar-fs.readdirEntries` | 1 | 1 |
| `fs` | `Stats` | row | R | `mstar-fs.stat` | 4 | 4 |
| `fs` | `accessSync` | row | R | `mstar-fs.access` | 1 | 1 |
| `fs` | `chmodSync` | row | R | `mstar-fs.chmod` | 1 | 1 |
| `fs` | `closeSync` | row | R | `mstar-fs.close` | 3 | 3 |
| `fs` | `constants` | row | R | `mstar-fs.constants` | 3 | 3 |
| `fs` | `copyFileSync` | row | R | `mstar-fs.copyFile` | 2 | 2 |
| `fs` | `existsSync` | row | R | `mstar-fs.exists` | 5 | 5 |
| `fs` | `fchmodSync` | row | R | `mstar-fs.chmod` | 1 | 1 |
| `fs` | `fstatSync` | row | R | `mstar-fs.stat` | 2 | 2 |
| `fs` | `linkSync` | row | R | `mstar-fs.link` | 2 | 2 |
| `fs` | `lstatSync` | row | R | `mstar-fs.lstat` | 5 | 5 |
| `fs` | `mkdir` | row | A | `fs/promises.mkdir` | 1 | 1 |
| `fs` | `mkdirSync` | row | R | `mstar-fs.mkdirp` | 8 | 8 |
| `fs` | `mkdtempSync` | row | R | `mstar-fs.mkdtemp` | 2 | 2 |
| `fs` | `node:fs` | artifact | N | — | 1 | 1 |
| `fs` | `node:fs` | row | R | `mstar-fs` (block tail) | 4 | 4 |
| `fs` | `openSync` | row | R | `mstar-fs.open` | 3 | 3 |
| `fs` | `opendirSync` | row | R | `mstar-fs.readdirEntries` | 1 | 1 |
| `fs` | `readFile` | row | A | `fs/promises.readFile` | 2 | 2 |
| `fs` | `readFileSync` | row | R | `mstar-fs.readText` | 6 | 6 |
| `fs` | `readSync` | row | R | `mstar-fs.readAt` | 2 | 2 |
| `fs` | `readdir` | row | A | `fs/promises.readdir` | 1 | 1 |
| `fs` | `readdirSync` | row | R | `mstar-fs.readdirEntries` | 1 | 1 |
| `fs` | `realpathSync` | row | R | `mstar-fs.realpath` | 11 | 11 |
| `fs` | `renameSync` | row | R | `mstar-fs.writeAtomic` | 2 | 2 |
| `fs` | `rm` | row | R | `mstar-fs.removeTree` | 1 | 1 |
| `fs` | `rmSync` | row | R | `mstar-fs.removeTree` | 4 | 4 |
| `fs` | `statSync` | row | R | `mstar-fs.stat` | 5 | 5 |
| `fs` | `symlinkSync` | row | R | `mstar-fs.symlink` | 1 | 1 |
| `fs` | `unlinkSync` | row | R | `mstar-fs.unlink` | 1 | 1 |
| `fs` | `writeFile` | row | A | `fs/promises.writeFile` | 1 | 1 |
| `fs` | `writeFileSync` | row | R | `mstar-fs.writeAtomic` | 4 | 4 |
| `process` | `process.` | artifact | N | — | 11 | 7 |
| `process` | `process.argv` | row | R | `mstar-proc.argv` | 5 | 5 |
| `process` | `process.cwd` | row | R | `mstar-proc.cwd` | 2 | 2 |
| `process` | `process.env` | artifact | N | — | 5 | 3 |
| `process` | `process.env` | row | A | `process.env` + `capabilities.process.env` | 17 | 13 |
| `process` | `process.execPath` | artifact | N | — | 5 | 4 |
| `process` | `process.execPath` | row | R | `mstar-proc.launch` + owned Node (I-000294) | 12 | 8 |
| `process` | `process.exit` | artifact | N | — | 3 | 2 |
| `process` | `process.exit` | row | R | `mstar-proc.exit` | 12 | 3 |
| `process` | `process.exitCode` | row | R | `mstar-proc.exit` | 6 | 6 |
| `process` | `process.hrtime` | artifact | N | — | 5 | 4 |
| `process` | `process.hrtime` | row | R | `mstar-proc.nowNs` | 1 | 1 |
| `process` | `process.kill` | row | R | `mstar-proc.terminate` | 2 | 1 |
| `process` | `process.off` | row | R | `mstar-proc.onSignal` | 2 | 1 |
| `process` | `process.on` | artifact | N | — | 1 | 1 |
| `process` | `process.on` | row | R | `mstar-proc.onSignal` | 7 | 3 |
| `process` | `process.pid` | row | R | `mstar-proc.pid` | 14 | 7 |
| `process` | `process.platform` | row | A | `process.platform` (`macos`) | 13 | 5 |
| `process` | `process.removeListener` | row | R | `mstar-proc.onSignal` | 2 | 1 |
| `process` | `process.stderr` | row | A | `console.error` | 9 | 4 |
| `process` | `process.stdin` | row | H | — (dsh profile child) | 1 | 1 |
| `process` | `process.stdout` | row | A | `console.log` | 3 | 3 |
| `process` | `process.ts` | artifact | N | — | 9 | 9 |
| `sqlite` | `DatabaseSync` | row | R | `mstar-store` (rusqlite) | 3 | 3 |
| `sqlite` | `node:sqlite` | artifact | N | — | 6 | 6 |
| `ws` | `WebSocketServer` | row | X | deleted (no NSH server) | 1 | 1 |
<!-- END SYMBOL CONTRACT -->

Three notes on the contract:

- `fs` `node:fs` appears twice: kind `row` are the four import-block tails (`} from "node:fs";`) whose names are on the block's head lines; kind `artifact` is the one comment that mentions `node:fs` (`snapshot.ts:944`).
- `process.` (trailing dot, kind `artifact`) is the eleven lines where the word "process." ends a sentence in prose; it is a scan artefact of the `\bprocess\.` token, not an API.
- `process.ts` (kind `artifact`) is the nine module specifiers `"./process.ts"` / `"./dsh/process.ts"` that the `process\.` token also matches.
- Kind `artifact` also covers the comment lines that *name* an API — `process.hrtime` (5), `process.env` (5), `process.execPath` (5), `process.exit` (3), `process.on` (1) — and the five dsh config string literals in `dsh/contract.ts`. Naming an API in prose is not using it, so those rows are `N`, not `R`.

### 3.3 Indirect consumers

Files whose migration is forced by a ported module even though they import no Node API of their own:

| Consumer | Import / re-export site | Forcing dependency |
|---|---|---|
| `packages/hub/src/foreman-child-lease.ts` | `foreman-child-lease.ts:5` — `import type { TreeState } from "./dsh/process.ts"` | `mstar-proc` types |
| `packages/hub/src/foreman-resident.ts` | `foreman-resident.ts:23` — `treeState`, `type TreeState` | `mstar-proc.treeState` |
| `packages/node/src/index.ts` | `node/src/index.ts:2` (lease), `node/src/index.ts:12` (intent log), `node/src/index.ts:34` (alarm log), `node/src/index.ts:50` (registry), `node/src/index.ts:51` (foreman archive) | the store's public surface |
| `packages/node/src/workspace/mount.ts` | `mount.ts:3` (`type LeaseDb`), `mount.ts:4` (`worktreeRootFor`) | `mstar-store`, `mstar-fs` |
| `packages/node/src/workspace/alarm-log.ts` | `alarm-log.ts:3` — `INTENT_CLAIM_TTL_MS`, `type FactoryNotepadDb` | `mstar-store` |
| `packages/node/src/workspace/factory-tools.ts` | `workspace/factory-tools.ts:10` (alarm log), `workspace/factory-tools.ts:25` (intent log) | `mstar-store`; the `Atomics.wait` sleep at `workspace/factory-tools.ts:259-262` |

Four more files both consume a ported module and own Node APIs, so they are already in Appendix A: `signin.ts:17` and `land.ts:10,11,18,20` (consumer side) and `install.ts:4`, `factory-notepad.ts:5,6` (both sides).

### 3.4 SQLite use surface

The handle type is `DatabaseSync` (3 sites, in Appendix A); its methods are the real surface. Measured counts of `.method(` lines per store file, production only:

| File | `.prepare(` | `.exec(` | `.close(` | `.run(` | `.get(` | `.all(` |
|---|---:|---:|---:|---:|---:|---:|
| `packages/node/src/workspace/lease.ts` | 9 | 15 | 3 | 3 | 5 | 1 |
| `packages/node/src/workspace/intent-log.ts` | 9 | 21 | 2 | 4 | 3 | 2 |
| `packages/node/src/workspace/alarm-log.ts` | 11 | 20 | 0 | 5 | 4 | 2 |
| `packages/node/src/workspace/factory-registry.ts` | 5 | 4 | 1 | 1 | 2 | 2 |
| `packages/node/src/workspace/foreman-archive.ts` | 32 | 25 | 0 | 11 | 15 | 5 |
| `packages/node/src/workspace/factory-notepad.ts` | 0 | 0 | 2 | 0 | 1 | 0 |

All of them are `R`: `mstar-store` exposes `open`, `exec`, `prepare`-equivalent statements, `close` and typed row projection. The `.exec(` counts include schema creation and `PRAGMA` statements.

### 3.5 Supplementary families outside the scan pattern

Recorded as measured facts, outside the §13 bound (they are not in the six named families):

| API | Imports | Files | Class | Note |
|---|---:|---:|---|---|
| `node:http` `createServer` | 4 | 4 | `X` | `server.ts`, `ws.ts`, `phase0.ts`, `alarms-routes.ts` (types). NSH has a `fetch` client and no HTTP server. |
| `node:stream` `Readable`/`Writable`/`PassThrough`/`Duplex` | 5 | 5 | `R`/`X` | NSH `ChildProcess` emits text events, not streams; `process.ts` builds its own byte capture from them. |
| `node:readline`, `node:string_decoder`, `node:module`, `node:os` (`tmpdir`, `userInfo`), `node:crypto` (`timingSafeEqual`), `node:path` (`win32`) | 9 | 9 | `R`/`A` | `readline`/`string_decoder` frame the SDK and console protocols; `createRequire` resolves a package path inside the console home; `win32` is the Windows path namespace. |

## 4. Per-file map

One row per file; `symbol @ line` is every classified row in Appendix A, grouped by family.

| Path | Classified rows (symbol @ line) | Classes |
|---|---|---|
| `packages/hub/src/cli.ts` | `fs`: realpathSync@2, readFile@3; `process`: process.env@166, process.stdout@241, process.argv@358, process.exitCode@369 | AR |
| `packages/hub/src/dev.ts` | `process`: process.exitCode@6 | R |
| `packages/hub/src/dsh/cli.ts` | `process`: process.env@274, process.env@277 | A |
| `packages/hub/src/dsh/contract.ts` | `process`: process.execPath@378, process.execPath@379, process.env@382, process.env@389, process.env@393 | N |
| `packages/hub/src/dsh/guard.ts` | `fs`: Stats@1, existsSync@1, realpathSync@1, statSync@1; `process`: process.ts@9, process.env@134, process.execPath@150, process.execPath@461 | ANR |
| `packages/hub/src/dsh/installer.ts` | `buffer`: Buffer.alloc@299, Buffer.allocUnsafe@299, Buffer.from@764; `fs`: Stats@2, closeSync@2, constants@2, copyFileSync@2, existsSync@2, fstatSync@2, lstatSync@2, mkdirSync@2, openSync@2, readFileSync@2, readSync@2, readdirSync@2, realpathSync@2, renameSync@2, rmSync@2, writeFileSync@2; `process`: process.ts@7, process.execPath@147, process.platform@148, process.platform@206, process.execPath@229, process.pid@542, process.env@559, process.@714, process.execPath@718, process.pid@971 | ADNR |
| `packages/hub/src/dsh/launch-overlay.ts` | `fs`: readFileSync@6, rmSync@6, symlinkSync@6, writeFileSync@6 | R |
| `packages/hub/src/dsh/managed-home.ts` | `buffer`: Buffer.byteLength@54, Buffer.alloc@83, Buffer@314; `fs`: Dir@2, Stats@2, closeSync@2, fchmodSync@2, fstatSync@2, linkSync@2, lstatSync@2, mkdirSync@2, mkdtempSync@2, openSync@2, opendirSync@2, readSync@2, realpathSync@2, renameSync@2, rmSync@2, statSync@2, writeFileSync@2; `process`: process.pid@372 | DR |
| `packages/hub/src/dsh/materialize-console.mjs` | `buffer`: Buffer.alloc@312; `fs`: node:fs@30; `process`: process.argv@34, process.env@39, process.env@46, process.env@48, process.on@53, process.pid@432, process.pid@433, process.stderr@485, process.stderr@486, process.exitCode@487 | ADR |
| `packages/hub/src/dsh/phase0.ts` | `buffer`: Buffer@384, Buffer@395, Buffer@396, Buffer@650, Buffer@653, Buffer.concat@665, Buffer@767, Buffer@772, Buffer@781; `child_process`: execFileSync@14; `fs`: node:fs@26; `process`: process.ts@47, process.exit@273, process.env@278, process.env@283, process.argv@287, process.exit@290, process.exit@295, process.exit@302, process.on@306, process.on@307, process.exit@313, process.exit@318, process.exit@326, process.exit@335, process.exit@345, process.@464, process.@1091, process.stdout@1235, process.off@1402, process.off@1403, process.exitCode@1448 | ADNR |
| `packages/hub/src/dsh/pin.ts` | `process`: process.execPath@62 | N |
| `packages/hub/src/dsh/process.ts` | `buffer`: Buffer@223, Buffer.concat@226, Buffer@233, Buffer@269, Buffer@270, Buffer.alloc@271, Buffer@281, Buffer@294, Buffer.concat@304; `child_process`: execFileSync@6, spawn@6; `process`: process.platform@92, process.platform@374, process.kill@389, process.platform@407, process.kill@408 | ADR |
| `packages/hub/src/dsh/profiles/factory-carrier-plugin.ts` | `process`: process.env@95, process.execPath@171, process.cwd@174, process.stderr@236 | AR |
| `packages/hub/src/dsh/profiles/factory-console-signin/index.js` | `fs`: readFileSync@3; `process`: process.@14, process.stdin@16, process.stdout@17, process.stderr@18 | AHNR |
| `packages/hub/src/dsh/profiles/pinned-runtime.ts` | `child_process`: spawnSync@6; `fs`: existsSync@7, readFileSync@7; `process`: process.env@47 | AR |
| `packages/hub/src/dsh/runner.ts` | `buffer`: Buffer.byteLength@274; `process`: process.ts@16, process.execPath@23, process.execPath@127 | DNR |
| `packages/hub/src/dsh/sdk-runner.ts` | `buffer`: Buffer@325, Buffer@333, Buffer@494; `process`: process.ts@29, process.execPath@108, process.hrtime@161, process.execPath@582, process.cwd@605 | DNR |
| `packages/hub/src/dsh/snapshot.ts` | `buffer`: Buffer.alloc@374; `fs`: node:fs@19, node:fs@944; `process`: process.ts@25, process.platform@146, process.execPath@486, process.env@678, process.pid@732, process.pid@1086, process.pid@1273 | ADNR |
| `packages/hub/src/dsh/test-snapshots.ts` | `fs`: copyFileSync@8, mkdirSync@8 | R |
| `packages/hub/src/dsh/working-set.ts` | `buffer`: Buffer@34, Buffer.byteLength@62, Buffer.byteLength@107 | DN |
| `packages/hub/src/env-probe.ts` | `child_process`: execFile@1, execFileSync@1; `process`: process.platform@104, process.platform@174, process.platform@405, process.platform@406, process.platform@418, process.platform@419 | AR |
| `packages/hub/src/factory-carrier.ts` | `process`: process.hrtime@194 | N |
| `packages/hub/src/factory-mcp/readiness.ts` | `process`: process.hrtime@36, process.hrtime@64 | N |
| `packages/hub/src/factory-mcp/receipts.ts` | `fs`: existsSync@12, linkSync@12, mkdirSync@12, readFileSync@12, unlinkSync@12, writeFileSync@12; `process`: process.hrtime@46, process.hrtime@51, process.pid@374, process.pid@418, process.pid@531 | NR |
| `packages/hub/src/factory-mcp/server.ts` | `fs`: realpathSync@13; `process`: process.env@62, process.exit@71, process.env@102, process.stderr@120, process.stderr@132, process.stderr@205, process.stderr@208, process.exit@237, process.argv@242, process.stderr@256, process.exitCode@257 | ANR |
| `packages/hub/src/foreman-child-lease.ts` | `process`: process.ts@5 | N |
| `packages/hub/src/foreman-resident.ts` | `process`: process.ts@23 | N |
| `packages/hub/src/serve.ts` | `fs`: accessSync@1, constants@1, mkdtempSync@1, readFileSync@1, realpathSync@1, rmSync@1, statSync@1; `process`: process.on@187, process.exit@194, process.on@225, process.on@226, process.env@802, process.exit@804, process.execPath@873, process.env@901, process.exit@902, process.on@908, process.on@909, process.removeListener@911, process.removeListener@912, process.exit@987, process.@1000 | ANR |
| `packages/hub/src/server.ts` | `buffer`: Buffer.byteLength@175, Buffer@204, Buffer@206, Buffer.concat@226 | D |
| `packages/hub/src/signin.ts` | `child_process`: spawn@6; `process`: process.ts@17, process.platform@51, process.execPath@536, process.execPath@560 | ANR |
| `packages/hub/src/state-dir.ts` | `fs`: chmodSync@1, mkdirSync@1; `process`: process.@14 | NR |
| `packages/hub/src/token.ts` | `buffer`: Buffer.from@95, Buffer.from@96; `fs`: node:fs@12; `process`: process.pid@44 | DR |
| `packages/hub/src/ws.ts` | `process`: process.@180; `ws`: WebSocketServer@3 | NX |
| `packages/node/src/cli/factory-tools.ts` | `fs`: realpathSync@2; `process`: process.argv@155, process.exitCode@166 | R |
| `packages/node/src/workspace/alarm-log.ts` | `sqlite`: node:sqlite@99 | N |
| `packages/node/src/workspace/charter.ts` | `child_process`: execFile@1; `fs`: mkdir@2, writeFile@2 | AR |
| `packages/node/src/workspace/factory-notepad.ts` | `fs`: closeSync@1, constants@1, lstatSync@1, openSync@1, realpathSync@1 | R |
| `packages/node/src/workspace/factory-registry.ts` | `fs`: realpathSync@1, statSync@1; `sqlite`: DatabaseSync@3, node:sqlite@21 | NR |
| `packages/node/src/workspace/factory-runtime-context.ts` | `fs`: Stats@1, existsSync@1, lstatSync@1, mkdirSync@1, realpathSync@1; `process`: process.env@102 | AR |
| `packages/node/src/workspace/factory-tools.ts` | `process`: process.@260, process.@273, process.@290, process.@577; `sqlite`: node:sqlite@260 | N |
| `packages/node/src/workspace/foreman-archive.ts` | `buffer`: Buffer.byteLength@786; `sqlite`: node:sqlite@67 | DN |
| `packages/node/src/workspace/install.ts` | `child_process`: execFile@1; `process`: process.env@32 | AR |
| `packages/node/src/workspace/intent-log.ts` | `fs`: mkdirSync@2; `sqlite`: DatabaseSync@4, node:sqlite@34 | NR |
| `packages/node/src/workspace/land.ts` | `process`: process.pid@227, process.pid@245 | R |
| `packages/node/src/workspace/lease.ts` | `fs`: mkdirSync@2; `sqlite`: DatabaseSync@4, node:sqlite@52 | NR |
| `packages/node/src/workspace/worktree.ts` | `child_process`: execFile@1; `fs`: lstatSync@2, realpathSync@2, statSync@2, readFile@3, readdir@3, rm@3 | AR |

## 5. Proposed Rust module boundaries

Three crates under the application's `ext/`, in the shape NSH documents: `#[module]` on a unit struct, `#[module] impl` with `pub async fn` methods TSX calls as promises, `blocking(…)` from `nsh_core::prelude` for filesystem and database work, and `#[native_module("<specifier>")]` at the root to register them.

These are boundaries, not implementations. Plan Task 3 proves the storage, process and large-file contracts against exactly this shape.

### 5.1 `mstar-fs` — synchronous filesystem and path identity

| Method (TSX) | Replaces (symbols from §3.2) | Why TSX cannot |
|---|---|---|
| `realpath(path) → string` | `realpathSync` (11 rows, 11 files) | `fs/promises` has no `realpath`; canonical-path equality is the containment model's basis |
| `stat` / `lstat` → `{size, mode, mtimeMs, ino, dev, kind}` | `statSync`, `lstatSync`, `fstatSync`, `Stats` | `fs/promises.stat` has no `ino`/`dev`; inode identity is how the console home is held |
| `readText` / `writeAtomic(path, text, mode?)` | `readFileSync`, `writeFileSync`, `renameSync` | no `chmod`, no `link`, no fd; `writeFile` caps at 8 MiB |
| `mkdirp(path, mode)` | `mkdirSync`, `chmodSync` | `fs/promises.mkdir` takes no mode |
| **`removeTree(path)`** | **`rm` (promises) and `rmSync`** | **`fs/promises` exports no `rm`**; `rmdir` removes one empty directory |
| `copyFile`, `link`, `symlink`, `chmod`, `unlink`, `access` | the same names in `node:fs` | absent from `fs/promises` |
| `mkdtemp(prefix)` | `mkdtempSync` | absent from `fs/promises` |
| `readdirEntries(path)` | `readdirSync`, `opendirSync`, `Dir` | exists, but caps at 10 000 names and returns no `Stats` |
| `readAt(fd, len, pos)` / `open` / `close` | `openSync`, `readSync`, `closeSync` | no fd API at all |
| `tmpdir()` | `os.tmpdir()` | `os` exports `platform`, `arch`, `homedir`, `EOL` only |

**`removeTree` must preserve the current cleanup semantics**, because `worktree.ts:498` and `worktree.ts:528` run it on worktree trees whose `.git` objects may be read-only:

- `recursive: true` — remove the whole subtree, not one empty directory;
- `force: true` — a missing path is success (`NotFound` is ignored, everything else is an error);
- clear read-only bits before unlinking a file, as `fs.rm` does, so a `chmod 0444` object does not fail the cleanup;
- never traverse a symlink: unlink the link itself, so a symlink planted in a worktree cannot redirect the delete outside it;
- report the first failure, not a partial-success summary, so the caller's residue accounting keeps working.

### 5.2 `mstar-store` — the durable state

`rusqlite` with bundled SQLite. The store is two files today (see §6); the crate opens either.

| Method | Replaces | Notes |
|---|---|---|
| `open(stateDir) → handle` | `openLeaseDb` (`lease.ts:138`) | `PRAGMA journal_mode = WAL`, `PRAGMA busy_timeout`, `CREATE TABLE IF NOT EXISTS` for its 12 tables |
| `openNotepad(factoryDir) → handle` | `openFactoryNotepadDb` (`intent-log.ts:147`) | WAL + busy timeout for `factory_intent_log`, `factory_alarm_log` |
| `exec(handle, sql, params) → rows` | `DatabaseSync.exec` and the prepared-statement path (§3.4) | typed row projection replaces the `Record<string, SQLOutputValue>` assertions |
| `migrate(handle)` | `migrateFactoryRegistry`, `migrateForemanArchive`, `upgradeIntentClaims` | table rebuilds that renumber `seq` must keep their existing order |

Two behaviours the port must not lose:

- `isBusy(cause)` keys on SQLite's numeric `errcode` (`SQLITE_BUSY`/`SQLITE_LOCKED`) to turn a lock conflict into a refusal. `rusqlite` exposes the same codes; the mapping is written once.
- `sleepSync` (`workspace/factory-tools.ts:259-262`) is `Atomics.wait` on a `SharedArrayBuffer`, used to poll a live claim against a deadline. Neither `SharedArrayBuffer` nor a blocking sleep is part of the NSH surface, so the wait becomes a `blocking` sleep in the crate (or an async poll). This is where the synchronous store's callers cannot stay synchronous.

### 5.3 `mstar-proc` — launch, supervision and the monotonic clock

Replaces `dsh/process.ts` (the only module that spawns today, 513 lines), the seven `execFile`/`execFileSync`/`spawnSync` rows and every `pid`/`hrtime`/`kill`/`cwd` row.

| Method | Replaces | Contract it must keep |
|---|---|---|
| `launch(command, args, {env, cwd, stdin, deadlineMs, signal}) → child` | `launchTree` (`process.ts:89`) | **the dsh child leads its own process group** (`process.ts:97`, `detached` on POSIX) so a deadline can end the whole tree; stdio captured under the 64 MiB bound; leader exit, stdio drain and descendant survival stay separate facts |
| `terminate(pid, signal)` | `terminateTree`, `process.kill` | `killpg(SIGKILL)`; on macOS the group, not just the leader |
| `children()` / `treeState(pid)` | `collectTree`, `awaitTreeGone`, `treeState` | `gone` / `alive` / `unverified`, so cleanup reports an unconfirmed survivor instead of deleting it |
| `exec(command, args, {env, cwd, deadlineMs})` | `execFile`, `execFileSync`, `spawnSync` | git, `sh -c 'command -v dsh'`, `npm root -g` |
| `pid()` | `process.pid` | staging names and lock files (retained); the land/lease record fields are re-derived in-process (see §12) |
| `nowNs()` | `process.hrtime.bigint()` | the monotonic anchor every receipt and landing proof compares against |
| `cwd()` | `process.cwd` | the dsh plugin default |

The child's environment is **not** the host's: NSH hands a child `PATH`, `HOME`, `USERPROFILE`, `SystemRoot`, `TEMP`, `TMP`, `TMPDIR`, `LANG`, `LC_*` plus the names the app grants. Rust runs with the app's own permissions, so the crate keeps the repository's allowlisted-environment contract exactly.

### 5.4 What stays TSX

| Stays | Why | Rows |
|---|---|---|
| `Buffer` byte handling | global in NSH, same API | 39 |
| `path` (`join`, `basename`, `dirname`, `resolve`, `isAbsolute`, `relative`, `sep`) | LLRT `path` | 29 import sites |
| `crypto.createHash`, `randomBytes`, `randomUUID`, `webcrypto` | `crypto` module | 12 import sites |
| `url.fileURLToPath`, `pathToFileURL` | `url` module | 7 import sites |
| `setTimeout` | `node:timers/promises` becomes the global | 1 |
| schema-agnostic domain logic over plain values | `packages/node/src/domain/**` imports no Node API | 0 |

### 5.5 What is deleted, not ported

`server.ts` (`node:http`), `ws.ts` (`WebSocketServer`), `token.ts` (`hub.token` custody + `timingSafeEqual`), `serve.ts` (resident process, signal handlers, exit), `dev.ts` (vite-node entry), `env-probe.ts` (PATH probe), `materialize-console.mjs` (standalone fixture helper), and the Windows branch of `dsh/process.ts` (`taskkill`, the `win32` branch of the group decision).

### 5.6 Capability manifest inputs

Not a change in this task, but the inventory fixes what `nsh.json` must declare, which is what Tasks 2/3 prove:

- **`fs`** — `read`/`write` roots: `${dataDir}` (state, dsh home, factory roots) plus an explicit grant per worktree root the user chose. Whether a root can be added at runtime is unverified (residual risk 2).
- **`process.env`** — the variables read across the `process.env` rows: `MSTAR_HUB_STATE_DIR`, `MSTAR_DSH_HOME`, `MSTAR_FACTORY_DIR`, `MSTAR_FACTORY_MCP_ENTRY`, `MSTAR_FACTORY_ID`, `MSTAR_LOCK_DIR`, `TMPDIR`, `NODE_ENV`, `DSH_PHASE0_OUT`, `MSTAR_MATERIALIZE_OWNER`, `MSTAR_MATERIALIZE_HOOK`, `MSTAR_MATERIALIZE_SEAM`, `MSTAR_TEST_DSH_EXECUTABLE`, `DSH_PRIMARY_RUNTIME`.
- **`process.execute`** — **none proposed for TSX.** Every child launch moves to `mstar-proc`, which runs with the app's own permissions and needs no grant. Why the launcher is Rust is §5.3 (allowlisted environment, 64 MiB capture, process-group deadline, 32-child cap); whether a TSX grant *could* name the installed Node instead is unproven and is left to the spike (§9).
- **`network`** — **no TSX network grant**, but not because the application needs no network: onboarding downloads Node and dsh, and updates download a signed manifest. Per the shell ADR that traffic is made "by the application's own HTTP client rather than a browser", i.e. by Rust under the app's own trust, where no NSH capability applies. The boundary is therefore explicit: **TSX makes no network call; download/update traffic is Rust-owned and its policy is the application's own.** If a TSX `fetch` is ever introduced for the same purpose, it needs `network.hosts` (or an `http` rule) naming the exact hosts — the manifest must then record that grant instead of this boundary.
- **`application: true`** for tray, global shortcut, quit mode and launch-at-login; **`windows`** with a `normal` kind (and `overlay` when the pet lands). Neither is exercised by this inventory beyond the declarations the plan requires.

## 6. Store and schema ownership

Two SQLite files, fourteen tables, one writer each. No table crosses files today.

| File | Created by | Tables | Port owner |
|---|---|---|---|
| `<stateDir>/hub-state.sqlite` | `openLeaseDb` (`lease.ts:138`), WAL + `busy_timeout` | `factories` (`factory-registry.ts:18`), `leases`, `mounts`, `mount_holds`, `mount_claims` (`lease.ts:77-114`), `foreman_archive`, `foreman_wake_claims`, `foreman_identity_versions`, `foreman_episode_transitions`, `foreman_turn_claims`, `foreman_episode_processes`, `foreman_model_calls` (`foreman-archive.ts:128-168`) | `mstar-store` |
| `<factoryDir>/notepad.sqlite` | `openFactoryNotepadDb` (`intent-log.ts:147`), WAL + `busy_timeout` | `factory_intent_log` (`intent-log.ts:46`), `factory_alarm_log` (`alarm-log.ts:115`) | `mstar-store` |

Also measured: the registry is read **read-only** by an adapter with no write authority (`factory-registry.ts:120`), and both files enable WAL.

**The two files are a migration decision, not a contradiction.** The single-process ADR targets "one SQLite file owned by the application". Today there are two, split by ownership (Hub state versus the factory's own notepad), and merging them is a data-model change B2 must make deliberately: move the two notepad tables into the one file, keep the WAL and busy-timeout settings, and keep the notepad's per-factory scoping as a column rather than a file. The measurement records the starting point; it does not refute the target.

## 7. Process launch and supervision map

| Call site | Command | Purpose | Class | Replacement |
|---|---|---|---|---|
| `packages/hub/src/dsh/process.ts:93` | `spawn(command, args, {detached, stdio})` | the only supervised launch path | `R` | `mstar-proc.launch` |
| `packages/hub/src/dsh/process.ts:380` | `execFileSync("taskkill", …)` | Windows tree kill | `X` | deleted with the Windows branch |
| `packages/hub/src/dsh/phase0.ts:466` | `execFileSync("sh", ["-c", "command -v dsh"])` | resolve `dsh` on `PATH` | `X` | deleted: the ADR forbids probing; the interpreter is owned |
| `packages/hub/src/dsh/profiles/pinned-runtime.ts:37` | `spawnSync("npm", ["root", "-g"])` | find a global npm root | `X` | deleted: probing the user's environment |
| `packages/hub/src/env-probe.ts:104` | `execFileSync` / `execFile` | check that tools exist | `X` | deleted with `env-probe.ts` |
| `packages/node/src/workspace/charter.ts:14` | `execFile("git", …)` | charter commit | `R` | `mstar-proc.exec` |
| `packages/node/src/workspace/install.ts:74` | `execFile(…)` | install step | `R` | `mstar-proc.exec` |
| `packages/node/src/workspace/worktree.ts:16` | `execFile("git", ["-C", cwd, …])` | worktree operations | `R` | `mstar-proc.exec` |
| `packages/hub/src/signin.ts:560` | `launch(process.execPath, [executable, "--profile", …])` | run the console sign-in profile | `R` | `mstar-proc.launch` with the owned Node (I-000294); re-home is I-000301 |
| `packages/hub/src/dsh/installer.ts:229`, `installer.ts:718` | `launchTree(process.execPath, …)` | publish / version-probe a staged runtime | `R` | `mstar-proc.launch` |
| `packages/hub/src/dsh/runner.ts:127`, `sdk-runner.ts:582`, `snapshot.ts:486`, `guard.ts:150`, `guard.ts:461` | `launchTree(process.execPath, …)` | run dsh / the SDK smoke | `R` | `mstar-proc.launch` with the owned Node |

`process.execPath` is the common denominator of 8 of these 12 files. Its replacement is not an NSH API — it is **the path of the Node that onboarding installed**, held by the application and passed to `mstar-proc`. That is the I-000294 boundary and a hard prerequisite for B6.

## 8. Filesystem operation map

| Operation (Node) | Classified rows | NSH `fs/promises` | `mstar-fs` |
|---|---:|---|---:|
| `realpathSync` | 11 | — | ✓ |
| `readFileSync` 6, `writeFileSync` 4 | 10 | — | ✓ |
| `existsSync` 5, `statSync` 5, `lstatSync` 5, `fstatSync` 2, `Stats` 4 | 21 | partial (`exists`, `stat`, `lstat`; no `ino`/`dev`) | ✓ |
| `openSync` 3, `closeSync` 3, `readSync` 2, `opendirSync` 1, `Dir` 1 | 10 | — | ✓ |
| `mkdirSync` | 8 | partial (no mode) | ✓ |
| `renameSync` 2, `linkSync` 2, `symlinkSync` 1, `copyFileSync` 2, `unlinkSync` 1, `rmSync` 4, `mkdtempSync` 2, `accessSync` 1, `chmodSync` 1, `fchmodSync` 1, `constants` 3 | 20 | `rename`, `unlink`, `rmdir` only | ✓ |
| `readdirSync` 1, plus 4 import-block tails | 5 | `readdir` direct | ✓ |
| `readFile` 2, `writeFile` 1, `readdir` 1, `mkdir` 1 (promises) | 5 | ✓ | — |
| **`rm` (promises)** | **1 import + 2 call sites** | **absent** | **✓ `removeTree`** |

Limits that matter: `readFile` ≤ 64 MiB, `writeFile` ≤ 8 MiB, `readdir` ≤ 10 000 names (1 MiB), 1 024 operations in flight, 64 MiB of file data in flight. A 64 KiB chunked append stays under the per-call write bound, but the installer stages a tree of ≥ 1.4 GB (dsh plus its 96 top-level packages) and the evidence/fixture copies in `snapshot.ts` and `materialize-console.mjs` are unbounded trees — three more reasons those paths are Rust.

## 9. Unsupported APIs

| API | Status | Substitute |
|---|---|---|
| `node:sqlite` (`DatabaseSync`) | absent — not one of the eleven modules | `mstar-store` (rusqlite) |
| `node:fs` (synchronous) | absent — there is no `fs` module, only `fs/promises` | `mstar-fs` |
| **`fs/promises.rm`** | **absent from the module's export list** | **`mstar-fs.removeTree`** (§5.1) |
| `fs/promises.realpath`, `.chmod`, `.link`, `.copyFile`, `.mkdtemp`, `.open`/fd I/O, `.constants` | absent from the export list | `mstar-fs` |
| `ws` `WebSocketServer` | absent — NSH ships a WebSocket client | deleted transport; Rust `tokio-tungstenite` if a server is ever needed |
| `node:http` `createServer` | absent — `fetch` client only | deleted transport |
| `process.execPath` | absent | the owned Node path, passed to `mstar-proc` (I-000294) |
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
| `process.run` capture 8 MiB/stream, `spawn` line 8 MiB, 32 children/VM, 1 MiB pending stdin | bounded | `mstar-proc` keeps the 64 MiB bound |

**One open question, deliberately unproven — `process.execute` and the installed Node.** Two documented facts exist: (a) `process.execute` matches command strings exactly (`git` and `/usr/bin/git` are separate grants) and bare commands resolve through the host's `PATH`; (b) `${dataDir}` and `${pluginDir}` expansion is documented for `fs` roots, and **not** for `process.execute`. From those, this inventory does **not** conclude that a data-dir-resident Node can never be granted. Three alternatives remain unevaluated:

1. an undocumented `${dataDir}` expansion for `process.execute` (the grant table is documented per key, so absence of a mention is not proof of absence);
2. a stable absolute install path outside the data directory that the grant can name — excluded by the *plan's* constraint that no Node is bundled in the package, not by NSH;
3. a granted wrapper executable that re-executes the owned Node — no documented rule forbids it, and none guarantees it.

What is proven is narrower and sufficient: TSX `process.spawn`/`run` caps capture at 8 MiB per stream, caps a VM at 32 children, bounds pending stdin at 1 MiB, and gives the app no per-child process-group kill. The current contract needs 64 MiB capture and whole-tree termination. **The Rust launcher is proposed on those grounds; the grant-path question is deferred to plan Task 2 as a measured question.**

## 10. Migration batches

Dependency-ordered. Each batch is mergeable and testable on its own; exit criteria apply to **surviving NSH code** — the three dsh-hosted files (§3.3) stay JavaScript and are excluded from every "no import remains" criterion.

| Batch | Content | Depends on | Effort | Exit criterion |
|---|---|---|---|---|
| **B0** | NSH scaffold, `nsh.json` capabilities, generated `.nsh/types`, `process.platform` vocabulary and `process.env` grants in the surviving TSX | — | S | `nsh check` passes on the scaffold; the manifest matches §5.6, including the recorded *no-TSX-network* boundary with Rust-owned download/update traffic (not a claim that the application needs no network) |
| **B1** | `mstar-fs`: the 81 synchronous `fs` rows, the 4 block tails, the 5 promise-symbol rows, and `rm` → `removeTree` | B0 | L | No `node:fs` import remains in surviving NSH code; `worktree.ts` cleanup passes its existing residue tests |
| **B2** | `mstar-store`: the 3 `DatabaseSync` rows and the §3.4 method surface, the two files merged into the one-file target (§6), WAL, busy timeout, migrations, typed rows | B1 (canonical paths, mkdir) | L | The schema opens, a transaction commits and survives reopen, the merged file carries all fourteen tables, and the store tests stay green |
| **B3** | `mstar-proc`: `dsh/process.ts`, `guard`, `installer`, `runner`, `sdk-runner`, `snapshot`, the `git` call sites, `pid`/`hrtime`/`kill`/`cwd` | B1 | L | A child launches with an explicit environment under the 64 MiB capture bound, and no descendant survives termination |
| **B4** | Delete the gateway: `server.ts`, `ws.ts`, `token.ts`, `serve.ts`, `dev.ts`, `env-probe.ts` | B2 (state dir survives) | M | No listener, no token file, no HTTP/WS import in surviving code; the bus is in-process (I-000297) |
| **B5** | Entry points: `exit`/`argv`/`exitCode`/`stdout`/`stderr`/signals, `readline`, `string_decoder`, `module` | B3 | M | The host owns lifecycle: tray quit, explicit quit mode, no `process.exit` on a request path in surviving code |
| **B6** | Node-dependent children: dsh, SDK smoke, MCP entry, console sign-in, installer probe — re-point at the owned Node | B3 **and I-000294** | L | dsh launches as `<installed node> <DSH_HOME>/…/lib/bin.js` under the allowlisted environment; sign-in re-homing is I-000301 |
| **B7** | Cleanup: drop the `ws` dependency, delete `.mjs` helpers and the Windows branch, remove the last `node:*` imports from the app's TSX | B1–B6 | S | The application TSX imports only the eleven standard modules and its own nshms |

Order rationale: `mstar-fs` is a leaf and unblocks the store and the supervisor; `mstar-store` precedes transport deletion because the state directory outlives the listener; `mstar-proc` precedes the Node-dependent launches because every one needs the supervision contract; the CLI/lifecycle reshape precedes the dsh launch because the current launch path exits the process on failure.

## 11. Test impact

Out of scope for the production count, but the inventory changes what the tests can be:

- 89 files match the broad pattern once tests are included; they exercise exactly the seams this inventory replaces (`TreeSeams`, the `snapshot.ts:944` filesystem seam, `EscalationClock`).
- Those seams survive as Rust seams: `TreeSeams` becomes `mstar-proc`'s injectable platform/kill pair; `EscalationClock` becomes an injectable clock in `mstar-store`.
- The store tests (`lease.test.ts`, `intent-log.test.ts`, `foreman-archive.test.ts`, `factory-registry.test.ts`, `alarm-log.test.ts`) are B2's real acceptance surface: they must keep passing, which is only possible if the schema, WAL and busy-timeout behaviour survive the merge.
- `worktree.test.ts` is B1's acceptance surface for `removeTree`: it already asserts residue behaviour after cleanup.
- No test is added by this task; plan Task 3 proves the contracts with `cargo test` plus an NSH integration test.

## 12. ADR findings

Against the shell ADR (`2026-12-08-nsh-shell-and-runtime-ownership.md`) and the single-process ADR (`2026-12-08-single-process-factory-runtime.md`). Both stay `proposed`; this section neither promotes nor edits them.

| ADR statement | Verdict | Evidence |
|---|---|---|
| "What needs the platform — the state store, the supervision of dsh children, git and worktree operations, `hc` calls, Mindcore — lives in Rust module crates" | **Validated, and the list is longer** | No TSX API exists for the store (3 `DatabaseSync` rows plus its method surface), the synchronous filesystem (81 rows), or `pid`/`hrtime`/`kill`/`cwd`/signal handling (30 rows) |
| "The interface and the factory's domain logic are written in the shell's own TypeScript" | **Contradicted in part** | The node workspace is synchronous by construction and its callers depend on that (`Atomics.wait` polling, immediate claim refusal); only the schema-agnostic domain types (`packages/node/src/domain/**`) port unchanged |
| "dsh is launched as `<installed node> <DSH_HOME>/…/lib/bin.js`, bypassing its shebang, under an allowlisted environment" | **Validated as the launch contract; the launcher is Rust** | The environment allowlist, 64 MiB capture, 32-child cap and whole-tree termination are not expressible in TSX (§9) |
| "Never probes the user's environment for a Node and never reuses one" | **Validated — and it names 3 files to delete** | `env-probe.ts`, `dsh/profiles/pinned-runtime.ts` (`npm root -g`), `dsh/phase0.ts` (`sh -c 'command -v dsh'`) |
| "No local gateway … no bearer, no origin allowlist, no `hub.token`, no fixed port" | **Validated exactly** | `server.ts` (its `node:http` listener and 4 `Buffer` rows), `ws.ts` (1 `ws` row), `token.ts` (4 rows), `serve.ts` (16 rows); nothing else depends on the listener |
| "No node channel and no re-adoption … no `detached` process group, no `node.sock`, no pid/epoch recovery of a surviving node" | **Validated for the factory node; it does not touch dsh children** | No node supervisor, socket or re-adoption exists in these trees; the residue is `process.pid` in staging names and land/lease records (14 rows) and the lease epoch column. The `detached` group at `process.ts:97` belongs to the **supervised dsh child**, which the same ADR retains — it moves to `mstar-proc` unchanged |
| "Durable state remains one SQLite file owned by the application" | **Migration decision, not a contradiction** | Two files and fourteen tables today (§6); B2 merges the notepad tables into the one file. The ADR states the target; the measurement states the starting point |
| "The pet and the console are windows of the same process and read the bus directly" | **Consistent, not exercised here** | The console's current data path is the WebSocket in `ws.ts`; its replacement is I-000297, outside this inventory |

Two findings the ADRs do not mention:

1. **The Windows half of the supervisor is dead weight under a macOS-only plan** — the `taskkill` call site, the `win32` path namespace, the `where` probe, and the Windows branch of the process-group decision. That also removes `NodeJS.Platform` from two exported signatures.
2. **Three files (21 rows) are not NSH code** — two dsh plugins and the MCP stdio server run inside dsh's Node. Treating them as port work would overstate the effort and understate the I-000294 dependency.

## 13. Verification

**Mode:** scoped-check. **Population:** the six-family scan over `packages/hub/src` and `packages/node/src`, production sources only. **Pass condition:** every derived row is in the report with the contract's class and replacement, no report row is missing from the sources, every symbol occurs on its cited line, the contract's counts match the derivation, and every prose `path:line` citation resolves.

### 13.1 Result

- 231 scan rows over 46 files expand to **299 classified rows** over **70 symbol keys**; the class split is `R` 164, `A` 47, `D` 39, `N` 47, `X` 1, `H` 1.
- The report's per-file map, symbol contract and Appendix A are all re-derived from the sources by the check below; 0 unexplained differences.
- Every cited `path:line` and `path:N-M` in the prose resolves at the base commit.

### 13.2 The reproducible check

Run from the worktree root. It derives the inventory from the sources, parses §3.2 and Appendix A out of this file, and fails on any disagreement — a missing row, an extra row, a class or replacement that differs from the contract, a symbol that is not on its cited line, a count that has drifted, or a citation that does not resolve.

Dependencies: `rg`, `awk`. Output on success: `OK 299 classified rows, 70 symbol keys, <n> citations, 0 differences`.

```bash
cd "$(git rev-parse --show-toplevel)"
REPORT=docs/research/native-shell-port-inventory.md
WORK=$(mktemp -d)

cat > "$WORK/check.awk" <<'AWK'
# Validates the report's classified inventory against the sources.
#   argv: <report.md> <lines.txt>   (lines.txt = `rg -n ''` over the production trees)
BEGIN {
  FS=":"
  SCAN = "node:(sqlite|child_process|fs|fs/promises)|from [\"'](fs|fs/promises|ws)[\"']|(^|[^A-Za-z0-9_])Buffer([^A-Za-z0-9_]|$)|process\\."
  ns = split("closeSync copyFileSync existsSync fchmodSync fstatSync linkSync lstatSync mkdirSync mkdtempSync openSync opendirSync readFileSync readSync readdirSync realpathSync renameSync rmSync statSync symlinkSync unlinkSync writeFileSync accessSync chmodSync constants Stats Dir rm readFile writeFile readdir mkdir rename unlink rmdir stat lstat readlink exists", A, " ")
  ncp = split("execFileSync execFile spawnSync spawn", B, " ")
  nb = split("alloc allocUnsafe byteLength concat from subarray toString", C, " ")
  fails = 0
}
function trim(s) { gsub(/^[ \t]+|[ \t]+$/, "", s); return s }
function cell(line, i,   n, a) { n = split(line, a, "|"); return trim(a[i+1]) }
function unq(s) { gsub(/`/, "", s); return s }
FILENAME == report {
  if ($0 ~ /^<!-- BEGIN SYMBOL CONTRACT -->$/) { sect = "contract"; next }
  if ($0 ~ /^<!-- END SYMBOL CONTRACT -->$/)   { sect = ""; next }
  if ($0 ~ /^<!-- BEGIN CLASSIFIED ROWS -->$/) { sect = "rows"; next }
  if ($0 ~ /^<!-- END CLASSIFIED ROWS -->$/)   { sect = ""; next }
  reportline[++nrep] = $0; RSECT[nrep] = sect
  if (sect == "contract" && $0 ~ /^\| `/) {
    fam = unq(cell($0,1)); sym = unq(cell($0,2)); kind = unq(cell($0,3))
    cls = unq(cell($0,4)); rep = unq(cell($0,5))
    k = fam SUBSEP sym SUBSEP kind
    CCLS[k] = cls; CREP[k] = rep; CROWS[k] = cell($0,6) + 0; CFILES[k] = cell($0,7) + 0
    ncontract++
  }
  if (sect == "rows" && $0 ~ /^\| `packages\//) {
    site = unq(cell($0,1)); fam = unq(cell($0,2)); sym = unq(cell($0,3))
    ACLS[site SUBSEP fam SUBSEP sym] = unq(cell($0,4))
    AREP[site SUBSEP fam SUBSEP sym] = unq(cell($0,5))
    nappendix++
  }
  next
}
{
  line = $0
  p = index(line, ":"); if (!p) next
  path = substr(line, 1, p-1)
  rest = substr(line, p+1)
  q = index(rest, ":"); if (!q) next
  n = substr(rest, 1, q-1); if (n !~ /^[0-9]+$/) next
  content = substr(rest, q+1)
  total++; L[total] = content; P[total] = path; N[total] = n
  SITE[path ":" n] = content
  if (n + 0 > FMAX[path]) FMAX[path] = n + 0
  BASE[path] = 1
}
function emit(p, n, f, s, k,   key) {
  key = p ":" n SUBSEP f SUBSEP s SUBSEP k
  if (!(key in SEEN)) { SEEN[key] = 1; DROWS++; DK[key] = 1; DKA[p ":" n SUBSEP f SUBSEP s] = 1
    cnt[f SUBSEP s SUBSEP k]++
    CNT_FILE[f SUBSEP s SUBSEP k SUBSEP p] = 1 }
}
function artifact_symbol(f, c) {
  if (f == "sqlite") return "node:sqlite"
  if (f == "child_process") return "node:child_process"
  if (f == "buffer") return "Buffer"
  if (f == "fs") return (c ~ /node:fs\/promises/) ? "node:fs/promises" : "node:fs"
  if (f == "process") {
    if (c ~ /process\.ts["']/) return "process.ts"
    if (match(c, /process\.[A-Za-z_]+/)) return substr(c, RSTART, RLENGTH)
    return "process."
  }
  return f
}
function fail(msg) { FAILS++; if (FAILS <= 20) print "  FAIL " msg }
END {
  for (i = 1; i <= total; i++) if (index(L[i], "from \"node:fs")) HASFS[P[i]] = 1
  for (i = 1; i <= total; i++) {
    c = L[i]
    if (!(c ~ SCAN)) continue
    fams = ""
    if (c ~ /node:sqlite/) fams = fams " sqlite"
    if (c ~ /node:child_process/) fams = fams " child_process"
    if (c ~ /node:fs/ || c ~ /from ["']fs(\/promises)?["']/) fams = fams " fs"
    if (c ~ /from ["']ws["']/) fams = fams " ws"
    if (c ~ /(^|[^A-Za-z0-9_])Buffer([^A-Za-z0-9_]|$)/) fams = fams " buffer"
    if (c ~ /process\./) fams = fams " process"
    nf = split(fams, fa, " ")
    for (j = 1; j <= nf; j++) {
      f = fa[j]; if (f == "") continue
      emitted = 0
      isart = (c ~ /^[ \t]*(\/\/|\*|\/\*)/) || (f == "process" && c ~ /["'][^"']*process\.ts["']/) || (f == "process" && P[i] == "packages/hub/src/dsh/contract.ts")
      if (isart) { emit(P[i],N[i],f,artifact_symbol(f,c),"artifact"); continue }
      if (f == "sqlite") { if (c ~ /(^|[^A-Za-z0-9_])DatabaseSync([^A-Za-z0-9_]|$)/) { emit(P[i],N[i],f,"DatabaseSync","row"); emitted=1 } }
      else if (f == "child_process") {
        for (k = 1; k <= ncp; k++) { s = B[k]; if (c ~ ("(^|[^A-Za-z0-9_$.])" s "([^A-Za-z0-9_$]|$)")) { emit(P[i],N[i],f,s,"row"); emitted=1 } }
      }
      else if (f == "fs") {
        if (P[i] in HASFS) {
          for (k = 1; k <= ns; k++) { s = A[k]; if (c ~ ("(^|[^A-Za-z0-9_$.])" s "([^A-Za-z0-9_$]|$)")) { emit(P[i],N[i],f,s,"row"); emitted=1 } }
          if (!emitted && c ~ /from ["']node:fs(\/promises)?["']/) { emit(P[i],N[i],f,(c ~ /node:fs\/promises/) ? "node:fs/promises" : "node:fs","row"); emitted=1 }
        }
      }
      else if (f == "buffer") {
        dotted = 0
        for (k = 1; k <= nb; k++) { s = "Buffer." C[k]; if (index(c, s)) { emit(P[i],N[i],f,s,"row"); dotted=1 } }
        if (!dotted && (c ~ /(^|[^A-Za-z0-9_])Buffer([^A-Za-z0-9_]|$)/)) { emit(P[i],N[i],f,"Buffer","row"); emitted=1 }
        if (dotted) emitted = 1
      }
      else if (f == "ws") {
        if (c ~ /(^|[^A-Za-z0-9_])WebSocketServer([^A-Za-z0-9_]|$)/) { emit(P[i],N[i],f,"WebSocketServer","row"); emitted=1 }
        if (!emitted) { emit(P[i],N[i],f,"ws","artifact"); emitted=1 }
      }
      else if (f == "process") {
        if (c ~ /process\.ts["']/) { emit(P[i],N[i],f,"process.ts","artifact"); emitted=1 }
        else if (match(c, /process\.[A-Za-z_]+/)) { emit(P[i],N[i],f,substr(c,RSTART,RLENGTH),"row"); emitted=1 }
        else { emit(P[i],N[i],f,"process.","artifact"); emitted=1 }
      }
      if (!emitted) emit(P[i],N[i],f,artifact_symbol(f,c),"artifact")
    }
  }
  # 1. every derived row is in the report, with the contract's class and replacement
  for (key in DK) {
    split(key, part, SUBSEP)
    site = part[1]; f = part[2]; s = part[3]; kind = part[4]
    akey = site SUBSEP f SUBSEP s
    if (!(akey in ACLS)) { fail("missing classified row: " site " " f " " s); continue }
    ck = f SUBSEP s SUBSEP kind
    if (!(ck in CCLS)) { fail("symbol not in contract: " f " " s " (" kind ")"); continue }
    if (ACLS[akey] != CCLS[ck]) fail("class mismatch " site " " s ": table " ACLS[akey] " vs contract " CCLS[ck])
    if (AREP[akey] != CREP[ck]) fail("replacement mismatch " site " " s)
    if (index(SITE[site], s) == 0) fail("symbol not on cited line: " site " " s)
  }
  # 2. no fabricated appendix row
  for (key in ACLS) if (!(key in DKA)) fail("appendix row not in sources: " key)
  # 3. contract counts agree with the derivation, and every contract row is used
  for (ck in CCLS) {
    if (!(ck in cnt)) { fail("contract row unused: " ck); continue }
    if (CROWS[ck] != cnt[ck]) fail("row count drift " ck ": " CROWS[ck] " vs " cnt[ck])
    nfiles = 0
    for (fk in CNT_FILE) { split(fk, q2, SUBSEP); if (q2[1] SUBSEP q2[2] SUBSEP q2[3] == ck) nfiles++ }
    if (CFILES[ck] != nfiles) fail("file count drift " ck ": " CFILES[ck] " vs " nfiles)
  }
  # 4. every prose path:line citation resolves
  for (i = 1; i <= nrep; i++) {
    line = reportline[i]
    if (RSECT[i] != "") continue
    s = line
    while (match(s, /packages\/[A-Za-z0-9_.\/-]+\.(ts|js|mjs):[0-9]+(-[0-9]+)?/)) {
      ref = substr(s, RSTART, RLENGTH); s = substr(s, RSTART + RLENGTH)
      f = ref; sub(/:[0-9]+(-[0-9]+)?$/, "", f); n = ref; rng = n
      sub(/^.*:/, "", n); rng = n; sub(/-.*/, "", n); if (match(rng, /-[0-9]+$/)) { hi = substr(rng, RSTART+1); if (hi + 0 > n + 0) n = hi }
      if (!(f in FMAX)) fail("citation to unknown file: " ref)
      else if (n + 0 > FMAX[f]) fail("citation past EOF: " ref); else ncite++
    }
    s = line
    while (match(s, /`[A-Za-z0-9_-]+\.(ts|js|mjs):[0-9]+(-[0-9]+)?`/)) {
      ref = substr(s, RSTART, RLENGTH); s = substr(s, RSTART + RLENGTH)
      ref = unq(ref); base = ref; sub(/:[0-9]+(-[0-9]+)?$/, "", base); n = ref
      sub(/^.*:/, "", n); rng = n; sub(/-.*/, "", n); if (match(rng, /-[0-9]+$/)) { hi = substr(rng, RSTART+1); if (hi + 0 > n + 0) n = hi }
      hits = 0; target = ""
      for (p in BASE) if (p ~ ("/" base "$")) { hits++; target = p }
      if (hits == 0) fail("short citation to unknown file: " ref)
      else if (hits > 1) fail("ambiguous short citation: " ref)
      else if (n + 0 > FMAX[target]) fail("citation past EOF: " ref); else ncite++
    }
  }
  if (FAILS) { printf "FAIL %d differences (rows derived %d, report %d, symbols %d)\n", FAILS, DROWS, nappendix, ncontract; exit 1 }
  printf "OK %d classified rows, %d symbol keys, %d citations, 0 differences\n", nappendix, ncontract, ncite
}
AWK

rg -n --no-heading --glob '*.ts' --glob '*.js' --glob '*.mjs' \
   --glob '!*.test.ts' --glob '!*.spec.ts' --glob '!*.test.js' \
   '' packages/hub/src packages/node/src > "$WORK/lines.txt"

awk -v report="$REPORT" -f "$WORK/check.awk" "$REPORT" "$WORK/lines.txt"
```

## 14. Residual risk

1. **The store's synchronous contract is the biggest unknown.** `mstar-store` is `async` in TSX while callers depend on prompt refusal and a blocking poll; B2's exit criterion (the existing store tests) is necessary but may not be sufficient.
2. **`fs` grant widening is unverified.** A path outside the `fs.read`/`fs.write` roots rejects before any disk work, and every write root must be declared. Whether a root can be added at runtime for a user-chosen worktree is not established by the documentation read here; Task 2 must answer it.
3. **`process.execute` naming of the installed Node is unproven** (§9). Three alternatives remain unevaluated; the Rust launcher does not depend on the answer, but a future decision to move the launch back to TSX would.
4. **Update/download traffic has no inventory entry.** The shell ADR makes it Rust-owned; this inventory only records the boundary (§5.6). Its permissions and failure behaviour belong to I-000295, not here.
5. **NSH behaviour here is documentation, not observation.** No command in this task executed NSH; Tasks 2/3 must confirm the module list, the capability denials, `removeTree`'s read-only handling and the nshm Rust-call shape against the installed latest stable.

## Appendix A — classified call-site inventory

One row per (site, family, symbol), generated from the sources and validated by §13.2. The class and replacement of every row are fixed by §3.2.

<!-- BEGIN CLASSIFIED ROWS -->
| Site | Family | Symbol | Class | Replacement |
|---|---|---|---|---|
| `packages/hub/src/cli.ts:166` | `process` | `process.env` | A | `process.env` + `capabilities.process.env` |
| `packages/hub/src/cli.ts:2` | `fs` | `realpathSync` | R | `mstar-fs.realpath` |
| `packages/hub/src/cli.ts:241` | `process` | `process.stdout` | A | `console.log` |
| `packages/hub/src/cli.ts:3` | `fs` | `readFile` | A | `fs/promises.readFile` |
| `packages/hub/src/cli.ts:358` | `process` | `process.argv` | R | `mstar-proc.argv` |
| `packages/hub/src/cli.ts:369` | `process` | `process.exitCode` | R | `mstar-proc.exit` |
| `packages/hub/src/dev.ts:6` | `process` | `process.exitCode` | R | `mstar-proc.exit` |
| `packages/hub/src/dsh/cli.ts:274` | `process` | `process.env` | A | `process.env` + `capabilities.process.env` |
| `packages/hub/src/dsh/cli.ts:277` | `process` | `process.env` | A | `process.env` + `capabilities.process.env` |
| `packages/hub/src/dsh/contract.ts:378` | `process` | `process.execPath` | N | — |
| `packages/hub/src/dsh/contract.ts:379` | `process` | `process.execPath` | N | — |
| `packages/hub/src/dsh/contract.ts:382` | `process` | `process.env` | N | — |
| `packages/hub/src/dsh/contract.ts:389` | `process` | `process.env` | N | — |
| `packages/hub/src/dsh/contract.ts:393` | `process` | `process.env` | N | — |
| `packages/hub/src/dsh/guard.ts:1` | `fs` | `Stats` | R | `mstar-fs.stat` |
| `packages/hub/src/dsh/guard.ts:1` | `fs` | `existsSync` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/guard.ts:1` | `fs` | `realpathSync` | R | `mstar-fs.realpath` |
| `packages/hub/src/dsh/guard.ts:1` | `fs` | `statSync` | R | `mstar-fs.stat` |
| `packages/hub/src/dsh/guard.ts:134` | `process` | `process.env` | A | `process.env` + `capabilities.process.env` |
| `packages/hub/src/dsh/guard.ts:150` | `process` | `process.execPath` | R | `mstar-proc.launch` + owned Node (I-000294) |
| `packages/hub/src/dsh/guard.ts:461` | `process` | `process.execPath` | R | `mstar-proc.launch` + owned Node (I-000294) |
| `packages/hub/src/dsh/guard.ts:9` | `process` | `process.ts` | N | — |
| `packages/hub/src/dsh/installer.ts:147` | `process` | `process.execPath` | R | `mstar-proc.launch` + owned Node (I-000294) |
| `packages/hub/src/dsh/installer.ts:148` | `process` | `process.platform` | A | `process.platform` (`macos`) |
| `packages/hub/src/dsh/installer.ts:2` | `fs` | `Stats` | R | `mstar-fs.stat` |
| `packages/hub/src/dsh/installer.ts:2` | `fs` | `closeSync` | R | `mstar-fs.close` |
| `packages/hub/src/dsh/installer.ts:2` | `fs` | `constants` | R | `mstar-fs.constants` |
| `packages/hub/src/dsh/installer.ts:2` | `fs` | `copyFileSync` | R | `mstar-fs.copyFile` |
| `packages/hub/src/dsh/installer.ts:2` | `fs` | `existsSync` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/installer.ts:2` | `fs` | `fstatSync` | R | `mstar-fs.stat` |
| `packages/hub/src/dsh/installer.ts:2` | `fs` | `lstatSync` | R | `mstar-fs.lstat` |
| `packages/hub/src/dsh/installer.ts:2` | `fs` | `mkdirSync` | R | `mstar-fs.mkdirp` |
| `packages/hub/src/dsh/installer.ts:2` | `fs` | `openSync` | R | `mstar-fs.open` |
| `packages/hub/src/dsh/installer.ts:2` | `fs` | `readFileSync` | R | `mstar-fs.readText` |
| `packages/hub/src/dsh/installer.ts:2` | `fs` | `readSync` | R | `mstar-fs.readAt` |
| `packages/hub/src/dsh/installer.ts:2` | `fs` | `readdirSync` | R | `mstar-fs.readdirEntries` |
| `packages/hub/src/dsh/installer.ts:2` | `fs` | `realpathSync` | R | `mstar-fs.realpath` |
| `packages/hub/src/dsh/installer.ts:2` | `fs` | `renameSync` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/installer.ts:2` | `fs` | `rmSync` | R | `mstar-fs.removeTree` |
| `packages/hub/src/dsh/installer.ts:2` | `fs` | `writeFileSync` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/installer.ts:206` | `process` | `process.platform` | A | `process.platform` (`macos`) |
| `packages/hub/src/dsh/installer.ts:229` | `process` | `process.execPath` | R | `mstar-proc.launch` + owned Node (I-000294) |
| `packages/hub/src/dsh/installer.ts:299` | `buffer` | `Buffer.alloc` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/installer.ts:299` | `buffer` | `Buffer.allocUnsafe` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/installer.ts:542` | `process` | `process.pid` | R | `mstar-proc.pid` |
| `packages/hub/src/dsh/installer.ts:559` | `process` | `process.env` | A | `process.env` + `capabilities.process.env` |
| `packages/hub/src/dsh/installer.ts:7` | `process` | `process.ts` | N | — |
| `packages/hub/src/dsh/installer.ts:714` | `process` | `process.` | N | — |
| `packages/hub/src/dsh/installer.ts:718` | `process` | `process.execPath` | R | `mstar-proc.launch` + owned Node (I-000294) |
| `packages/hub/src/dsh/installer.ts:764` | `buffer` | `Buffer.from` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/installer.ts:971` | `process` | `process.pid` | R | `mstar-proc.pid` |
| `packages/hub/src/dsh/launch-overlay.ts:6` | `fs` | `readFileSync` | R | `mstar-fs.readText` |
| `packages/hub/src/dsh/launch-overlay.ts:6` | `fs` | `rmSync` | R | `mstar-fs.removeTree` |
| `packages/hub/src/dsh/launch-overlay.ts:6` | `fs` | `symlinkSync` | R | `mstar-fs.symlink` |
| `packages/hub/src/dsh/launch-overlay.ts:6` | `fs` | `writeFileSync` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/managed-home.ts:2` | `fs` | `Dir` | R | `mstar-fs.readdirEntries` |
| `packages/hub/src/dsh/managed-home.ts:2` | `fs` | `Stats` | R | `mstar-fs.stat` |
| `packages/hub/src/dsh/managed-home.ts:2` | `fs` | `closeSync` | R | `mstar-fs.close` |
| `packages/hub/src/dsh/managed-home.ts:2` | `fs` | `fchmodSync` | R | `mstar-fs.chmod` |
| `packages/hub/src/dsh/managed-home.ts:2` | `fs` | `fstatSync` | R | `mstar-fs.stat` |
| `packages/hub/src/dsh/managed-home.ts:2` | `fs` | `linkSync` | R | `mstar-fs.link` |
| `packages/hub/src/dsh/managed-home.ts:2` | `fs` | `lstatSync` | R | `mstar-fs.lstat` |
| `packages/hub/src/dsh/managed-home.ts:2` | `fs` | `mkdirSync` | R | `mstar-fs.mkdirp` |
| `packages/hub/src/dsh/managed-home.ts:2` | `fs` | `mkdtempSync` | R | `mstar-fs.mkdtemp` |
| `packages/hub/src/dsh/managed-home.ts:2` | `fs` | `openSync` | R | `mstar-fs.open` |
| `packages/hub/src/dsh/managed-home.ts:2` | `fs` | `opendirSync` | R | `mstar-fs.readdirEntries` |
| `packages/hub/src/dsh/managed-home.ts:2` | `fs` | `readSync` | R | `mstar-fs.readAt` |
| `packages/hub/src/dsh/managed-home.ts:2` | `fs` | `realpathSync` | R | `mstar-fs.realpath` |
| `packages/hub/src/dsh/managed-home.ts:2` | `fs` | `renameSync` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/managed-home.ts:2` | `fs` | `rmSync` | R | `mstar-fs.removeTree` |
| `packages/hub/src/dsh/managed-home.ts:2` | `fs` | `statSync` | R | `mstar-fs.stat` |
| `packages/hub/src/dsh/managed-home.ts:2` | `fs` | `writeFileSync` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/managed-home.ts:314` | `buffer` | `Buffer` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/managed-home.ts:372` | `process` | `process.pid` | R | `mstar-proc.pid` |
| `packages/hub/src/dsh/managed-home.ts:54` | `buffer` | `Buffer.byteLength` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/managed-home.ts:83` | `buffer` | `Buffer.alloc` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/materialize-console.mjs:30` | `fs` | `node:fs` | R | `mstar-fs` (block tail) |
| `packages/hub/src/dsh/materialize-console.mjs:312` | `buffer` | `Buffer.alloc` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/materialize-console.mjs:34` | `process` | `process.argv` | R | `mstar-proc.argv` |
| `packages/hub/src/dsh/materialize-console.mjs:39` | `process` | `process.env` | A | `process.env` + `capabilities.process.env` |
| `packages/hub/src/dsh/materialize-console.mjs:432` | `process` | `process.pid` | R | `mstar-proc.pid` |
| `packages/hub/src/dsh/materialize-console.mjs:433` | `process` | `process.pid` | R | `mstar-proc.pid` |
| `packages/hub/src/dsh/materialize-console.mjs:46` | `process` | `process.env` | A | `process.env` + `capabilities.process.env` |
| `packages/hub/src/dsh/materialize-console.mjs:48` | `process` | `process.env` | A | `process.env` + `capabilities.process.env` |
| `packages/hub/src/dsh/materialize-console.mjs:485` | `process` | `process.stderr` | A | `console.error` |
| `packages/hub/src/dsh/materialize-console.mjs:486` | `process` | `process.stderr` | A | `console.error` |
| `packages/hub/src/dsh/materialize-console.mjs:487` | `process` | `process.exitCode` | R | `mstar-proc.exit` |
| `packages/hub/src/dsh/materialize-console.mjs:53` | `process` | `process.on` | R | `mstar-proc.onSignal` |
| `packages/hub/src/dsh/phase0.ts:1091` | `process` | `process.` | N | — |
| `packages/hub/src/dsh/phase0.ts:1235` | `process` | `process.stdout` | A | `console.log` |
| `packages/hub/src/dsh/phase0.ts:14` | `child_process` | `execFileSync` | R | `mstar-proc.exec` |
| `packages/hub/src/dsh/phase0.ts:1402` | `process` | `process.off` | R | `mstar-proc.onSignal` |
| `packages/hub/src/dsh/phase0.ts:1403` | `process` | `process.off` | R | `mstar-proc.onSignal` |
| `packages/hub/src/dsh/phase0.ts:1448` | `process` | `process.exitCode` | R | `mstar-proc.exit` |
| `packages/hub/src/dsh/phase0.ts:26` | `fs` | `node:fs` | R | `mstar-fs` (block tail) |
| `packages/hub/src/dsh/phase0.ts:273` | `process` | `process.exit` | R | `mstar-proc.exit` |
| `packages/hub/src/dsh/phase0.ts:278` | `process` | `process.env` | A | `process.env` + `capabilities.process.env` |
| `packages/hub/src/dsh/phase0.ts:283` | `process` | `process.env` | A | `process.env` + `capabilities.process.env` |
| `packages/hub/src/dsh/phase0.ts:287` | `process` | `process.argv` | R | `mstar-proc.argv` |
| `packages/hub/src/dsh/phase0.ts:290` | `process` | `process.exit` | R | `mstar-proc.exit` |
| `packages/hub/src/dsh/phase0.ts:295` | `process` | `process.exit` | R | `mstar-proc.exit` |
| `packages/hub/src/dsh/phase0.ts:302` | `process` | `process.exit` | R | `mstar-proc.exit` |
| `packages/hub/src/dsh/phase0.ts:306` | `process` | `process.on` | R | `mstar-proc.onSignal` |
| `packages/hub/src/dsh/phase0.ts:307` | `process` | `process.on` | R | `mstar-proc.onSignal` |
| `packages/hub/src/dsh/phase0.ts:313` | `process` | `process.exit` | R | `mstar-proc.exit` |
| `packages/hub/src/dsh/phase0.ts:318` | `process` | `process.exit` | R | `mstar-proc.exit` |
| `packages/hub/src/dsh/phase0.ts:326` | `process` | `process.exit` | R | `mstar-proc.exit` |
| `packages/hub/src/dsh/phase0.ts:335` | `process` | `process.exit` | R | `mstar-proc.exit` |
| `packages/hub/src/dsh/phase0.ts:345` | `process` | `process.exit` | R | `mstar-proc.exit` |
| `packages/hub/src/dsh/phase0.ts:384` | `buffer` | `Buffer` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/phase0.ts:395` | `buffer` | `Buffer` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/phase0.ts:396` | `buffer` | `Buffer` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/phase0.ts:464` | `process` | `process.` | N | — |
| `packages/hub/src/dsh/phase0.ts:47` | `process` | `process.ts` | N | — |
| `packages/hub/src/dsh/phase0.ts:650` | `buffer` | `Buffer` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/phase0.ts:653` | `buffer` | `Buffer` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/phase0.ts:665` | `buffer` | `Buffer.concat` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/phase0.ts:767` | `buffer` | `Buffer` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/phase0.ts:772` | `buffer` | `Buffer` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/phase0.ts:781` | `buffer` | `Buffer` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/pin.ts:62` | `process` | `process.execPath` | N | — |
| `packages/hub/src/dsh/process.ts:223` | `buffer` | `Buffer` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/process.ts:226` | `buffer` | `Buffer.concat` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/process.ts:233` | `buffer` | `Buffer` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/process.ts:269` | `buffer` | `Buffer` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/process.ts:270` | `buffer` | `Buffer` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/process.ts:271` | `buffer` | `Buffer.alloc` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/process.ts:281` | `buffer` | `Buffer` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/process.ts:294` | `buffer` | `Buffer` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/process.ts:304` | `buffer` | `Buffer.concat` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/process.ts:374` | `process` | `process.platform` | A | `process.platform` (`macos`) |
| `packages/hub/src/dsh/process.ts:389` | `process` | `process.kill` | R | `mstar-proc.terminate` |
| `packages/hub/src/dsh/process.ts:407` | `process` | `process.platform` | A | `process.platform` (`macos`) |
| `packages/hub/src/dsh/process.ts:408` | `process` | `process.kill` | R | `mstar-proc.terminate` |
| `packages/hub/src/dsh/process.ts:6` | `child_process` | `execFileSync` | R | `mstar-proc.exec` |
| `packages/hub/src/dsh/process.ts:6` | `child_process` | `spawn` | R | `mstar-proc.launch` |
| `packages/hub/src/dsh/process.ts:92` | `process` | `process.platform` | A | `process.platform` (`macos`) |
| `packages/hub/src/dsh/profiles/factory-carrier-plugin.ts:171` | `process` | `process.execPath` | R | `mstar-proc.launch` + owned Node (I-000294) |
| `packages/hub/src/dsh/profiles/factory-carrier-plugin.ts:174` | `process` | `process.cwd` | R | `mstar-proc.cwd` |
| `packages/hub/src/dsh/profiles/factory-carrier-plugin.ts:236` | `process` | `process.stderr` | A | `console.error` |
| `packages/hub/src/dsh/profiles/factory-carrier-plugin.ts:95` | `process` | `process.env` | A | `process.env` + `capabilities.process.env` |
| `packages/hub/src/dsh/profiles/factory-console-signin/index.js:14` | `process` | `process.` | N | — |
| `packages/hub/src/dsh/profiles/factory-console-signin/index.js:16` | `process` | `process.stdin` | H | — (dsh profile child) |
| `packages/hub/src/dsh/profiles/factory-console-signin/index.js:17` | `process` | `process.stdout` | A | `console.log` |
| `packages/hub/src/dsh/profiles/factory-console-signin/index.js:18` | `process` | `process.stderr` | A | `console.error` |
| `packages/hub/src/dsh/profiles/factory-console-signin/index.js:3` | `fs` | `readFileSync` | R | `mstar-fs.readText` |
| `packages/hub/src/dsh/profiles/pinned-runtime.ts:47` | `process` | `process.env` | A | `process.env` + `capabilities.process.env` |
| `packages/hub/src/dsh/profiles/pinned-runtime.ts:6` | `child_process` | `spawnSync` | R | `mstar-proc.exec` |
| `packages/hub/src/dsh/profiles/pinned-runtime.ts:7` | `fs` | `existsSync` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/profiles/pinned-runtime.ts:7` | `fs` | `readFileSync` | R | `mstar-fs.readText` |
| `packages/hub/src/dsh/runner.ts:127` | `process` | `process.execPath` | R | `mstar-proc.launch` + owned Node (I-000294) |
| `packages/hub/src/dsh/runner.ts:16` | `process` | `process.ts` | N | — |
| `packages/hub/src/dsh/runner.ts:23` | `process` | `process.execPath` | N | — |
| `packages/hub/src/dsh/runner.ts:274` | `buffer` | `Buffer.byteLength` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/sdk-runner.ts:108` | `process` | `process.execPath` | N | — |
| `packages/hub/src/dsh/sdk-runner.ts:161` | `process` | `process.hrtime` | N | — |
| `packages/hub/src/dsh/sdk-runner.ts:29` | `process` | `process.ts` | N | — |
| `packages/hub/src/dsh/sdk-runner.ts:325` | `buffer` | `Buffer` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/sdk-runner.ts:333` | `buffer` | `Buffer` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/sdk-runner.ts:494` | `buffer` | `Buffer` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/sdk-runner.ts:582` | `process` | `process.execPath` | R | `mstar-proc.launch` + owned Node (I-000294) |
| `packages/hub/src/dsh/sdk-runner.ts:605` | `process` | `process.cwd` | R | `mstar-proc.cwd` |
| `packages/hub/src/dsh/snapshot.ts:1086` | `process` | `process.pid` | R | `mstar-proc.pid` |
| `packages/hub/src/dsh/snapshot.ts:1273` | `process` | `process.pid` | R | `mstar-proc.pid` |
| `packages/hub/src/dsh/snapshot.ts:146` | `process` | `process.platform` | A | `process.platform` (`macos`) |
| `packages/hub/src/dsh/snapshot.ts:19` | `fs` | `node:fs` | R | `mstar-fs` (block tail) |
| `packages/hub/src/dsh/snapshot.ts:25` | `process` | `process.ts` | N | — |
| `packages/hub/src/dsh/snapshot.ts:374` | `buffer` | `Buffer.alloc` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/snapshot.ts:486` | `process` | `process.execPath` | R | `mstar-proc.launch` + owned Node (I-000294) |
| `packages/hub/src/dsh/snapshot.ts:678` | `process` | `process.env` | A | `process.env` + `capabilities.process.env` |
| `packages/hub/src/dsh/snapshot.ts:732` | `process` | `process.pid` | R | `mstar-proc.pid` |
| `packages/hub/src/dsh/snapshot.ts:944` | `fs` | `node:fs` | N | — |
| `packages/hub/src/dsh/test-snapshots.ts:8` | `fs` | `copyFileSync` | R | `mstar-fs.copyFile` |
| `packages/hub/src/dsh/test-snapshots.ts:8` | `fs` | `mkdirSync` | R | `mstar-fs.mkdirp` |
| `packages/hub/src/dsh/working-set.ts:107` | `buffer` | `Buffer.byteLength` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/working-set.ts:34` | `buffer` | `Buffer` | N | — |
| `packages/hub/src/dsh/working-set.ts:62` | `buffer` | `Buffer.byteLength` | D | `Buffer` (NSH global) |
| `packages/hub/src/env-probe.ts:1` | `child_process` | `execFile` | R | `mstar-proc.exec` |
| `packages/hub/src/env-probe.ts:1` | `child_process` | `execFileSync` | R | `mstar-proc.exec` |
| `packages/hub/src/env-probe.ts:104` | `process` | `process.platform` | A | `process.platform` (`macos`) |
| `packages/hub/src/env-probe.ts:174` | `process` | `process.platform` | A | `process.platform` (`macos`) |
| `packages/hub/src/env-probe.ts:405` | `process` | `process.platform` | A | `process.platform` (`macos`) |
| `packages/hub/src/env-probe.ts:406` | `process` | `process.platform` | A | `process.platform` (`macos`) |
| `packages/hub/src/env-probe.ts:418` | `process` | `process.platform` | A | `process.platform` (`macos`) |
| `packages/hub/src/env-probe.ts:419` | `process` | `process.platform` | A | `process.platform` (`macos`) |
| `packages/hub/src/factory-carrier.ts:194` | `process` | `process.hrtime` | N | — |
| `packages/hub/src/factory-mcp/readiness.ts:36` | `process` | `process.hrtime` | N | — |
| `packages/hub/src/factory-mcp/readiness.ts:64` | `process` | `process.hrtime` | N | — |
| `packages/hub/src/factory-mcp/receipts.ts:12` | `fs` | `existsSync` | R | `mstar-fs.exists` |
| `packages/hub/src/factory-mcp/receipts.ts:12` | `fs` | `linkSync` | R | `mstar-fs.link` |
| `packages/hub/src/factory-mcp/receipts.ts:12` | `fs` | `mkdirSync` | R | `mstar-fs.mkdirp` |
| `packages/hub/src/factory-mcp/receipts.ts:12` | `fs` | `readFileSync` | R | `mstar-fs.readText` |
| `packages/hub/src/factory-mcp/receipts.ts:12` | `fs` | `unlinkSync` | R | `mstar-fs.unlink` |
| `packages/hub/src/factory-mcp/receipts.ts:12` | `fs` | `writeFileSync` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/factory-mcp/receipts.ts:374` | `process` | `process.pid` | R | `mstar-proc.pid` |
| `packages/hub/src/factory-mcp/receipts.ts:418` | `process` | `process.pid` | R | `mstar-proc.pid` |
| `packages/hub/src/factory-mcp/receipts.ts:46` | `process` | `process.hrtime` | N | — |
| `packages/hub/src/factory-mcp/receipts.ts:51` | `process` | `process.hrtime` | R | `mstar-proc.nowNs` |
| `packages/hub/src/factory-mcp/receipts.ts:531` | `process` | `process.pid` | R | `mstar-proc.pid` |
| `packages/hub/src/factory-mcp/server.ts:102` | `process` | `process.env` | A | `process.env` + `capabilities.process.env` |
| `packages/hub/src/factory-mcp/server.ts:120` | `process` | `process.stderr` | A | `console.error` |
| `packages/hub/src/factory-mcp/server.ts:13` | `fs` | `realpathSync` | R | `mstar-fs.realpath` |
| `packages/hub/src/factory-mcp/server.ts:132` | `process` | `process.stderr` | A | `console.error` |
| `packages/hub/src/factory-mcp/server.ts:205` | `process` | `process.stderr` | A | `console.error` |
| `packages/hub/src/factory-mcp/server.ts:208` | `process` | `process.stderr` | A | `console.error` |
| `packages/hub/src/factory-mcp/server.ts:237` | `process` | `process.exit` | R | `mstar-proc.exit` |
| `packages/hub/src/factory-mcp/server.ts:242` | `process` | `process.argv` | R | `mstar-proc.argv` |
| `packages/hub/src/factory-mcp/server.ts:256` | `process` | `process.stderr` | A | `console.error` |
| `packages/hub/src/factory-mcp/server.ts:257` | `process` | `process.exitCode` | R | `mstar-proc.exit` |
| `packages/hub/src/factory-mcp/server.ts:62` | `process` | `process.env` | N | — |
| `packages/hub/src/factory-mcp/server.ts:71` | `process` | `process.exit` | N | — |
| `packages/hub/src/foreman-child-lease.ts:5` | `process` | `process.ts` | N | — |
| `packages/hub/src/foreman-resident.ts:23` | `process` | `process.ts` | N | — |
| `packages/hub/src/serve.ts:1` | `fs` | `accessSync` | R | `mstar-fs.access` |
| `packages/hub/src/serve.ts:1` | `fs` | `constants` | R | `mstar-fs.constants` |
| `packages/hub/src/serve.ts:1` | `fs` | `mkdtempSync` | R | `mstar-fs.mkdtemp` |
| `packages/hub/src/serve.ts:1` | `fs` | `readFileSync` | R | `mstar-fs.readText` |
| `packages/hub/src/serve.ts:1` | `fs` | `realpathSync` | R | `mstar-fs.realpath` |
| `packages/hub/src/serve.ts:1` | `fs` | `rmSync` | R | `mstar-fs.removeTree` |
| `packages/hub/src/serve.ts:1` | `fs` | `statSync` | R | `mstar-fs.stat` |
| `packages/hub/src/serve.ts:1000` | `process` | `process.` | N | — |
| `packages/hub/src/serve.ts:187` | `process` | `process.on` | N | — |
| `packages/hub/src/serve.ts:194` | `process` | `process.exit` | R | `mstar-proc.exit` |
| `packages/hub/src/serve.ts:225` | `process` | `process.on` | R | `mstar-proc.onSignal` |
| `packages/hub/src/serve.ts:226` | `process` | `process.on` | R | `mstar-proc.onSignal` |
| `packages/hub/src/serve.ts:802` | `process` | `process.env` | N | — |
| `packages/hub/src/serve.ts:804` | `process` | `process.exit` | N | — |
| `packages/hub/src/serve.ts:873` | `process` | `process.execPath` | R | `mstar-proc.launch` + owned Node (I-000294) |
| `packages/hub/src/serve.ts:901` | `process` | `process.env` | A | `process.env` + `capabilities.process.env` |
| `packages/hub/src/serve.ts:902` | `process` | `process.exit` | R | `mstar-proc.exit` |
| `packages/hub/src/serve.ts:908` | `process` | `process.on` | R | `mstar-proc.onSignal` |
| `packages/hub/src/serve.ts:909` | `process` | `process.on` | R | `mstar-proc.onSignal` |
| `packages/hub/src/serve.ts:911` | `process` | `process.removeListener` | R | `mstar-proc.onSignal` |
| `packages/hub/src/serve.ts:912` | `process` | `process.removeListener` | R | `mstar-proc.onSignal` |
| `packages/hub/src/serve.ts:987` | `process` | `process.exit` | N | — |
| `packages/hub/src/server.ts:175` | `buffer` | `Buffer.byteLength` | D | `Buffer` (NSH global) |
| `packages/hub/src/server.ts:204` | `buffer` | `Buffer` | D | `Buffer` (NSH global) |
| `packages/hub/src/server.ts:206` | `buffer` | `Buffer` | D | `Buffer` (NSH global) |
| `packages/hub/src/server.ts:226` | `buffer` | `Buffer.concat` | D | `Buffer` (NSH global) |
| `packages/hub/src/signin.ts:17` | `process` | `process.ts` | N | — |
| `packages/hub/src/signin.ts:51` | `process` | `process.platform` | A | `process.platform` (`macos`) |
| `packages/hub/src/signin.ts:536` | `process` | `process.execPath` | R | `mstar-proc.launch` + owned Node (I-000294) |
| `packages/hub/src/signin.ts:560` | `process` | `process.execPath` | R | `mstar-proc.launch` + owned Node (I-000294) |
| `packages/hub/src/signin.ts:6` | `child_process` | `spawn` | R | `mstar-proc.launch` |
| `packages/hub/src/state-dir.ts:1` | `fs` | `chmodSync` | R | `mstar-fs.chmod` |
| `packages/hub/src/state-dir.ts:1` | `fs` | `mkdirSync` | R | `mstar-fs.mkdirp` |
| `packages/hub/src/state-dir.ts:14` | `process` | `process.` | N | — |
| `packages/hub/src/token.ts:12` | `fs` | `node:fs` | R | `mstar-fs` (block tail) |
| `packages/hub/src/token.ts:44` | `process` | `process.pid` | R | `mstar-proc.pid` |
| `packages/hub/src/token.ts:95` | `buffer` | `Buffer.from` | D | `Buffer` (NSH global) |
| `packages/hub/src/token.ts:96` | `buffer` | `Buffer.from` | D | `Buffer` (NSH global) |
| `packages/hub/src/ws.ts:180` | `process` | `process.` | N | — |
| `packages/hub/src/ws.ts:3` | `ws` | `WebSocketServer` | X | deleted (no NSH server) |
| `packages/node/src/cli/factory-tools.ts:155` | `process` | `process.argv` | R | `mstar-proc.argv` |
| `packages/node/src/cli/factory-tools.ts:166` | `process` | `process.exitCode` | R | `mstar-proc.exit` |
| `packages/node/src/cli/factory-tools.ts:2` | `fs` | `realpathSync` | R | `mstar-fs.realpath` |
| `packages/node/src/workspace/alarm-log.ts:99` | `sqlite` | `node:sqlite` | N | — |
| `packages/node/src/workspace/charter.ts:1` | `child_process` | `execFile` | R | `mstar-proc.exec` |
| `packages/node/src/workspace/charter.ts:2` | `fs` | `mkdir` | A | `fs/promises.mkdir` |
| `packages/node/src/workspace/charter.ts:2` | `fs` | `writeFile` | A | `fs/promises.writeFile` |
| `packages/node/src/workspace/factory-notepad.ts:1` | `fs` | `closeSync` | R | `mstar-fs.close` |
| `packages/node/src/workspace/factory-notepad.ts:1` | `fs` | `constants` | R | `mstar-fs.constants` |
| `packages/node/src/workspace/factory-notepad.ts:1` | `fs` | `lstatSync` | R | `mstar-fs.lstat` |
| `packages/node/src/workspace/factory-notepad.ts:1` | `fs` | `openSync` | R | `mstar-fs.open` |
| `packages/node/src/workspace/factory-notepad.ts:1` | `fs` | `realpathSync` | R | `mstar-fs.realpath` |
| `packages/node/src/workspace/factory-registry.ts:1` | `fs` | `realpathSync` | R | `mstar-fs.realpath` |
| `packages/node/src/workspace/factory-registry.ts:1` | `fs` | `statSync` | R | `mstar-fs.stat` |
| `packages/node/src/workspace/factory-registry.ts:21` | `sqlite` | `node:sqlite` | N | — |
| `packages/node/src/workspace/factory-registry.ts:3` | `sqlite` | `DatabaseSync` | R | `mstar-store` (rusqlite) |
| `packages/node/src/workspace/factory-runtime-context.ts:1` | `fs` | `Stats` | R | `mstar-fs.stat` |
| `packages/node/src/workspace/factory-runtime-context.ts:1` | `fs` | `existsSync` | R | `mstar-fs.exists` |
| `packages/node/src/workspace/factory-runtime-context.ts:1` | `fs` | `lstatSync` | R | `mstar-fs.lstat` |
| `packages/node/src/workspace/factory-runtime-context.ts:1` | `fs` | `mkdirSync` | R | `mstar-fs.mkdirp` |
| `packages/node/src/workspace/factory-runtime-context.ts:1` | `fs` | `realpathSync` | R | `mstar-fs.realpath` |
| `packages/node/src/workspace/factory-runtime-context.ts:102` | `process` | `process.env` | A | `process.env` + `capabilities.process.env` |
| `packages/node/src/workspace/factory-tools.ts:260` | `process` | `process.` | N | — |
| `packages/node/src/workspace/factory-tools.ts:260` | `sqlite` | `node:sqlite` | N | — |
| `packages/node/src/workspace/factory-tools.ts:273` | `process` | `process.` | N | — |
| `packages/node/src/workspace/factory-tools.ts:290` | `process` | `process.` | N | — |
| `packages/node/src/workspace/factory-tools.ts:577` | `process` | `process.` | N | — |
| `packages/node/src/workspace/foreman-archive.ts:67` | `sqlite` | `node:sqlite` | N | — |
| `packages/node/src/workspace/foreman-archive.ts:786` | `buffer` | `Buffer.byteLength` | D | `Buffer` (NSH global) |
| `packages/node/src/workspace/install.ts:1` | `child_process` | `execFile` | R | `mstar-proc.exec` |
| `packages/node/src/workspace/install.ts:32` | `process` | `process.env` | A | `process.env` + `capabilities.process.env` |
| `packages/node/src/workspace/intent-log.ts:2` | `fs` | `mkdirSync` | R | `mstar-fs.mkdirp` |
| `packages/node/src/workspace/intent-log.ts:34` | `sqlite` | `node:sqlite` | N | — |
| `packages/node/src/workspace/intent-log.ts:4` | `sqlite` | `DatabaseSync` | R | `mstar-store` (rusqlite) |
| `packages/node/src/workspace/land.ts:227` | `process` | `process.pid` | R | `mstar-proc.pid` |
| `packages/node/src/workspace/land.ts:245` | `process` | `process.pid` | R | `mstar-proc.pid` |
| `packages/node/src/workspace/lease.ts:2` | `fs` | `mkdirSync` | R | `mstar-fs.mkdirp` |
| `packages/node/src/workspace/lease.ts:4` | `sqlite` | `DatabaseSync` | R | `mstar-store` (rusqlite) |
| `packages/node/src/workspace/lease.ts:52` | `sqlite` | `node:sqlite` | N | — |
| `packages/node/src/workspace/worktree.ts:1` | `child_process` | `execFile` | R | `mstar-proc.exec` |
| `packages/node/src/workspace/worktree.ts:2` | `fs` | `lstatSync` | R | `mstar-fs.lstat` |
| `packages/node/src/workspace/worktree.ts:2` | `fs` | `realpathSync` | R | `mstar-fs.realpath` |
| `packages/node/src/workspace/worktree.ts:2` | `fs` | `statSync` | R | `mstar-fs.stat` |
| `packages/node/src/workspace/worktree.ts:3` | `fs` | `readFile` | A | `fs/promises.readFile` |
| `packages/node/src/workspace/worktree.ts:3` | `fs` | `readdir` | A | `fs/promises.readdir` |
| `packages/node/src/workspace/worktree.ts:3` | `fs` | `rm` | R | `mstar-fs.removeTree` |
<!-- END CLASSIFIED ROWS -->
