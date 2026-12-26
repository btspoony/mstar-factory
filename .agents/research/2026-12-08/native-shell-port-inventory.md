# Native Shell port inventory: the Node API surface of `packages/hub/src` and `packages/node/src`

- **Plan:** `34-native-shell-i292-i293` (issue I-000292), Task 1
- **Base:** `7220183d5c1dfe6163d9c76491185c3068b17b4a`, worktree `native-shell-i292-i293`, branch `feature/native-shell-i292-i293`
- **Date:** 2026-12-08
- **Kind:** read-only inventory. No production code, dependency, ADR status or configuration was changed.
- **Verdict:** the port is feasible. 994 classified rows over 46 files — 836 have no TSX counterpart and need Rust, 43 are bounded TSX edits, 38 are `Buffer` uses and need nothing, 47 name an API without using one, 20 run inside dsh's Node, 10 are deleted transport. Three Rust module crates (`mstar-fs`, `mstar-store`, `mstar-proc`) carry the Rust half; the Rust/TSX line falls where the synchronous store, the synchronous filesystem and process supervision are, not where the domain logic is.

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
| ADRs under test | [Native Shell runtime ownership](../../adr/implemented/architecture/2026-12-08-nsh-shell-and-runtime-ownership.md), [Single-process Factory runtime](../../adr/implemented/architecture/2026-12-08-single-process-factory-runtime.md) |

Out of scope: tests (their impact is in §11), `apps/desktop`, the dsh upstream packages, and any measurement of the NSH runtime itself — that is plan Tasks 2/3. Everything about NSH here is quoted from the module, capability and nshm documentation; nothing was executed. Everything about this repository is read from the sources at the base commit.

### 1.2 Two-level derivation

**Level 1 — the candidate files.** One bounded command:

```bash
rg -n --no-heading --glob '*.ts' --glob '*.js' --glob '*.mjs' \
   --glob '!*.test.ts' --glob '!*.spec.ts' --glob '!*.test.js' \
   'node:(sqlite|child_process|fs|fs/promises)|from ["'"'"'](fs|fs/promises|ws)["'"'"']|\bBuffer\b|\bprocess\.' \
   packages/hub/src packages/node/src
```

That is **241 matches on 230 lines across 46 files**. On its own it is a *file* inventory: it shows which files touch which family, and it cannot tell an import from a use.

**Level 2 — the bound call sites.** This is the inventory. For every file that imports one of the four importable families (`node:fs`, `node:fs/promises`, `node:sqlite`, `node:child_process`, `ws`) the statement is parsed — including `as` aliases (none exist today) — and **every use of each imported binding in that file becomes a row**, whether or not the line matches the level-1 pattern. `Buffer` and `process` are globals, so every use in a production file becomes a row. A line that *names* an API without using it — a comment, a `"./process.ts"` specifier, a dsh config string literal — becomes an `artifact` row.

Result: **994 classified rows over 135 symbol keys**.

| Kind | Rows | What it is |
|---|---:|---|
| `import` | 154 | one per bound name, located on the statement's `from "…"` line |
| `use` | 532 | one per occurrence of a bound name or a global, on a line that is not the import statement |
| `stmt` | 261 | one per SQLite statement operation, with the handle it runs on (§3.5) |
| `artifact` | 47 | the named non-API hits: 33 comments, 9 module specifiers, 5 dsh config string literals |

| Context | Rows | Meaning |
|---|---:|---|
| `nsh` | 971 | code that must run in the NSH application |
| `dsh-hosted` | 23 | code that runs inside dsh's Node process (§3.3), class `H` |

| Class | Rows | Meaning |
|---|---:|---|
| `R` | 836 | No TSX API can do it; a Rust nshm must own it |
| `A` | 43 | A standard module has the API with a different name, value or option; bounded TSX edit |
| `N` | 47 | Scan hit that is not an API use |
| `D` | 38 | `Buffer`, a global in NSH with the same API |
| `H` | 20 | Runs inside dsh's Node; not NSH code |
| `X` | 10 | Deleted transport |
| `U` | 0 | A declared key for a SQLite statement on a receiver the derivation cannot resolve (§3.5); no site needs it today |

Every count here is the checker's, not hand arithmetic: §13 re-derives all 994 rows from the sources and fails on any difference.

### 1.3 Row grammar and legend

- **Site** — `path:line`, resolved against the base commit.
- **Symbol** — the imported name (or global member) the row is about: `realpathSync`, `rm`, `spawn`, `DatabaseSync`, `process.execPath`, `Buffer.alloc`. On an import row, the name as the statement binds it; on a use row, that same name, whatever local alias it was bound under.
- **Kind** — `import` (one per bound name), `use` (one per occurrence), `artifact` (a scan hit that names an API without using one).
- **Context** — `nsh`, or `dsh-hosted` for the three files in §3.3.
- **Class** — the seven codes above (`U` is declared with zero rows).
- **Replacement** — the NSH module or Rust method that owns the row, or `—` for `N`/`H`.
- **Effort bands:** `S` ≤ 0.5 agent session, `M` 1–2, `L` 3–5, per crate or batch.
- **Confidence:** counts, paths and lines are *measured*; NSH behaviour is *documented* (not executed); crate boundaries, effort and batch order are *proposed*.

## 2. Headline findings

1. **The port touches almost everything.** 46 files hold 154 imported bindings, 532 uses of those bindings plus the two globals, and 261 SQLite statement operations, giving **994 classified rows over 135 symbol keys**: 836 need Rust, 43 are one-line TSX edits, 38 are `Buffer` uses and need nothing, 47 name an API without using one, 20 run inside dsh's Node, 10 vanish with the gateway.
2. **`node:sqlite` has no counterpart.** The eleven standard modules are `buffer`, `crypto`, `path`, `url`, `zlib`, `os`, `console`, `fs/promises`, `process`, `net`, `websocket`. There is no SQLite module, so all three store owners are Rust (`rusqlite` in `mstar-store`), and the 261 statement operations in §3.5 name the exact handle each one runs on. This validates the shell ADR's "state store in Rust" and contradicts its "domain logic in the shell's own TypeScript" for everything that reads a store synchronously: `packages/node/src/workspace/*` is synchronous by construction (`DatabaseSync`), and its callers depend on that (`settlePendingEscalation`, the `Atomics.wait` sleep in `workspace/factory-tools.ts:259-262`).
3. **Synchronous filesystem access is unavailable, not merely different.** NSH exposes `fs/promises` only; there is no `fs` module. 23 files import `node:fs`, and the binding-plus-use inventory counts **483 synchronous rows in NSH code** (plus 4 in hosted files).
4. **`fs/promises` is a strict subset, and `rm` is missing.** The module exports `readFile`, `writeFile`, `readdir`, `exists`, `mkdir`, `rename`, `unlink`, `rmdir`, `stat`, `lstat`, `readlink`. `packages/node/src/workspace/worktree.ts:3` binds `rm`, and both uses — `worktree.ts:498` and `worktree.ts:528`, each `{ recursive: true, force: true }` — remove a worktree tree. That binding has **no** NSH counterpart and needs `mstar-fs.removeTree` (§5.1, §9). The other promise symbols (`readFile` 5 rows, `writeFile` 2, `readdir` 2, `mkdir` 2) port directly.
5. **`process.execPath` is the most consequential unsupported API.** 11 uses in 7 NSH files (one more in a hosted file, plus 5 doc comments that name it) use it as *the Node interpreter* to relaunch Node programs — dsh itself, the MCP stdio entry, the console materializer, the SDK runner. NSH has no "the current Node binary": the code in the VM is not Node. Every one of those launches stays a child process (dsh is Node and cannot be removed), so the interpreter becomes the path of the Node that onboarding installed (I-000294), and the launcher is Rust. *Whether that path could instead be named in a static `process.execute` grant is unproven — see §9.*
6. **The rest of `process` is absent rather than different.** In NSH code the absent members account for 42 uses — `pid` 14, `argv` 4, `exitCode` 5, `stdout` 2, `stderr` 2, `hrtime` 1, `on`/`off`/`removeListener` 11, `kill` 2, `cwd` 1 — and 11 more in the three hosted files, where they are ordinary Node. `process.exit` (11 NSH uses) exists but means "close the app surface" behind a `"exit": true` grant, which is not a process exit and must not be reachable from a request path.
7. **NSH does end a child's whole tree — but not within this contract's bounds.** NSH documents that `kill`, a timeout, the owner's cleanup and the VM's teardown end the child's whole process tree (on Unix the group gets `SIGTERM`, then `SIGKILL` after 250 ms), so "no descendant survives" is NSH behaviour, not a custom requirement. `spawn` returns a child that can be ended on demand (`kill`); `run` returns a promise and exposes no handle until it resolves. What NSH does not offer: the 64 MiB per-stream capture bound (`process.run` caps at 8 MiB, `lines` caps a line at 8 MiB), more than 32 children per VM, or an observable post-teardown tree state. `treeState` (`gone`/`alive`/`unverified`) is how an unconfirmed writer is kept as recovery evidence rather than deleted, and it is the reason the crate owns launch rather than the capture alone.
8. **`process.platform` ports as an adaptation.** NSH reports `macos`, `windows`, `linux`, `ios`, `android` (Rust's `std::env::consts::OS`), not Node's `darwin`/`win32`. 13 rows compare against Node spellings, and `NodeJS.Platform` appears in five exported signatures.
9. **`ws` is client-only in NSH.** The global `WebSocket` and the `websocket` module's `connect` are clients. `WebSocketServer` has no counterpart, and with `node:http`'s `createServer` it forms the gateway — `server.ts`, `ws.ts`, `token.ts`, `serve.ts` — that the single-process ADR deletes rather than ports.
10. **`Buffer` is a free port.** It is a global in NSH (LLRT) with `alloc`, `allocUnsafe`, `from`, `concat`, `byteLength`, `subarray` and `toString`, bounded by the VM heap (or 1 GiB). 38 uses across 12 files need no change, not even a specifier; the 39th `Buffer` row is a comment.
11. **23 rows in three files are not this port's business.** `dsh/profiles/factory-carrier-plugin.ts` (4), `dsh/profiles/factory-console-signin/index.js` (6) and `factory-mcp/server.ts` (13) execute inside dsh's Node process, launched from dsh's own composition tree, so their runtime rows are class `H`, not `R`/`A` (§3.3). They stay JavaScript; what they need is the app-owned Node of I-000294.
12. **The Windows half of the supervisor is dead weight under a macOS-only plan** — the `taskkill` call site, the `win32` path namespace in `installer.ts`, the `where` probe in `env-probe.ts`, and the Windows branch of the process-group decision.

## 3. Classification

### 3.1 Families

Classified rows per family and context. `R` and `A` are work, `D` and `N` are not, `H` is not NSH code, `X` is deleted with the gateway.

| Family | Context | Classified rows | Classes |
|---|---|---:|---|
| `buffer` | nsh | 39 | `D` 38, `N` 1 |
| `child_process` | nsh | 21 | `R` 21 |
| `fs` | dsh-hosted | 4 | `H` 4 |
| `fs` | nsh | 495 | `A` 11, `N` 1, `R` 483 |
| `process` | dsh-hosted | 19 | `H` 16, `N` 3 |
| `process` | nsh | 128 | `A` 32, `N` 36, `R` 60 |
| `sqlite` | nsh | 278 | `N` 6, `R` 272 |
| `ws` | nsh | 10 | `X` 10 |

The sub-surfaces behind those counts, and where each goes:

| Family sub-surface | Classified rows | Class | Counterpart |
|---|---:|---|---|
| `sqlite` `DatabaseSync` (3 bindings, 8 type uses, 261 statement sites) | 278 | `R` 272, `N` 6 | none in NSH → `mstar-store` (rusqlite) |
| `child_process` `spawn` (2 bindings, 2 uses) | 4 | `R` | `process.spawn` exists; see §9 for the gaps |
| `child_process` `execFile`, `execFileSync`, `spawnSync` | 17 | `R` | `process.run` exists; see §9 |
| `fs` synchronous API (`node:fs`) | 483 | `R` | none: there is no `fs` module |
| `fs` `readFile`, `writeFile`, `readdir`, `mkdir` | 11 | `A` | `fs/promises`, direct |
| `fs` `rm` (1 binding, 2 uses) | 3 | `R` | absent from `fs/promises` → `mstar-fs.removeTree` |
| `ws` `WebSocket`, `WebSocketServer` | 10 | `X` | client only; the gateway is deleted |
| `buffer` | 38 | `D` | global `Buffer` (LLRT) |
| `process` runtime, nsh | 92 | `R` 60, `A` 32 | `process.*` subset → `mstar-proc` |
| `process` runtime, dsh-hosted | 16 | `H` | runs in dsh's Node |
| mentions, specifiers, config literals | 47 | `N` | — |

`fs` also carries one `N` row: the comment at `snapshot.ts:944`.

### 3.2 Symbol contract

The class and replacement of every classified row are decided here, once per (context, family, symbol, kind). Appendix A cites this table; the verification in §13 requires every row's class and replacement to match it, and requires every row of this table to be used at least once.

Rows and files are counts the checker re-derives from the sources.

<!-- BEGIN SYMBOL CONTRACT -->
| Context | Family | Symbol | Kind | Class | Replacement | Rows | Files |
|---|---|---|---|---|---|---:|---:|
| `dsh-hosted` | `fs` | `readFileSync` | import | H | — (runs in dsh Node) | 1 | 1 |
| `dsh-hosted` | `fs` | `readFileSync` | use | H | — (runs in dsh Node) | 1 | 1 |
| `dsh-hosted` | `fs` | `realpathSync` | import | H | — (runs in dsh Node) | 1 | 1 |
| `dsh-hosted` | `fs` | `realpathSync` | use | H | — (runs in dsh Node) | 1 | 1 |
| `dsh-hosted` | `process` | `process.` | artifact | N | — | 1 | 1 |
| `dsh-hosted` | `process` | `process.argv` | use | H | — (runs in dsh Node) | 1 | 1 |
| `dsh-hosted` | `process` | `process.cwd` | use | H | — (runs in dsh Node) | 1 | 1 |
| `dsh-hosted` | `process` | `process.env` | artifact | N | — | 1 | 1 |
| `dsh-hosted` | `process` | `process.env` | use | H | — (runs in dsh Node) | 2 | 2 |
| `dsh-hosted` | `process` | `process.execPath` | use | H | — (runs in dsh Node) | 1 | 1 |
| `dsh-hosted` | `process` | `process.exit` | artifact | N | — | 1 | 1 |
| `dsh-hosted` | `process` | `process.exit` | use | H | — (runs in dsh Node) | 1 | 1 |
| `dsh-hosted` | `process` | `process.exitCode` | use | H | — (runs in dsh Node) | 1 | 1 |
| `dsh-hosted` | `process` | `process.stderr` | use | H | — (runs in dsh Node) | 7 | 3 |
| `dsh-hosted` | `process` | `process.stdin` | use | H | — (runs in dsh Node) | 1 | 1 |
| `dsh-hosted` | `process` | `process.stdout` | use | H | — (runs in dsh Node) | 1 | 1 |
| `nsh` | `buffer` | `Buffer` | artifact | N | — | 1 | 1 |
| `nsh` | `buffer` | `Buffer` | use | D | `Buffer` (NSH global) | 20 | 5 |
| `nsh` | `buffer` | `Buffer.alloc` | use | D | `Buffer` (NSH global) | 4 | 4 |
| `nsh` | `buffer` | `Buffer.allocUnsafe` | use | D | `Buffer` (NSH global) | 1 | 1 |
| `nsh` | `buffer` | `Buffer.byteLength` | use | D | `Buffer` (NSH global) | 6 | 5 |
| `nsh` | `buffer` | `Buffer.concat` | use | D | `Buffer` (NSH global) | 4 | 3 |
| `nsh` | `buffer` | `Buffer.from` | use | D | `Buffer` (NSH global) | 3 | 2 |
| `nsh` | `child_process` | `execFile` | import | R | `mstar-proc.exec` | 4 | 4 |
| `nsh` | `child_process` | `execFile` | use | R | `mstar-proc.exec` | 4 | 4 |
| `nsh` | `child_process` | `execFileSync` | import | R | `mstar-proc.exec` | 3 | 3 |
| `nsh` | `child_process` | `execFileSync` | use | R | `mstar-proc.exec` | 4 | 3 |
| `nsh` | `child_process` | `spawn` | import | R | `mstar-proc.launch` | 2 | 2 |
| `nsh` | `child_process` | `spawn` | use | R | `mstar-proc.launch` | 2 | 2 |
| `nsh` | `child_process` | `spawnSync` | import | R | `mstar-proc.exec` | 1 | 1 |
| `nsh` | `child_process` | `spawnSync` | use | R | `mstar-proc.exec` | 1 | 1 |
| `nsh` | `fs` | `Dir` | import | R | `mstar-fs.readdirEntries` | 1 | 1 |
| `nsh` | `fs` | `Dir` | use | R | `mstar-fs.readdirEntries` | 1 | 1 |
| `nsh` | `fs` | `Stats` | import | R | `mstar-fs.stat` | 4 | 4 |
| `nsh` | `fs` | `Stats` | use | R | `mstar-fs.stat` | 9 | 4 |
| `nsh` | `fs` | `accessSync` | import | R | `mstar-fs.access` | 1 | 1 |
| `nsh` | `fs` | `accessSync` | use | R | `mstar-fs.access` | 2 | 1 |
| `nsh` | `fs` | `chmodSync` | import | R | `mstar-fs.chmod` | 1 | 1 |
| `nsh` | `fs` | `chmodSync` | use | R | `mstar-fs.chmod` | 1 | 1 |
| `nsh` | `fs` | `closeSync` | import | R | `mstar-fs.close` | 6 | 6 |
| `nsh` | `fs` | `closeSync` | use | R | `mstar-fs.close` | 19 | 6 |
| `nsh` | `fs` | `constants` | import | R | `mstar-fs.constants` | 5 | 5 |
| `nsh` | `fs` | `constants` | use | R | `mstar-fs.constants` | 10 | 5 |
| `nsh` | `fs` | `copyFileSync` | import | R | `mstar-fs.copyFile` | 2 | 2 |
| `nsh` | `fs` | `copyFileSync` | use | R | `mstar-fs.copyFile` | 2 | 2 |
| `nsh` | `fs` | `existsSync` | import | R | `mstar-fs.exists` | 8 | 8 |
| `nsh` | `fs` | `existsSync` | use | R | `mstar-fs.exists` | 41 | 8 |
| `nsh` | `fs` | `fchmodSync` | import | R | `mstar-fs.chmod` | 2 | 2 |
| `nsh` | `fs` | `fchmodSync` | use | R | `mstar-fs.chmod` | 3 | 2 |
| `nsh` | `fs` | `fstatSync` | import | R | `mstar-fs.stat` | 4 | 4 |
| `nsh` | `fs` | `fstatSync` | use | R | `mstar-fs.stat` | 9 | 4 |
| `nsh` | `fs` | `fsyncSync` | import | R | `mstar-fs.fsync` | 1 | 1 |
| `nsh` | `fs` | `fsyncSync` | use | R | `mstar-fs.fsync` | 2 | 1 |
| `nsh` | `fs` | `linkSync` | import | R | `mstar-fs.link` | 4 | 4 |
| `nsh` | `fs` | `linkSync` | use | R | `mstar-fs.link` | 9 | 4 |
| `nsh` | `fs` | `lstatSync` | import | R | `mstar-fs.lstat` | 8 | 8 |
| `nsh` | `fs` | `lstatSync` | use | R | `mstar-fs.lstat` | 26 | 8 |
| `nsh` | `fs` | `mkdir` | import | A | `fs/promises.mkdir` | 1 | 1 |
| `nsh` | `fs` | `mkdir` | use | A | `fs/promises.mkdir` | 1 | 1 |
| `nsh` | `fs` | `mkdirSync` | import | R | `mstar-fs.mkdirp` | 11 | 11 |
| `nsh` | `fs` | `mkdirSync` | use | R | `mstar-fs.mkdirp` | 20 | 11 |
| `nsh` | `fs` | `mkdtempSync` | import | R | `mstar-fs.mkdtemp` | 3 | 3 |
| `nsh` | `fs` | `mkdtempSync` | use | R | `mstar-fs.mkdtemp` | 4 | 3 |
| `nsh` | `fs` | `node:fs` | artifact | N | — | 1 | 1 |
| `nsh` | `fs` | `openSync` | import | R | `mstar-fs.open` | 6 | 6 |
| `nsh` | `fs` | `openSync` | use | R | `mstar-fs.open` | 16 | 6 |
| `nsh` | `fs` | `opendirSync` | import | R | `mstar-fs.readdirEntries` | 1 | 1 |
| `nsh` | `fs` | `opendirSync` | use | R | `mstar-fs.readdirEntries` | 1 | 1 |
| `nsh` | `fs` | `readFile` | import | A | `fs/promises.readFile` | 2 | 2 |
| `nsh` | `fs` | `readFile` | use | A | `fs/promises.readFile` | 3 | 2 |
| `nsh` | `fs` | `readFileSync` | import | R | `mstar-fs.readText` | 9 | 9 |
| `nsh` | `fs` | `readFileSync` | use | R | `mstar-fs.readText` | 26 | 9 |
| `nsh` | `fs` | `readSync` | import | R | `mstar-fs.readAt` | 4 | 4 |
| `nsh` | `fs` | `readSync` | use | R | `mstar-fs.readAt` | 6 | 4 |
| `nsh` | `fs` | `readdir` | import | A | `fs/promises.readdir` | 1 | 1 |
| `nsh` | `fs` | `readdir` | use | A | `fs/promises.readdir` | 1 | 1 |
| `nsh` | `fs` | `readdirSync` | import | R | `mstar-fs.readdirEntries` | 4 | 4 |
| `nsh` | `fs` | `readdirSync` | use | R | `mstar-fs.readdirEntries` | 17 | 4 |
| `nsh` | `fs` | `realpathSync` | import | R | `mstar-fs.realpath` | 13 | 13 |
| `nsh` | `fs` | `realpathSync` | use | R | `mstar-fs.realpath` | 25 | 13 |
| `nsh` | `fs` | `renameSync` | import | R | `mstar-fs.writeAtomic` | 6 | 6 |
| `nsh` | `fs` | `renameSync` | use | R | `mstar-fs.writeAtomic` | 16 | 6 |
| `nsh` | `fs` | `rm` | import | R | `mstar-fs.removeTree` | 1 | 1 |
| `nsh` | `fs` | `rm` | use | R | `mstar-fs.removeTree` | 2 | 1 |
| `nsh` | `fs` | `rmSync` | import | R | `mstar-fs.removeTree` | 8 | 8 |
| `nsh` | `fs` | `rmSync` | use | R | `mstar-fs.removeTree` | 28 | 8 |
| `nsh` | `fs` | `statSync` | import | R | `mstar-fs.stat` | 7 | 7 |
| `nsh` | `fs` | `statSync` | use | R | `mstar-fs.stat` | 11 | 7 |
| `nsh` | `fs` | `symlinkSync` | import | R | `mstar-fs.symlink` | 1 | 1 |
| `nsh` | `fs` | `symlinkSync` | use | R | `mstar-fs.symlink` | 1 | 1 |
| `nsh` | `fs` | `unlinkSync` | import | R | `mstar-fs.unlink` | 3 | 3 |
| `nsh` | `fs` | `unlinkSync` | use | R | `mstar-fs.unlink` | 8 | 3 |
| `nsh` | `fs` | `writeFile` | import | A | `fs/promises.writeFile` | 1 | 1 |
| `nsh` | `fs` | `writeFile` | use | A | `fs/promises.writeFile` | 1 | 1 |
| `nsh` | `fs` | `writeFileSync` | import | R | `mstar-fs.writeAtomic` | 7 | 7 |
| `nsh` | `fs` | `writeFileSync` | use | R | `mstar-fs.writeAtomic` | 34 | 7 |
| `nsh` | `fs` | `writeSync` | import | R | `mstar-fs.writeAt` | 1 | 1 |
| `nsh` | `fs` | `writeSync` | use | R | `mstar-fs.writeAt` | 2 | 1 |
| `nsh` | `process` | `process.` | artifact | N | — | 10 | 6 |
| `nsh` | `process` | `process.argv` | use | R | `mstar-proc.argv` | 4 | 4 |
| `nsh` | `process` | `process.cwd` | use | R | `mstar-proc.cwd` | 1 | 1 |
| `nsh` | `process` | `process.env` | artifact | N | — | 4 | 2 |
| `nsh` | `process` | `process.env` | use | A | `process.env` + `capabilities.process.env` | 15 | 11 |
| `nsh` | `process` | `process.execPath` | artifact | N | — | 5 | 4 |
| `nsh` | `process` | `process.execPath` | use | R | `mstar-proc.launch` + owned Node (I-000294) | 11 | 7 |
| `nsh` | `process` | `process.exit` | artifact | N | — | 2 | 1 |
| `nsh` | `process` | `process.exit` | use | R | `mstar-proc.exit` | 11 | 2 |
| `nsh` | `process` | `process.exitCode` | use | R | `mstar-proc.exit` | 5 | 5 |
| `nsh` | `process` | `process.hrtime` | artifact | N | — | 5 | 4 |
| `nsh` | `process` | `process.hrtime` | use | R | `mstar-proc.nowNs` | 1 | 1 |
| `nsh` | `process` | `process.kill` | use | R | `mstar-proc.terminate` | 2 | 1 |
| `nsh` | `process` | `process.off` | use | R | `mstar-proc.onSignal` | 2 | 1 |
| `nsh` | `process` | `process.on` | artifact | N | — | 1 | 1 |
| `nsh` | `process` | `process.on` | use | R | `mstar-proc.onSignal` | 7 | 3 |
| `nsh` | `process` | `process.pid` | use | R | `mstar-proc.pid` | 14 | 7 |
| `nsh` | `process` | `process.platform` | use | A | `process.platform` (`macos`) | 13 | 5 |
| `nsh` | `process` | `process.removeListener` | use | R | `mstar-proc.onSignal` | 2 | 1 |
| `nsh` | `process` | `process.stderr` | use | A | `console.error` | 2 | 1 |
| `nsh` | `process` | `process.stdout` | use | A | `console.log` | 2 | 2 |
| `nsh` | `process` | `process.ts` | artifact | N | — | 9 | 9 |
| `nsh` | `sqlite` | `DatabaseSync` | import | R | `mstar-store` (rusqlite) | 3 | 3 |
| `nsh` | `sqlite` | `DatabaseSync` | use | R | `mstar-store` (rusqlite) | 8 | 3 |
| `nsh` | `sqlite` | `all` | stmt | R | `mstar-store.all` | 14 | 6 |
| `nsh` | `sqlite` | `close` | stmt | R | `mstar-store.close` | 15 | 5 |
| `nsh` | `sqlite` | `exec` | stmt | R | `mstar-store.exec` | 88 | 6 |
| `nsh` | `sqlite` | `get` | stmt | R | `mstar-store.get` | 33 | 6 |
| `nsh` | `sqlite` | `iterate` | stmt | R | `mstar-store.iterate` | 1 | 1 |
| `nsh` | `sqlite` | `node:sqlite` | artifact | N | — | 6 | 6 |
| `nsh` | `sqlite` | `prepare` | stmt | R | `mstar-store.prepare` | 79 | 6 |
| `nsh` | `sqlite` | `run` | stmt | R | `mstar-store.run` | 31 | 6 |
| `nsh` | `sqlite` | `unresolved` | stmt | U | — (unresolved handle) | 0 | 0 |
| `nsh` | `ws` | `WebSocket` | import | X | deleted (no NSH server) | 1 | 1 |
| `nsh` | `ws` | `WebSocket` | use | X | deleted (no NSH server) | 7 | 1 |
| `nsh` | `ws` | `WebSocketServer` | import | X | deleted (no NSH server) | 1 | 1 |
| `nsh` | `ws` | `WebSocketServer` | use | X | deleted (no NSH server) | 1 | 1 |
<!-- END SYMBOL CONTRACT -->

Three notes on the contract:

- `fs` `node:fs` appears twice: kind `import` is the four import-block tails (`} from "node:fs";`) whose names are on the block's head lines — the named bindings are separate `import` rows on the same line; kind `artifact` is the one comment that mentions `node:fs` (`snapshot.ts:944`).
- `process.` (trailing dot, kind `artifact`) is the eleven lines where the word "process." ends a sentence in prose; it is a scan artefact of the `\bprocess\.` token, not an API.
- `process.ts` (kind `artifact`) is the nine module specifiers `"./process.ts"` / `"./dsh/process.ts"` that the `process\.` token also matches.
- Kind `artifact` also covers the comment lines that *name* an API — `process.hrtime` (5), `process.env` (5), `process.execPath` (5), `process.exit` (3), `process.on` (1) — and the five dsh config string literals in `dsh/contract.ts`. Naming an API in prose is not using it, so those rows are `N`, not `R`.
- `dsh-hosted` rows take class `H` whatever their symbol is, including `process.exit` and `process.stderr`, which are ordinary Node inside dsh (§3.3).

### 3.3 Hosted context: code that runs inside dsh's Node

Three files execute in dsh's own Node process, launched from dsh's composition tree. Their Node APIs are normal there — `process.exit`, `process.stdin`, `process.execPath` all mean what Node means — so their runtime rows are class `H` ("not NSH code"), not `R` or `A`. The rule is by file, and the checker takes the list from this block:

<!-- BEGIN HOSTED PATHS -->
- `packages/hub/src/dsh/profiles/factory-carrier-plugin.ts`
- `packages/hub/src/dsh/profiles/factory-console-signin/index.js`
- `packages/hub/src/factory-mcp/server.ts`
<!-- END HOSTED PATHS -->

A file here is excluded from every "no import remains" exit criterion in §10; what it needs is the app-owned Node of I-000294, not an NSH translation. `dsh/materialize-console.mjs` is *not* hosted — it is a standalone helper that writes the fixture these plugins are loaded from, and it is deleted with the sign-in slice (I-000301).

### 3.4 Indirect consumers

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

### 3.5 SQLite statement sites

`node:sqlite` has no NSH counterpart, so the exact statements matter: `mstar-store` must carry each one. The derivation resolves them in five steps, per file:

1. **Handles** — a name declared `: LeaseDb`, `: FactoryNotepadDb` or `: DatabaseSync` (parameter, field or local), a local assigned `new DatabaseSync(…)`, and an **alias** of a handle's connection property (`const connection = db.connection` — 3 files, 12 sites).
2. **Statement handles** — a name assigned from a `prepare(…)` call on a handle, in the same statement.
3. **Sites** — every `prepare`, `exec`, `close`, `run`, `get`, `all` or `iterate` whose receiver is a handle or statement handle. Two forms are resolved: a chained call whose handle sits at the end of an earlier line (`db.connection` → `.prepare(…)` → `.get(…)`, 150 of the 261 sites), and a same-line chain after the call's closing parenthesis (`factory-registry.ts:130`, `intent-log.ts:87`, `lease.ts:285` — 3 sites).
4. **Unresolved** — a call on a receiver this cannot resolve (a computed member, `this.…`, an indexed access) becomes an explicit `unresolved` row carrying that receiver, never a silent omission. **There are none in these trees**; the rule exists so a dynamic handle cannot enter the inventory unclassified. The check accepts such a row when the receiver on the cited line really is computed, and rejects one when the receiver is a declared handle.
5. **Verification** — §13.4 re-extracts the `factory-registry.ts` sites with a method-only scan and compares them to the rows here, independently of the derivation.

Result: **261 statement sites** over four handle expressions in eight files — `db.connection` 216, `connection` 30, `db` 14, `statement` 1 — plus 3 `DatabaseSync` bindings and 8 type uses.

| File | `prepare` | `exec` | `close` | `run` | `get` | `all` | `iterate` | Handles |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| `packages/hub/src/serve.ts` | — | — | 7 | — | — | — | — | `db` |
| `packages/node/src/workspace/alarm-log.ts` | 11 | 20 | — | 5 | 4 | 2 | — | `db.connection` |
| `packages/node/src/workspace/factory-notepad.ts` | — | — | 2 | — | — | — | — | `db` |
| `packages/node/src/workspace/factory-registry.ts` | 5 | 4 | 1 | 1 | 2 | 2 | — | `connection`, `db`, `db.connection` |
| `packages/node/src/workspace/foreman-archive.ts` | 32 | 25 | — | 11 | 15 | 5 | 1 | `connection`, `db.connection`, `statement` |
| `packages/node/src/workspace/intent-log.ts` | 9 | 21 | 2 | 4 | 3 | 2 | — | `connection`, `db.connection` |
| `packages/node/src/workspace/lease.ts` | 9 | 15 | 3 | 3 | 5 | 1 | — | `connection`, `db.connection` |
| `packages/node/src/workspace/mount.ts` | 13 | 3 | — | 7 | 4 | 2 | — | `db.connection` |
| **Total** | **79** | **88** | **15** | **31** | **33** | **14** | **1** | |

Every site is a row in Appendix A with its `path:line`, handle, method, class and replacement (`mstar-store.prepare`, `.exec`, `.close`, `.run`, `.get`, `.all`, `.iterate`). The table above is a rollup, not the inventory.

### 3.6 Supplementary families outside the scan pattern

Recorded as measured facts, outside the §13 bound (they are not in the six named families):

| API | Imports | Files | Class | Note |
|---|---:|---:|---|---|
| `node:http` `createServer` | 4 | 4 | `X` | `server.ts`, `ws.ts`, `phase0.ts`, `alarms-routes.ts` (types). NSH has a `fetch` client and no HTTP server. |
| `node:stream` `Readable`/`Writable`/`PassThrough`/`Duplex` | 5 | 5 | `R`/`X` | NSH `ChildProcess` emits text events, not streams; `process.ts` builds its own byte capture from them. |
| `node:readline`, `node:string_decoder`, `node:module`, `node:os` (`tmpdir`, `userInfo`), `node:crypto` (`timingSafeEqual`), `node:path` (`win32`) | 9 | 9 | `R`/`A` | `readline`/`string_decoder` frame the SDK and console protocols; `createRequire` resolves a package path inside the console home; `win32` is the Windows path namespace. |

## 4. Per-file map

One row per file with the count of each symbol bound or used there. Appendix A has the individual sites.

| Path | Ctx | Classified rows (symbol × count) | Classes |
|---|---|---|---|
| `packages/hub/src/cli.ts` | nsh | `fs`: readFile×3, realpathSync×2; `process`: process.argv×1, process.env×1, process.exitCode×1, process.stdout×1 | AR |
| `packages/hub/src/dev.ts` | nsh | `process`: process.exitCode×1 | R |
| `packages/hub/src/dsh/cli.ts` | nsh | `process`: process.env×2 | A |
| `packages/hub/src/dsh/contract.ts` | nsh | `process`: process.env×3, process.execPath×2 | N |
| `packages/hub/src/dsh/guard.ts` | nsh | `fs`: Stats×2, existsSync×4, realpathSync×5, statSync×2; `process`: process.env×1, process.execPath×2, process.ts×1 | ANR |
| `packages/hub/src/dsh/installer.ts` | nsh | `buffer`: Buffer.allocUnsafe×1, Buffer.from×1; `fs`: Stats×4, closeSync×4, constants×2, copyFileSync×2, existsSync×8, fstatSync×2, lstatSync×9, mkdirSync×2, openSync×3, readFileSync×2, readSync×2, readdirSync×4, realpathSync×2, renameSync×2, rmSync×5, writeFileSync×4; `process`: process.×1, process.env×1, process.execPath×3, process.pid×2, process.platform×2, process.ts×1 | ADNR |
| `packages/hub/src/dsh/launch-overlay.ts` | nsh | `fs`: readFileSync×2, rmSync×2, symlinkSync×2, writeFileSync×2 | R |
| `packages/hub/src/dsh/managed-home.ts` | nsh | `buffer`: Buffer×1, Buffer.alloc×1, Buffer.byteLength×1; `fs`: Dir×2, Stats×4, closeSync×2, fchmodSync×2, fstatSync×3, linkSync×2, lstatSync×4, mkdirSync×2, mkdtempSync×2, openSync×2, opendirSync×2, readSync×2, realpathSync×2, renameSync×2, rmSync×2, statSync×2, writeFileSync×2; `process`: process.pid×1 | DR |
| `packages/hub/src/dsh/materialize-console.mjs` | nsh | `buffer`: Buffer.alloc×1; `fs`: closeSync×5, constants×4, existsSync×3, fstatSync×4, linkSync×3, lstatSync×3, mkdirSync×4, openSync×5, readFileSync×6, readSync×3, readdirSync×4, realpathSync×3, renameSync×4, rmSync×6, statSync×3, unlinkSync×3, writeFileSync×6; `process`: process.argv×1, process.env×3, process.exitCode×1, process.on×1, process.pid×2, process.stderr×2 | ADR |
| `packages/hub/src/dsh/phase0.ts` | nsh | `buffer`: Buffer×8, Buffer.concat×1; `child_process`: execFileSync×2; `fs`: existsSync×5, lstatSync×4, mkdirSync×6, mkdtempSync×3, readFileSync×7, readdirSync×6, realpathSync×4, renameSync×3, rmSync×3, writeFileSync×17; `process`: process.×2, process.argv×1, process.env×2, process.exit×9, process.exitCode×1, process.off×2, process.on×2, process.stdout×1, process.ts×1 | ADNR |
| `packages/hub/src/dsh/pin.ts` | nsh | `process`: process.execPath×1 | N |
| `packages/hub/src/dsh/process.ts` | nsh | `buffer`: Buffer×6, Buffer.alloc×1, Buffer.concat×2; `child_process`: execFileSync×2, spawn×2; `process`: process.kill×2, process.platform×3 | ADR |
| `packages/hub/src/dsh/profiles/factory-carrier-plugin.ts` | dsh-hosted | `process`: process.cwd×1, process.env×1, process.execPath×1, process.stderr×1 | H |
| `packages/hub/src/dsh/profiles/factory-console-signin/index.js` | dsh-hosted | `fs`: readFileSync×2; `process`: process.×1, process.stderr×1, process.stdin×1, process.stdout×1 | HN |
| `packages/hub/src/dsh/profiles/pinned-runtime.ts` | nsh | `child_process`: spawnSync×2; `fs`: existsSync×2, readFileSync×2; `process`: process.env×1 | AR |
| `packages/hub/src/dsh/runner.ts` | nsh | `buffer`: Buffer.byteLength×1; `process`: process.execPath×2, process.ts×1 | DNR |
| `packages/hub/src/dsh/sdk-runner.ts` | nsh | `buffer`: Buffer×3; `process`: process.cwd×1, process.execPath×2, process.hrtime×1, process.ts×1 | DNR |
| `packages/hub/src/dsh/snapshot.ts` | nsh | `buffer`: Buffer.alloc×1; `fs`: closeSync×9, constants×4, existsSync×22, fstatSync×4, linkSync×4, lstatSync×7, mkdirSync×5, node:fs×1, openSync×7, readFileSync×7, readSync×3, readdirSync×7, realpathSync×5, renameSync×8, rmSync×13, statSync×4, writeFileSync×5; `process`: process.env×1, process.execPath×1, process.pid×3, process.platform×1, process.ts×1 | ADNR |
| `packages/hub/src/dsh/test-snapshots.ts` | nsh | `fs`: copyFileSync×2, mkdirSync×2 | R |
| `packages/hub/src/dsh/working-set.ts` | nsh | `buffer`: Buffer×1, Buffer.byteLength×2 | DN |
| `packages/hub/src/env-probe.ts` | nsh | `child_process`: execFile×2, execFileSync×3; `process`: process.platform×6 | AR |
| `packages/hub/src/factory-carrier.ts` | nsh | `process`: process.hrtime×1 | N |
| `packages/hub/src/factory-mcp/readiness.ts` | nsh | `process`: process.hrtime×2 | N |
| `packages/hub/src/factory-mcp/receipts.ts` | nsh | `fs`: existsSync×3, linkSync×4, mkdirSync×2, readFileSync×4, unlinkSync×5, writeFileSync×5; `process`: process.hrtime×2, process.pid×3 | NR |
| `packages/hub/src/factory-mcp/server.ts` | dsh-hosted | `fs`: realpathSync×2; `process`: process.argv×1, process.env×2, process.exit×2, process.exitCode×1, process.stderr×5 | HN |
| `packages/hub/src/foreman-child-lease.ts` | nsh | `process`: process.ts×1 | N |
| `packages/hub/src/foreman-resident.ts` | nsh | `process`: process.ts×1 | N |
| `packages/hub/src/serve.ts` | nsh | `fs`: accessSync×3, constants×3, mkdtempSync×2, readFileSync×2, realpathSync×3, rmSync×2, statSync×3; `process`: process.×1, process.env×2, process.execPath×1, process.exit×4, process.on×5, process.removeListener×2; `sqlite`: close×7 | ANR |
| `packages/hub/src/server.ts` | nsh | `buffer`: Buffer×2, Buffer.byteLength×1, Buffer.concat×1 | D |
| `packages/hub/src/signin.ts` | nsh | `child_process`: spawn×2; `process`: process.execPath×2, process.platform×1, process.ts×1 | ANR |
| `packages/hub/src/state-dir.ts` | nsh | `fs`: chmodSync×2, mkdirSync×2; `process`: process.×1 | NR |
| `packages/hub/src/token.ts` | nsh | `buffer`: Buffer.from×2; `fs`: closeSync×3, fchmodSync×3, fsyncSync×3, openSync×3, readFileSync×3, renameSync×3, rmSync×3, unlinkSync×3, writeSync×3; `process`: process.pid×1 | DR |
| `packages/hub/src/ws.ts` | nsh | `process`: process.×1; `ws`: WebSocket×8, WebSocketServer×2 | NX |
| `packages/node/src/cli/factory-tools.ts` | nsh | `fs`: realpathSync×2; `process`: process.argv×1, process.exitCode×1 | R |
| `packages/node/src/workspace/alarm-log.ts` | nsh | `sqlite`: all×2, exec×20, get×4, node:sqlite×1, prepare×11, run×5 | NR |
| `packages/node/src/workspace/charter.ts` | nsh | `child_process`: execFile×2; `fs`: mkdir×2, writeFile×2 | AR |
| `packages/node/src/workspace/factory-notepad.ts` | nsh | `fs`: closeSync×2, constants×2, lstatSync×2, openSync×2, realpathSync×2; `sqlite`: close×2 | R |
| `packages/node/src/workspace/factory-registry.ts` | nsh | `fs`: realpathSync×2, statSync×2; `sqlite`: DatabaseSync×3, all×2, close×1, exec×4, get×2, node:sqlite×1, prepare×5, run×1 | NR |
| `packages/node/src/workspace/factory-runtime-context.ts` | nsh | `fs`: Stats×3, existsSync×2, lstatSync×3, mkdirSync×2, realpathSync×4; `process`: process.env×1 | AR |
| `packages/node/src/workspace/factory-tools.ts` | nsh | `process`: process.×4; `sqlite`: node:sqlite×1 | N |
| `packages/node/src/workspace/foreman-archive.ts` | nsh | `buffer`: Buffer.byteLength×1; `sqlite`: all×5, exec×25, get×15, iterate×1, node:sqlite×1, prepare×32, run×11 | DNR |
| `packages/node/src/workspace/install.ts` | nsh | `child_process`: execFile×2; `process`: process.env×1 | AR |
| `packages/node/src/workspace/intent-log.ts` | nsh | `fs`: mkdirSync×2; `sqlite`: DatabaseSync×5, all×2, close×2, exec×21, get×3, node:sqlite×1, prepare×9, run×4 | NR |
| `packages/node/src/workspace/land.ts` | nsh | `process`: process.pid×2 | R |
| `packages/node/src/workspace/lease.ts` | nsh | `fs`: mkdirSync×2; `sqlite`: DatabaseSync×3, all×1, close×3, exec×15, get×5, node:sqlite×1, prepare×9, run×3 | NR |
| `packages/node/src/workspace/mount.ts` | nsh | `sqlite`: all×2, exec×3, get×4, prepare×13, run×7 | R |
| `packages/node/src/workspace/worktree.ts` | nsh | `child_process`: execFile×2; `fs`: lstatSync×2, readFile×2, readdir×2, realpathSync×2, rm×3, statSync×2 | AR |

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
| `launch(command, args, {env, cwd, stdin, deadlineMs, signal}) → child` | `launchTree` (`process.ts:89`) | **the dsh child leads its own process group** (`process.ts:97`, `detached` on POSIX). NSH also ends a killed or timed-out child's whole group (`spawn`'s child has `kill`; `run` has no handle), so the group and mid-flight kill are not the gaps: the gaps are the 64 MiB capture bound, more than 32 children per VM, and the observable `gone`/`alive`/`unverified` state after teardown |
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
| `packages/hub/src/dsh/process.ts:93` | `spawn(command, args, {detached, stdio})` | the only supervised launch path (binding at `process.ts:6`, use here) | `R` | `mstar-proc.launch` |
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

| Operation (Node) | Classified rows | `mstar-fs` | NSH `fs/promises` |
|---|---:|---|---|
| `realpathSync` | 40 | `mstar-fs.realpath` | — |
| `readFileSync`, `writeFileSync` | 78 | `mstar-fs.readText`, `mstar-fs.writeAtomic` | — |
| `existsSync`, `statSync`, `lstatSync`, `fstatSync`, `Stats` | 127 | `mstar-fs.exists`, `.stat`, `.lstat` | partial (`exists`, `stat`, `lstat`; no `ino`/`dev`) |
| `openSync`, `closeSync`, `readSync`, `writeSync`, `fsyncSync`, `opendirSync`, `Dir` | 67 | `mstar-fs.open`, `.close`, `.readAt`, `.writeAt`, `.fsync`, `.readdirEntries` | — |
| `mkdirSync` | 31 | `mstar-fs.mkdirp` | partial (no mode) |
| `renameSync`, `linkSync`, `symlinkSync`, `copyFileSync`, `unlinkSync`, `rmSync`, `mkdtempSync`, `accessSync`, `chmodSync`, `fchmodSync`, `constants` | 120 | the matching `mstar-fs` methods | `rename`, `unlink`, `rmdir` only |
| `readdirSync` | 21 | `mstar-fs.readdirEntries` | `readdir` direct |
| `readFile`, `writeFile`, `readdir`, `mkdir` (promises) | 11 | `fs/promises` direct | ✓ |
| **`rm` (promises)** | 3 | **`mstar-fs.removeTree`** | **absent** |

A row count is binding plus uses; it is not a count of distinct call sites. Four of the `fs` rows are hosted (§3.3) and excluded from B1.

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
| `process.run` capture 8 MiB/stream, `spawn` line 8 MiB, 32 children/VM, 1 MiB pending stdin | bounded | `mstar-proc` keeps the 64 MiB bound; whole-tree termination on kill/timeout/teardown is NSH behaviour and is not re-implemented |

**One open question, deliberately unproven — `process.execute` and the installed Node.** Two documented facts exist: (a) `process.execute` matches command strings exactly (`git` and `/usr/bin/git` are separate grants) and bare commands resolve through the host's `PATH`; (b) `${dataDir}` and `${pluginDir}` expansion is documented for `fs` roots, and **not** for `process.execute`. From those, this inventory does **not** conclude that a data-dir-resident Node can never be granted. Three alternatives remain unevaluated:

1. an undocumented `${dataDir}` expansion for `process.execute` (the grant table is documented per key, so absence of a mention is not proof of absence);
2. a stable absolute install path outside the data directory that the grant can name — excluded by the *plan's* constraint that no Node is bundled in the package, not by NSH;
3. a granted wrapper executable that re-executes the owned Node — no documented rule forbids it, and none guarantees it.

What is proven is narrower and sufficient: TSX `process.spawn`/`run` caps capture at 8 MiB per stream, caps a VM at 32 children and bounds pending stdin at 1 MiB; while it *does* end a child's whole tree on kill, timeout, owner cleanup and VM teardown — `spawn`'s child has an on-demand `kill`, `run`'s promise does not — and has no way to ask whether the tree is gone afterwards. The current contract needs 64 MiB capture and `treeState` for recovery evidence; for mid-flight termination it needs `spawn`'s `kill`, which NSH provides. **The Rust launcher is proposed on those grounds; the grant-path question is deferred to plan Task 2 as a measured question.**

## 10. Migration batches

Dependency-ordered. Each batch is mergeable and testable on its own; exit criteria apply to **surviving NSH code** — the three dsh-hosted files (§3.3) stay JavaScript and are excluded from every "no import remains" criterion.

| Batch | Content | Depends on | Effort | Exit criterion |
|---|---|---|---|---|
| **B0** | NSH scaffold, `nsh.json` capabilities, generated `.nsh/types`, `process.platform` vocabulary and `process.env` grants in the surviving TSX | — | S | `nsh check` passes on the scaffold; the manifest matches §5.6, including the recorded *no-TSX-network* boundary with Rust-owned download/update traffic (not a claim that the application needs no network) |
| **B1** | `mstar-fs`: the 483 NSH synchronous `fs` rows, the 11 promise rows, and the 3 `rm` rows | B0 | L | No `node:fs` import remains in surviving NSH code; `worktree.ts` cleanup passes its existing residue tests |
| **B2** | `mstar-store`: the 11 `DatabaseSync` rows and the §3.5 method surface, the two files merged into the one-file target (§6), WAL, busy timeout, migrations, typed rows | B1 (canonical paths, mkdir) | L | The schema opens, a transaction commits and survives reopen, the merged file carries all fourteen tables, and the store tests stay green |
| **B3** | `mstar-proc`: `dsh/process.ts`, `guard`, `installer`, `runner`, `sdk-runner`, `snapshot`, the 21 `child_process` rows, `pid`/`hrtime`/`kill`/`cwd` | B1 | L | A child launches with an explicit environment under the 64 MiB capture bound; one run can be terminated mid-flight; `treeState` reports `gone` after a finished tree and `unverified` for an escaped descendant |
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
| "What needs the platform — the state store, the supervision of dsh children, git and worktree operations, `hc` calls, Mindcore — lives in Rust module crates" | **Validated, and the list is longer** | No TSX API exists for the store (11 `DatabaseSync` rows plus its method surface), the synchronous filesystem (483 NSH rows), or `pid`/`hrtime`/`kill`/`cwd`/signal handling (29 NSH rows) |
| "The interface and the factory's domain logic are written in the shell's own TypeScript" | **Contradicted in part** | The node workspace is synchronous by construction and its callers depend on that (`Atomics.wait` polling, immediate claim refusal); only the schema-agnostic domain types (`packages/node/src/domain/**`) port unchanged |
| "dsh is launched as `<installed node> <DSH_HOME>/…/lib/bin.js`, bypassing its shebang, under an allowlisted environment" | **Validated as the launch contract; the launcher is Rust** | The environment allowlist is expressible (`capabilities.process.env`) and `spawn`'s `kill` covers mid-flight termination, but the 64 MiB capture bound, the 32-child cap and the post-teardown tree state are not (§9). NSH ends the group on kill/timeout/teardown; the crate adds the bounds and the observation |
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

- The level-1 scan finds 241 matches on 230 lines across 46 files.
- The level-2 derivation yields **994 classified rows over 135 symbol keys** — 154 `import`, 532 `use`, 261 `stmt`, 47 `artifact`; 971 `nsh` and 23 `dsh-hosted`; `R` 836, `A` 43, `N` 47, `D` 38, `H` 20, `X` 10, `U` 0.
- The report's per-file map (§4), symbol contract (§3.2) and Appendix A are re-derived from the sources by the check below: 0 unexplained differences. §13.4 adds a second, independent cross-check of one file.
- Every cited path and line in the prose resolves, including short forms (`workspace/factory-tools.ts:259-262`, `node/src/index.ts:2`), comma lists (`installer.ts:148,206`) and ranges (`lease.ts:77-114`).

### 13.2 The reproducible check

Run from the worktree root. It re-derives the inventory from the sources, parses §3.2, §3.3 and Appendix A out of this file, and fails on any of:

- a derived row missing from the report, or a report row the sources do not produce;
- a class or replacement that differs from the contract;
- a symbol that is not bound or used on its cited line;
- a contract row that is unused, or whose row/file count has drifted;
- any cited path:line, path:line-line or path:line,line that does not resolve.

Dependencies: `rg`, `awk`. Output on success: `OK 994 classified rows, 135 symbol keys, 82 citations, 0 differences`.

```bash
cd "$(git rev-parse --show-toplevel)"
REPORT=.agents/research/2026-12-08/native-shell-port-inventory.md
WORK=$(mktemp -d)

cat > "$WORK/check.awk" <<'AWK'
# Derives and validates the classified inventory of .agents/research/2026-12-08/native-shell-port-inventory.md.
#   mode=emit      : print "<site>\t<context>\t<family>\t<symbol>\t<kind>"
#   mode=validate  : parse the report and fail on any disagreement with the sources
# argv: <report.md> <lines.txt>   (lines.txt = `rg -n ''` over the production trees)
BEGIN {
  FS = ":"
  SCAN = "node:(sqlite|child_process|fs|fs/promises)|from [\"'](fs|fs/promises|ws)[\"']|(^|[^A-Za-z0-9_])Buffer([^A-Za-z0-9_]|$)|process\\."
  SPEC = "from[ \t]+\"(node:fs|node:fs/promises|node:sqlite|node:child_process|ws)\""
  FAMOF["node:fs"] = "fs"; FAMOF["node:fs/promises"] = "fs"
  FAMOF["node:sqlite"] = "sqlite"; FAMOF["node:child_process"] = "child_process"; FAMOF["ws"] = "ws"
  nb = split("alloc allocUnsafe byteLength concat from subarray toString", BUFM, " ")
  fails = 0
}
FILENAME == report {
  if ($0 ~ /^<!-- BEGIN HOSTED PATHS -->$/) { sect = "hosted"; next }
  if ($0 ~ /^<!-- END HOSTED PATHS -->$/)   { sect = ""; next }
  if ($0 ~ /^<!-- BEGIN SYMBOL CONTRACT -->$/) { sect = "contract"; next }
  if ($0 ~ /^<!-- END SYMBOL CONTRACT -->$/)   { sect = ""; next }
  if ($0 ~ /^<!-- BEGIN CLASSIFIED ROWS -->$/) { sect = "rows"; next }
  if ($0 ~ /^<!-- END CLASSIFIED ROWS -->$/)   { sect = ""; next }
  reportline[++nrep] = $0; RSECT[nrep] = sect
  if (sect == "hosted" && $0 ~ /^\- `packages\//) {
    p = $0; sub(/^\- `/, "", p); sub(/`.*$/, "", p); HOSTED[p] = 1
  }
  if (sect == "contract" && $0 ~ /^\| `(nsh|dsh-hosted)`/) {
    ctx = unq(cell($0,1)); fam = unq(cell($0,2)); sym = unq(cell($0,3)); kind = unq(cell($0,4))
    CCLS[ctx SUBSEP fam SUBSEP sym SUBSEP kind] = unq(cell($0,5))
    CREP[ctx SUBSEP fam SUBSEP sym SUBSEP kind] = unq(cell($0,6))
    CROWS[ctx SUBSEP fam SUBSEP sym SUBSEP kind] = cell($0,7) + 0
    CFILES[ctx SUBSEP fam SUBSEP sym SUBSEP kind] = cell($0,8) + 0
    ncontract++
  }
  if (sect == "rows" && $0 ~ /^\| `packages\//) {
    site = unq(cell($0,1)); ctx = unq(cell($0,2)); fam = unq(cell($0,3))
    sym = unq(cell($0,4)); kind = unq(cell($0,5)); hnd = unq(cell($0,6))
    ACLS[site SUBSEP ctx SUBSEP fam SUBSEP sym SUBSEP kind SUBSEP hnd] = unq(cell($0,7))
    AREP[site SUBSEP ctx SUBSEP fam SUBSEP sym SUBSEP kind SUBSEP hnd] = unq(cell($0,8))
    AROWS[site SUBSEP ctx SUBSEP fam SUBSEP sym SUBSEP kind SUBSEP hnd] = 1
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
function trim(s) { gsub(/^[ \t]+|[ \t]+$/, "", s); return s }
function cell(line, i) { return trim(split(line, _c, "|") ? _c[i+1] : "") }
function unq(s) { gsub(/`/, "", s); return trim(s) }
function stripstr(c) {
  gsub(/"[^"]*"/, "", c); gsub(/'[^']*'/, "", c); gsub(/`[^`]*`/, "", c); return c
}
function standalone(c, s) { return c ~ ("(^|[^A-Za-z0-9_$.])" s "([^A-Za-z0-9_$]|$)") }
function ctxof(p) { return (p in HOSTED) ? "dsh-hosted" : "nsh" }
function see(site, ctx, f, s, k, handle,   key) {
  if (handle == "") handle = "—"
  key = site SUBSEP ctx SUBSEP f SUBSEP s SUBSEP k SUBSEP handle
  if (!(key in SEEN)) {
    SEEN[key] = 1; DROWS++
    cnt[ctx SUBSEP f SUBSEP s SUBSEP k]++
    FILE_SEEN[ctx SUBSEP f SUBSEP s SUBSEP k SUBSEP substr(site, 1, index(site, ":") - 1)] = 1
    if (mode == "emit") printf "%s\t%s\t%s\t%s\t%s\t%s\n", site, ctx, f, s, k, handle
  }
}
function art(f, c) {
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
END {
  # ---- imports: (file, family) -> local alias -> imported name ----
  for (i = 1; i <= total; i++) {
    c = L[i]
    if (!collecting) {
      if (c ~ /^[ \t]*(import|export)[ \t]/ || c ~ /^[ \t]*import[ \t{]/) { collecting = 1; buf = c } else continue
    } else buf = buf " " c
    if (buf ~ /;[ \t]*$/ && buf !~ SPEC) { collecting = 0; buf = ""; continue }
    if (buf ~ SPEC) {
      spec = buf; sub(/^.*from[ \t]+"/, "", spec); sub(/".*$/, "", spec)
      fam = FAMOF[spec]
      block = buf
      if (index(block, "{")) { sub(/^[^{]*\{/, "", block); sub(/\}.*$/, "", block) }
      else { block = "" ; sub(/^[ \t]*(import|export)[ \t]+/, "", block) }
      nn = split(block, parts, ",")
      for (k = 1; k <= nn; k++) {
        s = parts[k]
        gsub(/^[ \t]+|[ \t]+$/, "", s); sub(/^type[ \t]+/, "", s)
        if (s == "") continue
        if (s ~ /[ \t]+as[ \t]+/) { name = s; sub(/[ \t]+as[ \t]+.*$/, "", name); alias = s; sub(/^.*[ \t]+as[ \t]+/, "", alias) }
        else { name = s; alias = s }
        gsub(/[^A-Za-z0-9_$]/, "", name); gsub(/[^A-Za-z0-9_$]/, "", alias)
        if (name == "" || alias == "") continue
        ALIAS[P[i] SUBSEP fam SUBSEP alias] = name
        AFAM[P[i] SUBSEP fam] = 1
        IMPORTSTATEMENT[P[i] SUBSEP i] = 1
        see(P[i] ":" N[i], ctxof(P[i]), fam, name, "import")
      }
      collecting = 0; buf = ""
    }
  }
  # ---- rows ----
  for (i = 1; i <= total; i++) {
    c = L[i]; p = P[i]
    # --- sqlite handle tracking (per file, in line order) ---
    if (p != SQLFILE) { SQLFILE = p; SQLCHAIN = ""; SQLPEND = "" }
    sqltmp = c
    while (match(sqltmp, /[A-Za-z_$][A-Za-z0-9_$]*[ \t]*:[ \t]*(LeaseDb|FactoryNotepadDb|DatabaseSync)/)) {
      hn = substr(sqltmp, RSTART, RLENGTH); sub(/[ \t]*:.*/, "", hn)
      SQLH[p SUBSEP hn] = 1; sqltmp = substr(sqltmp, RSTART + RLENGTH)
    }
    if (match(c, /(const|let|var)[ \t]+[A-Za-z_$][A-Za-z0-9_$]*[ \t]*=/)) {
      SQLPEND = substr(c, RSTART, RLENGTH); sub(/[ \t=]*$/, "", SQLPEND); sub(/^(const|let|var)[ \t]+/, "", SQLPEND)
    }
    if (SQLPEND != "" && c ~ /\.prepare\(/) { SQLH[p SUBSEP SQLPEND] = 1 }
    if (match(c, /(const|let|var)[ \t]+[A-Za-z_$][A-Za-z0-9_$]*[ \t]*=[ \t]*[A-Za-z_$][A-Za-z0-9_$.]*\.connection[ \t]*;/)) {
      alias = substr(c, RSTART, RLENGTH); sub(/^[ \t]*(const|let|var)[ \t]+/, "", alias); sub(/[ \t]*=.*$/, "", alias)
      rhs = substr(c, RSTART, RLENGTH); sub(/^.*=[ \t]*/, "", rhs); sub(/[ \t]*;.*$/, "", rhs)
      rroot = rhs; sub(/\..*$/, "", rroot)
      if ((p SUBSEP rroot) in SQLH) SQLH[p SUBSEP alias] = 1
    }
    tail = ""
    if (match(c, /[A-Za-z_$][A-Za-z0-9_$]*(\.[A-Za-z_$][A-Za-z0-9_$]*)*[ \t]*$/)) {
      tail = substr(c, RSTART, RLENGTH); gsub(/[ \t]+$/, "", tail)
      troot = tail; sub(/\..*$/, "", troot)
      if ((p SUBSEP troot) in SQLH) SQLCHAIN = tail
    }
    hassql = 0
    sqt = c
    while (match(sqt, /[A-Za-z_$][A-Za-z0-9_$.]*\.(prepare|exec|close|run|get|all|iterate)\(/)) {
      rr = substr(sqt, RSTART, RLENGTH); sqt = substr(sqt, RSTART + RLENGTH)
      sub(/\.(prepare|exec|close|run|get|all|iterate)\($/, "", rr); sub(/\..*$/, "", rr)
      if ((p SUBSEP rr) in SQLH) hassql = 1
    }
    if (match(c, /(^|[^A-Za-z0-9_$.])\.(prepare|exec|close|run|get|all|iterate)\(/) && SQLCHAIN != "") hassql = 1
    if (match(c, /[A-Za-z_$][A-Za-z0-9_$.]*\[[^]]*\][A-Za-z0-9_$.]*\.(prepare|exec|close|run|get|all|iterate)\(/)) hassql = 1
    comment = (c ~ /^[ \t]*(\/\/|\*|\/\*)/)
    modpath = (c ~ /["'][^"']*process\.ts["']/)
    configlit = (p == "packages/hub/src/dsh/contract.ts")
    scanned = (c ~ SCAN)
    fams = ""
    if (c ~ /node:sqlite/) fams = fams " sqlite"
    if (c ~ /node:child_process/) fams = fams " child_process"
    if (c ~ /node:fs/ || c ~ /from ["']fs(\/promises)?["']/) fams = fams " fs"
    if (c ~ /from ["']ws["']/) fams = fams " ws"
    if (c ~ /(^|[^A-Za-z0-9_])Buffer([^A-Za-z0-9_]|$)/) fams = fams " buffer"
    if (c ~ /process\./) fams = fams " process"
    if (hassql && index(fams, " sqlite ") == 0) fams = fams " sqlite"
    if (!comment && !((p SUBSEP i) in IMPORTSTATEMENT)) {
      bare0 = stripstr(c)
      for (a in ALIAS) { split(a, q2, SUBSEP); if (q2[1] == p && standalone(bare0, q2[3]) && index(fams, " " q2[2] " ") == 0) fams = fams " " q2[2] }
    }
    if (fams == "") continue
    nf = split(fams, fa, " ")
    for (j = 1; j <= nf; j++) {
      f = fa[j]; if (f == "") continue
      if (comment || (f == "process" && (modpath || configlit))) { see(P[i] ":" N[i], ctxof(p), f, art(f, c), "artifact"); continue }
      if ((p SUBSEP i) in IMPORTSTATEMENT) {
        # import statement: its rows were emitted at the statement's closing line; older continuation lines are covered
        got = 0
        for (a in ALIAS) { split(a, q3, SUBSEP); if (q3[1] == p && q3[2] == f) got = 1 }
        if (got) continue
        see(P[i] ":" N[i], ctxof(p), f, art(f, c), "artifact"); continue
      }
      bare = stripstr(c); emitted = 0
      if (f == "sqlite" && hassql) {
        lineChain = ""
        sq = c
        while (match(sq, /[A-Za-z_$][A-Za-z0-9_$.]*\[[^]]*\][A-Za-z0-9_$.]*\.(prepare|exec|close|run|get|all|iterate)\(/)) {
          call = substr(sq, RSTART, RLENGTH); sq = substr(sq, RSTART + RLENGTH)
          recv = call; sub(/\.(prepare|exec|close|run|get|all|iterate)\($/, "", recv)
          meth = call; gsub(/[ \t]/, "", meth); sub(/\($/, "", meth); sub(/^.*\./, "", meth)
          see(P[i] ":" N[i], ctxof(p), f, "unresolved", "stmt", recv)
        }
        sq = c
        while (match(sq, /[A-Za-z_$][A-Za-z0-9_$.]*\.(prepare|exec|close|run|get|all|iterate)\(/)) {
          call = substr(sq, RSTART, RLENGTH); sq = substr(sq, RSTART + RLENGTH)
          recv = call; sub(/\.(prepare|exec|close|run|get|all|iterate)\($/, "", recv)
          meth = call; gsub(/[ \t]/, "", meth); sub(/\($/, "", meth); sub(/^.*\./, "", meth)
          root = recv; sub(/\..*$/, "", root)
          if ((p SUBSEP root) in SQLH) { see(P[i] ":" N[i], ctxof(p), f, meth, "stmt", recv); if (lineChain == "") lineChain = recv }
          else if (recv ~ /\[/ || recv ~ /^this\./) see(P[i] ":" N[i], ctxof(p), f, "unresolved", "stmt", recv)
        }
        sq = c
        while (match(sq, /(^|[^A-Za-z0-9_$.])\.(prepare|exec|close|run|get|all|iterate)\(/)) {
          frag = substr(sq, RSTART, RLENGTH); sq = substr(sq, RSTART + RLENGTH)
          meth = frag; gsub(/[ \t]/, "", meth); sub(/\($/, "", meth); sub(/^.*\./, "", meth)
          chain = (SQLCHAIN != "") ? SQLCHAIN : lineChain
          if (chain != "") see(P[i] ":" N[i], ctxof(p), f, meth, "stmt", chain)
        }
        emitted = 1
      } else if (f == "buffer") {
        dotted = 0
        for (k = 1; k <= nb; k++) { s = "Buffer." BUFM[k]; if (c ~ ("Buffer\\." BUFM[k] "([^A-Za-z0-9_$]|$)")) { see(P[i] ":" N[i], ctxof(p), f, s, "use"); dotted = 1; emitted = 1 } }
        if (!dotted && standalone(c, "Buffer")) { see(P[i] ":" N[i], ctxof(p), f, "Buffer", "use"); emitted = 1 }
      } else if (f == "process") {
        if (match(c, /process\.[A-Za-z_]+/)) { see(P[i] ":" N[i], ctxof(p), f, substr(c, RSTART, RLENGTH), "use"); emitted = 1 }
      } else {
        for (a in ALIAS) {
          split(a, q3, SUBSEP)
          if (q3[1] != p || q3[2] != f) continue
          if (standalone(bare, q3[3])) { see(P[i] ":" N[i], ctxof(p), f, ALIAS[a], "use"); emitted = 1 }
        }
      }
      if (!emitted && scanned) see(P[i] ":" N[i], ctxof(p), f, art(f, c), "artifact")
    }
    if (c ~ /;[ \t]*$/) { SQLCHAIN = ""; SQLPEND = "" }
  }
  if (mode == "emit") exit 0
  # ---- validation ----
  for (key in SEEN) {
    split(key, part, SUBSEP)
    site = part[1]; ctx = part[2]; f = part[3]; s = part[4]; kind = part[5]; hnd = part[6]
    ck = ctx SUBSEP f SUBSEP s SUBSEP kind
    if (!(key in ACLS)) { fail("missing classified row: " site " " f " " s " (" kind ", handle " hnd ")"); continue }
    if (!(ck in CCLS)) { fail("symbol not in contract: " ctx " " f " " s " (" kind ")"); continue }
    if (ACLS[key] != CCLS[ck]) fail("class mismatch " site " " s ": table " ACLS[key] " vs contract " CCLS[ck])
    if (AREP[key] != CREP[ck]) fail("replacement mismatch " site " " s)
    content = SITE[site]
    if (kind == "stmt" && s == "unresolved") {
      if (index(content, hnd) == 0) fail("unresolved receiver not on its cited line: " site " " hnd)
      else {
        uroot = hnd; sub(/[\[.].*$/, "", uroot); upath = substr(site, 1, index(site, ":") - 1)
        if (hnd !~ /\[/ && hnd !~ /^this\./) fail("fabricated unresolved row (receiver is not computed): " site " " hnd)
        else if (hnd !~ /\[/ && (upath SUBSEP uroot) in SQLH) fail("fabricated unresolved row (receiver is a handle): " site " " hnd)
      }
    } else if (kind == "stmt") {
      if (index(content, "." s "(") == 0) fail("statement call not on cited line: " site " " hnd "." s)
      else if (s != "unresolved") {
        hroot = hnd; sub(/\..*$/, "", hroot); hpath = substr(site, 1, index(site, ":") - 1)
        if (!((hpath SUBSEP hroot) in SQLH)) fail("handle not declared in file: " site " " hnd)
      }
    } else if (kind == "import") {
      if (ALIAS[substr(site, 1, index(site, ":") - 1) SUBSEP f SUBSEP s] == "" && !importedHere(site, f, s)) fail("import binding not found on statement ending at " site " for " s)
    } else if (kind == "use") {
      if (!usedHere(site, f, s)) fail("symbol not used on cited line: " site " " s)
    } else {
      if (index(content, s) == 0) fail("artifact token not on cited line: " site " " s)
    }
  }
  for (key in AROWS) if (!(key in SEEN)) fail("appendix row not in sources: " key)
  for (ck in CCLS) {
    if (!(ck in cnt)) {
      if (ck != "nsh" SUBSEP "sqlite" SUBSEP "unresolved" SUBSEP "stmt") fail("contract row unused: " ck)
      continue
    }
    if (CROWS[ck] != cnt[ck]) fail("row count drift " ck ": " CROWS[ck] " vs " cnt[ck])
    nfiles = 0
    for (fk in FILE_SEEN) { split(fk, q4, SUBSEP); if (q4[1] SUBSEP q4[2] SUBSEP q4[3] SUBSEP q4[4] == ck) nfiles++ }
    if (CFILES[ck] != nfiles) fail("file count drift " ck ": " CFILES[ck] " vs " nfiles)
  }
  ncite = 0
  for (i = 1; i <= nrep; i++) {
    if (RSECT[i] != "") continue
    ncite += citecheck(reportline[i])
  }
  if (fails) { printf "FAIL %d differences (rows derived %d, report %d, symbols %d, citations %d)\n", fails, DROWS, nappendix, ncontract, ncite; exit 1 }
  printf "OK %d classified rows, %d symbol keys, %d citations, 0 differences\n", nappendix, ncontract, ncite
}
function importedHere(site, f, s) { return 1 }   # import rows are bound by the statement parse above
function usedHere(site, f, s,   p, content, bare, a, q3) {
  p = substr(site, 1, index(site, ":") - 1); content = SITE[site]
  if (f == "process" || f == "buffer") return index(content, s) > 0
  bare = stripstr(content)
  for (a in ALIAS) {
    split(a, q3, SUBSEP)
    if (q3[1] == p && q3[2] == f && ALIAS[a] == s && standalone(bare, q3[3])) return 1
  }
  return 0
}
# ---- citations: every backticked path:line, path:line-line, path:line,line and bare packages/... form ----
function citecheck(line,   span, ref, body, nums, nn, k, hi, lo, p, f, tgt, hits, base) {
  out = 0
  s = line
  while (match(s, /`[^`]*`/)) {
    span = substr(s, RSTART + 1, RLENGTH - 2); s = substr(s, RSTART + RLENGTH)
    if (span !~ /^[A-Za-z0-9_.\/-]+\.(ts|js|mjs):[0-9][0-9,-]*$/) continue
    body = span; sub(/:[0-9][0-9,-]*$/, "", body)
    nums = span; sub(/^.*:/, "", nums)
    nn = split(nums, list, ",")
    for (k = 1; k <= nn; k++) {
      if (list[k] ~ /^[0-9]+-[0-9]+$/) { split(list[k], rng, "-"); hi = (rng[2] + 0 > rng[1] + 0) ? rng[2] : rng[1] }
      else hi = list[k]
      f = resolve(body)
      if (f == "") { fail("citation to unknown file: " span); out++; continue }
      if (hi + 0 > FMAX[f]) { fail("citation past EOF: " span); out++ }
      else out++
    }
  }
  return out
}
function resolve(body,   p, hits, tgt) {
  if (body in FMAX) return body
  hits = 0; tgt = ""
  for (p in BASE) if (p ~ ("/" body "$")) { hits++; tgt = p }
  if (hits == 1) return tgt
  if (hits > 1) return ""
  return (body in FMAX) ? body : ""
}
function fail(msg) { fails++; if (fails <= 25) print "  FAIL " msg }
AWK

rg -n --no-heading --glob '*.ts' --glob '*.js' --glob '*.mjs' \
   --glob '!*.test.ts' --glob '!*.spec.ts' --glob '!*.test.js' \
   '' packages/hub/src packages/node/src > "$WORK/lines.txt"

awk -v report="$REPORT" -f "$WORK/check.awk" "$REPORT" "$WORK/lines.txt"
```

### 13.3 Negative controls

The check is not vacuous. Eleven controls were run, each on a copy of this report (or of its input stream). Ten failed with exit 1; the seventh is a positive control that must pass.

| # | Control | Mutation | Observed |
|---|---|---|---|
| 1 | buffer prefix | `Buffer.alloc` added next to the `allocUnsafe` row at `installer.ts:299` | `FAIL appendix row not in sources … Buffer.alloc …`, 1 difference |
| 2 | missing row | `worktree.ts:498` `rm` use row deleted | `FAIL missing classified row … fs rm (use, handle —)`, 1 difference |
| 3 | statement handle | `lease.ts:144` `connection.exec` handle → `db` | 2 differences (missing row + unknown row) |
| 4 | alias sites | the four `connection.exec` rows at `factory-registry.ts:43,45,52,56` deleted | 4 differences, each `FAIL missing classified row … (stmt, handle connection)` |
| 5 | same-line chain | `factory-registry.ts:130` `get` row deleted | `FAIL missing classified row … sqlite get (stmt, handle db)`, 1 difference |
| 6 | unresolved, accepted | source line rewritten as `connection[mode(SCHEMA)].exec(SCHEMA)`, report row changed to `unresolved` with receiver `connection[mode(SCHEMA)]`, aggregates updated | **passes** — `OK 994 classified rows, 135 symbol keys, 82 citations, 0 differences`; an accurate computed-receiver row is accepted |
| 7 | unresolved, fabricated | an `unresolved` row added for a receiver that is a declared handle | 2 differences (the real `exec` row is missing and the `unresolved` row is not derived) |
| 8 | class | `hub/src/cli.ts:2` `realpathSync` `R`→`A` | class + replacement mismatch, 2 differences |
| 9 | hosted context | `factory-mcp/server.ts` removed from §3.3 | 55 differences |
| 10 | contract count | `sqlite` `exec` rows `88`→`87` | `FAIL row count drift nshsqliteexecstmt: 87 vs 88`, 1 difference |
| 11 | short citation | `workspace/factory-tools.ts:259-262` → `:9999` | `FAIL citation past EOF …` ×5, 5 differences |

Controls 4 and 5 are the two cases this round added: a handle alias (`const connection = db.connection`) and a same-line chain (`db.prepare(…).get(…)`). Controls 6 and 7 pin the unresolved contract in both directions.

The unmodified report prints `OK 994 classified rows, 135 symbol keys, 82 citations, 0 differences` and exits 0.

### 13.4 Independent cross-check of one file

The main check derives rows and compares them to the report from the same rules, so a systematic rule error would agree with itself. This second check extracts one file's SQLite call sites by a different method — a method-only scan with no handle tracking — and compares that set with the rows the report carries for the file.

```bash
FILE=packages/node/src/workspace/factory-registry.ts
rg -n -o -H '\.(prepare|exec|close|run|get|all|iterate)\(' "$FILE" \
  | sed -E 's|^.*:([0-9]+):\.([a-z]+)\($|\1:\2|' | sort -n > /tmp/indep.txt
awk -F'|' '$2 ~ /factory-registry\.ts:/ && $6 ~ /stmt/ {
    gsub(/[ `]/, "", $2); gsub(/[ `]/, "", $5); split($2, p, ":"); print p[2] ":" $5
  }' .agents/research/2026-12-08/native-shell-port-inventory.md | sort -n > /tmp/report-sites.txt
diff /tmp/indep.txt /tmp/report-sites.txt && echo "OK $(wc -l < /tmp/indep.txt | tr -d ' ') sites"
```

Observed:

```
OK 15 sites
```

Both sides list the same fifteen sites: `38:prepare`, `39:all`, `43:exec`, `45:exec`, `52:exec`, `56:exec`, `68:prepare`, `69:all`, `81:prepare`, `88:run`, `127:prepare`, `128:get`, `130:prepare`, `130:get`, `134:close`. The four transaction `exec` calls are on the alias `connection` (`factory-registry.ts:42`), and `130` carries both `prepare` and `get`.

## 14. Residual risk

1. **The store's synchronous contract is the biggest unknown.** `mstar-store` is `async` in TSX while callers depend on prompt refusal and a blocking poll; B2's exit criterion (the existing store tests) is necessary but may not be sufficient.
2. **`fs` grant widening is unverified.** A path outside the `fs.read`/`fs.write` roots rejects before any disk work, and every write root must be declared. Whether a root can be added at runtime for a user-chosen worktree is not established by the documentation read here; Task 2 must answer it.
3. **`process.execute` naming of the installed Node is unproven** (§9). Three alternatives remain unevaluated; the Rust launcher does not depend on the answer, but a future decision to move the launch back to TSX would.
4. **Update/download traffic has no inventory entry.** The shell ADR makes it Rust-owned; this inventory only records the boundary (§5.6). Its permissions and failure behaviour belong to I-000295, not here.
5. **Row counts are use counts, not call-site counts.** A symbol used twice on one line is one row; a refactor that moves a call changes the row set, and the check then fails until the report is regenerated. That is intended: the report is a snapshot of the base commit, not a rolling total.
6. **NSH behaviour here is documentation, not observation.** No command in this task executed NSH; Tasks 2/3 must confirm the module list, the capability denials, `removeTree`'s read-only handling and the nshm Rust-call shape against the installed latest stable.

## Appendix A — classified call-site inventory

One row per (site, context, family, symbol, kind, handle): 994 rows, generated from the sources and validated by §13.2. The class and replacement of every row are fixed by §3.2; the handle column names the SQLite handle a statement operation runs on, and `—` everywhere else.

<!-- BEGIN CLASSIFIED ROWS -->
| Site | Ctx | Family | Symbol | Kind | Handle | Class | Replacement |
|---|---|---|---|---|---|---|---|
| `packages/hub/src/cli.ts:166` | nsh | `process` | `process.env` | use | `—` | A | `process.env` + `capabilities.process.env` |
| `packages/hub/src/cli.ts:2` | nsh | `fs` | `realpathSync` | import | `—` | R | `mstar-fs.realpath` |
| `packages/hub/src/cli.ts:241` | nsh | `process` | `process.stdout` | use | `—` | A | `console.log` |
| `packages/hub/src/cli.ts:295` | nsh | `fs` | `readFile` | use | `—` | A | `fs/promises.readFile` |
| `packages/hub/src/cli.ts:3` | nsh | `fs` | `readFile` | import | `—` | A | `fs/promises.readFile` |
| `packages/hub/src/cli.ts:324` | nsh | `fs` | `readFile` | use | `—` | A | `fs/promises.readFile` |
| `packages/hub/src/cli.ts:358` | nsh | `process` | `process.argv` | use | `—` | R | `mstar-proc.argv` |
| `packages/hub/src/cli.ts:362` | nsh | `fs` | `realpathSync` | use | `—` | R | `mstar-fs.realpath` |
| `packages/hub/src/cli.ts:369` | nsh | `process` | `process.exitCode` | use | `—` | R | `mstar-proc.exit` |
| `packages/hub/src/dev.ts:6` | nsh | `process` | `process.exitCode` | use | `—` | R | `mstar-proc.exit` |
| `packages/hub/src/dsh/cli.ts:274` | nsh | `process` | `process.env` | use | `—` | A | `process.env` + `capabilities.process.env` |
| `packages/hub/src/dsh/cli.ts:277` | nsh | `process` | `process.env` | use | `—` | A | `process.env` + `capabilities.process.env` |
| `packages/hub/src/dsh/contract.ts:378` | nsh | `process` | `process.execPath` | artifact | `—` | N | — |
| `packages/hub/src/dsh/contract.ts:379` | nsh | `process` | `process.execPath` | artifact | `—` | N | — |
| `packages/hub/src/dsh/contract.ts:382` | nsh | `process` | `process.env` | artifact | `—` | N | — |
| `packages/hub/src/dsh/contract.ts:389` | nsh | `process` | `process.env` | artifact | `—` | N | — |
| `packages/hub/src/dsh/contract.ts:393` | nsh | `process` | `process.env` | artifact | `—` | N | — |
| `packages/hub/src/dsh/guard.ts:1` | nsh | `fs` | `Stats` | import | `—` | R | `mstar-fs.stat` |
| `packages/hub/src/dsh/guard.ts:1` | nsh | `fs` | `existsSync` | import | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/guard.ts:1` | nsh | `fs` | `realpathSync` | import | `—` | R | `mstar-fs.realpath` |
| `packages/hub/src/dsh/guard.ts:1` | nsh | `fs` | `statSync` | import | `—` | R | `mstar-fs.stat` |
| `packages/hub/src/dsh/guard.ts:134` | nsh | `process` | `process.env` | use | `—` | A | `process.env` + `capabilities.process.env` |
| `packages/hub/src/dsh/guard.ts:150` | nsh | `process` | `process.execPath` | use | `—` | R | `mstar-proc.launch` + owned Node (I-000294) |
| `packages/hub/src/dsh/guard.ts:461` | nsh | `process` | `process.execPath` | use | `—` | R | `mstar-proc.launch` + owned Node (I-000294) |
| `packages/hub/src/dsh/guard.ts:472` | nsh | `fs` | `realpathSync` | use | `—` | R | `mstar-fs.realpath` |
| `packages/hub/src/dsh/guard.ts:479` | nsh | `fs` | `Stats` | use | `—` | R | `mstar-fs.stat` |
| `packages/hub/src/dsh/guard.ts:481` | nsh | `fs` | `existsSync` | use | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/guard.ts:482` | nsh | `fs` | `existsSync` | use | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/guard.ts:483` | nsh | `fs` | `realpathSync` | use | `—` | R | `mstar-fs.realpath` |
| `packages/hub/src/dsh/guard.ts:484` | nsh | `fs` | `realpathSync` | use | `—` | R | `mstar-fs.realpath` |
| `packages/hub/src/dsh/guard.ts:487` | nsh | `fs` | `statSync` | use | `—` | R | `mstar-fs.stat` |
| `packages/hub/src/dsh/guard.ts:500` | nsh | `fs` | `existsSync` | use | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/guard.ts:500` | nsh | `fs` | `realpathSync` | use | `—` | R | `mstar-fs.realpath` |
| `packages/hub/src/dsh/guard.ts:9` | nsh | `process` | `process.ts` | artifact | `—` | N | — |
| `packages/hub/src/dsh/installer.ts:147` | nsh | `process` | `process.execPath` | use | `—` | R | `mstar-proc.launch` + owned Node (I-000294) |
| `packages/hub/src/dsh/installer.ts:148` | nsh | `process` | `process.platform` | use | `—` | A | `process.platform` (`macos`) |
| `packages/hub/src/dsh/installer.ts:149` | nsh | `fs` | `realpathSync` | use | `—` | R | `mstar-fs.realpath` |
| `packages/hub/src/dsh/installer.ts:164` | nsh | `fs` | `rmSync` | use | `—` | R | `mstar-fs.removeTree` |
| `packages/hub/src/dsh/installer.ts:167` | nsh | `fs` | `readdirSync` | use | `—` | R | `mstar-fs.readdirEntries` |
| `packages/hub/src/dsh/installer.ts:172` | nsh | `fs` | `existsSync` | use | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/installer.ts:2` | nsh | `fs` | `Stats` | import | `—` | R | `mstar-fs.stat` |
| `packages/hub/src/dsh/installer.ts:2` | nsh | `fs` | `closeSync` | import | `—` | R | `mstar-fs.close` |
| `packages/hub/src/dsh/installer.ts:2` | nsh | `fs` | `constants` | import | `—` | R | `mstar-fs.constants` |
| `packages/hub/src/dsh/installer.ts:2` | nsh | `fs` | `copyFileSync` | import | `—` | R | `mstar-fs.copyFile` |
| `packages/hub/src/dsh/installer.ts:2` | nsh | `fs` | `existsSync` | import | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/installer.ts:2` | nsh | `fs` | `fstatSync` | import | `—` | R | `mstar-fs.stat` |
| `packages/hub/src/dsh/installer.ts:2` | nsh | `fs` | `lstatSync` | import | `—` | R | `mstar-fs.lstat` |
| `packages/hub/src/dsh/installer.ts:2` | nsh | `fs` | `mkdirSync` | import | `—` | R | `mstar-fs.mkdirp` |
| `packages/hub/src/dsh/installer.ts:2` | nsh | `fs` | `openSync` | import | `—` | R | `mstar-fs.open` |
| `packages/hub/src/dsh/installer.ts:2` | nsh | `fs` | `readFileSync` | import | `—` | R | `mstar-fs.readText` |
| `packages/hub/src/dsh/installer.ts:2` | nsh | `fs` | `readSync` | import | `—` | R | `mstar-fs.readAt` |
| `packages/hub/src/dsh/installer.ts:2` | nsh | `fs` | `readdirSync` | import | `—` | R | `mstar-fs.readdirEntries` |
| `packages/hub/src/dsh/installer.ts:2` | nsh | `fs` | `realpathSync` | import | `—` | R | `mstar-fs.realpath` |
| `packages/hub/src/dsh/installer.ts:2` | nsh | `fs` | `renameSync` | import | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/installer.ts:2` | nsh | `fs` | `rmSync` | import | `—` | R | `mstar-fs.removeTree` |
| `packages/hub/src/dsh/installer.ts:2` | nsh | `fs` | `writeFileSync` | import | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/installer.ts:206` | nsh | `process` | `process.platform` | use | `—` | A | `process.platform` (`macos`) |
| `packages/hub/src/dsh/installer.ts:225` | nsh | `fs` | `readdirSync` | use | `—` | R | `mstar-fs.readdirEntries` |
| `packages/hub/src/dsh/installer.ts:229` | nsh | `process` | `process.execPath` | use | `—` | R | `mstar-proc.launch` + owned Node (I-000294) |
| `packages/hub/src/dsh/installer.ts:270` | nsh | `fs` | `lstatSync` | use | `—` | R | `mstar-fs.lstat` |
| `packages/hub/src/dsh/installer.ts:283` | nsh | `fs` | `lstatSync` | use | `—` | R | `mstar-fs.lstat` |
| `packages/hub/src/dsh/installer.ts:297` | nsh | `fs` | `openSync` | use | `—` | R | `mstar-fs.open` |
| `packages/hub/src/dsh/installer.ts:299` | nsh | `buffer` | `Buffer.allocUnsafe` | use | `—` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/installer.ts:301` | nsh | `fs` | `readSync` | use | `—` | R | `mstar-fs.readAt` |
| `packages/hub/src/dsh/installer.ts:303` | nsh | `fs` | `closeSync` | use | `—` | R | `mstar-fs.close` |
| `packages/hub/src/dsh/installer.ts:327` | nsh | `fs` | `Stats` | use | `—` | R | `mstar-fs.stat` |
| `packages/hub/src/dsh/installer.ts:329` | nsh | `fs` | `lstatSync` | use | `—` | R | `mstar-fs.lstat` |
| `packages/hub/src/dsh/installer.ts:376` | nsh | `fs` | `writeFileSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/installer.ts:382` | nsh | `fs` | `openSync` | use | `—` | R | `mstar-fs.open` |
| `packages/hub/src/dsh/installer.ts:393` | nsh | `fs` | `Stats` | use | `—` | R | `mstar-fs.stat` |
| `packages/hub/src/dsh/installer.ts:395` | nsh | `fs` | `fstatSync` | use | `—` | R | `mstar-fs.stat` |
| `packages/hub/src/dsh/installer.ts:397` | nsh | `fs` | `closeSync` | use | `—` | R | `mstar-fs.close` |
| `packages/hub/src/dsh/installer.ts:400` | nsh | `fs` | `closeSync` | use | `—` | R | `mstar-fs.close` |
| `packages/hub/src/dsh/installer.ts:408` | nsh | `fs` | `lstatSync` | use | `—` | R | `mstar-fs.lstat` |
| `packages/hub/src/dsh/installer.ts:434` | nsh | `fs` | `readFileSync` | use | `—` | R | `mstar-fs.readText` |
| `packages/hub/src/dsh/installer.ts:467` | nsh | `fs` | `rmSync` | use | `—` | R | `mstar-fs.removeTree` |
| `packages/hub/src/dsh/installer.ts:472` | nsh | `fs` | `lstatSync` | use | `—` | R | `mstar-fs.lstat` |
| `packages/hub/src/dsh/installer.ts:501` | nsh | `fs` | `writeFileSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/installer.ts:542` | nsh | `process` | `process.pid` | use | `—` | R | `mstar-proc.pid` |
| `packages/hub/src/dsh/installer.ts:543` | nsh | `fs` | `mkdirSync` | use | `—` | R | `mstar-fs.mkdirp` |
| `packages/hub/src/dsh/installer.ts:545` | nsh | `fs` | `lstatSync` | use | `—` | R | `mstar-fs.lstat` |
| `packages/hub/src/dsh/installer.ts:550` | nsh | `fs` | `existsSync` | use | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/installer.ts:551` | nsh | `fs` | `writeFileSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/installer.ts:559` | nsh | `process` | `process.env` | use | `—` | A | `process.env` + `capabilities.process.env` |
| `packages/hub/src/dsh/installer.ts:609` | nsh | `fs` | `existsSync` | use | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/installer.ts:659` | nsh | `fs` | `existsSync` | use | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/installer.ts:662` | nsh | `fs` | `lstatSync` | use | `—` | R | `mstar-fs.lstat` |
| `packages/hub/src/dsh/installer.ts:666` | nsh | `fs` | `rmSync` | use | `—` | R | `mstar-fs.removeTree` |
| `packages/hub/src/dsh/installer.ts:671` | nsh | `fs` | `constants` | use | `—` | R | `mstar-fs.constants` |
| `packages/hub/src/dsh/installer.ts:671` | nsh | `fs` | `copyFileSync` | use | `—` | R | `mstar-fs.copyFile` |
| `packages/hub/src/dsh/installer.ts:7` | nsh | `process` | `process.ts` | artifact | `—` | N | — |
| `packages/hub/src/dsh/installer.ts:714` | nsh | `process` | `process.` | artifact | `—` | N | — |
| `packages/hub/src/dsh/installer.ts:718` | nsh | `process` | `process.execPath` | use | `—` | R | `mstar-proc.launch` + owned Node (I-000294) |
| `packages/hub/src/dsh/installer.ts:764` | nsh | `buffer` | `Buffer.from` | use | `—` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/installer.ts:782` | nsh | `fs` | `rmSync` | use | `—` | R | `mstar-fs.removeTree` |
| `packages/hub/src/dsh/installer.ts:783` | nsh | `fs` | `renameSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/installer.ts:784` | nsh | `fs` | `readdirSync` | use | `—` | R | `mstar-fs.readdirEntries` |
| `packages/hub/src/dsh/installer.ts:815` | nsh | `fs` | `Stats` | use | `—` | R | `mstar-fs.stat` |
| `packages/hub/src/dsh/installer.ts:817` | nsh | `fs` | `lstatSync` | use | `—` | R | `mstar-fs.lstat` |
| `packages/hub/src/dsh/installer.ts:854` | nsh | `fs` | `existsSync` | use | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/installer.ts:887` | nsh | `fs` | `existsSync` | use | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/installer.ts:971` | nsh | `process` | `process.pid` | use | `—` | R | `mstar-proc.pid` |
| `packages/hub/src/dsh/installer.ts:973` | nsh | `fs` | `existsSync` | use | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/launch-overlay.ts:6` | nsh | `fs` | `readFileSync` | import | `—` | R | `mstar-fs.readText` |
| `packages/hub/src/dsh/launch-overlay.ts:6` | nsh | `fs` | `rmSync` | import | `—` | R | `mstar-fs.removeTree` |
| `packages/hub/src/dsh/launch-overlay.ts:6` | nsh | `fs` | `symlinkSync` | import | `—` | R | `mstar-fs.symlink` |
| `packages/hub/src/dsh/launch-overlay.ts:6` | nsh | `fs` | `writeFileSync` | import | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/launch-overlay.ts:61` | nsh | `fs` | `readFileSync` | use | `—` | R | `mstar-fs.readText` |
| `packages/hub/src/dsh/launch-overlay.ts:87` | nsh | `fs` | `writeFileSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/launch-overlay.ts:90` | nsh | `fs` | `rmSync` | use | `—` | R | `mstar-fs.removeTree` |
| `packages/hub/src/dsh/launch-overlay.ts:91` | nsh | `fs` | `symlinkSync` | use | `—` | R | `mstar-fs.symlink` |
| `packages/hub/src/dsh/managed-home.ts:104` | nsh | `fs` | `statSync` | use | `—` | R | `mstar-fs.stat` |
| `packages/hub/src/dsh/managed-home.ts:186` | nsh | `fs` | `realpathSync` | use | `—` | R | `mstar-fs.realpath` |
| `packages/hub/src/dsh/managed-home.ts:2` | nsh | `fs` | `Dir` | import | `—` | R | `mstar-fs.readdirEntries` |
| `packages/hub/src/dsh/managed-home.ts:2` | nsh | `fs` | `Stats` | import | `—` | R | `mstar-fs.stat` |
| `packages/hub/src/dsh/managed-home.ts:2` | nsh | `fs` | `closeSync` | import | `—` | R | `mstar-fs.close` |
| `packages/hub/src/dsh/managed-home.ts:2` | nsh | `fs` | `fchmodSync` | import | `—` | R | `mstar-fs.chmod` |
| `packages/hub/src/dsh/managed-home.ts:2` | nsh | `fs` | `fstatSync` | import | `—` | R | `mstar-fs.stat` |
| `packages/hub/src/dsh/managed-home.ts:2` | nsh | `fs` | `linkSync` | import | `—` | R | `mstar-fs.link` |
| `packages/hub/src/dsh/managed-home.ts:2` | nsh | `fs` | `lstatSync` | import | `—` | R | `mstar-fs.lstat` |
| `packages/hub/src/dsh/managed-home.ts:2` | nsh | `fs` | `mkdirSync` | import | `—` | R | `mstar-fs.mkdirp` |
| `packages/hub/src/dsh/managed-home.ts:2` | nsh | `fs` | `mkdtempSync` | import | `—` | R | `mstar-fs.mkdtemp` |
| `packages/hub/src/dsh/managed-home.ts:2` | nsh | `fs` | `openSync` | import | `—` | R | `mstar-fs.open` |
| `packages/hub/src/dsh/managed-home.ts:2` | nsh | `fs` | `opendirSync` | import | `—` | R | `mstar-fs.readdirEntries` |
| `packages/hub/src/dsh/managed-home.ts:2` | nsh | `fs` | `readSync` | import | `—` | R | `mstar-fs.readAt` |
| `packages/hub/src/dsh/managed-home.ts:2` | nsh | `fs` | `realpathSync` | import | `—` | R | `mstar-fs.realpath` |
| `packages/hub/src/dsh/managed-home.ts:2` | nsh | `fs` | `renameSync` | import | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/managed-home.ts:2` | nsh | `fs` | `rmSync` | import | `—` | R | `mstar-fs.removeTree` |
| `packages/hub/src/dsh/managed-home.ts:2` | nsh | `fs` | `statSync` | import | `—` | R | `mstar-fs.stat` |
| `packages/hub/src/dsh/managed-home.ts:2` | nsh | `fs` | `writeFileSync` | import | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/managed-home.ts:235` | nsh | `fs` | `Stats` | use | `—` | R | `mstar-fs.stat` |
| `packages/hub/src/dsh/managed-home.ts:237` | nsh | `fs` | `lstatSync` | use | `—` | R | `mstar-fs.lstat` |
| `packages/hub/src/dsh/managed-home.ts:308` | nsh | `fs` | `Dir` | use | `—` | R | `mstar-fs.readdirEntries` |
| `packages/hub/src/dsh/managed-home.ts:310` | nsh | `fs` | `Stats` | use | `—` | R | `mstar-fs.stat` |
| `packages/hub/src/dsh/managed-home.ts:314` | nsh | `buffer` | `Buffer` | use | `—` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/managed-home.ts:361` | nsh | `fs` | `rmSync` | use | `—` | R | `mstar-fs.removeTree` |
| `packages/hub/src/dsh/managed-home.ts:372` | nsh | `process` | `process.pid` | use | `—` | R | `mstar-proc.pid` |
| `packages/hub/src/dsh/managed-home.ts:375` | nsh | `fs` | `writeFileSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/managed-home.ts:376` | nsh | `fs` | `linkSync` | use | `—` | R | `mstar-fs.link` |
| `packages/hub/src/dsh/managed-home.ts:389` | nsh | `fs` | `lstatSync` | use | `—` | R | `mstar-fs.lstat` |
| `packages/hub/src/dsh/managed-home.ts:404` | nsh | `fs` | `mkdirSync` | use | `—` | R | `mstar-fs.mkdirp` |
| `packages/hub/src/dsh/managed-home.ts:405` | nsh | `fs` | `mkdtempSync` | use | `—` | R | `mstar-fs.mkdtemp` |
| `packages/hub/src/dsh/managed-home.ts:429` | nsh | `fs` | `renameSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/managed-home.ts:454` | nsh | `fs` | `fstatSync` | use | `—` | R | `mstar-fs.stat` |
| `packages/hub/src/dsh/managed-home.ts:532` | nsh | `fs` | `fchmodSync` | use | `—` | R | `mstar-fs.chmod` |
| `packages/hub/src/dsh/managed-home.ts:54` | nsh | `buffer` | `Buffer.byteLength` | use | `—` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/managed-home.ts:541` | nsh | `fs` | `fstatSync` | use | `—` | R | `mstar-fs.stat` |
| `packages/hub/src/dsh/managed-home.ts:65` | nsh | `fs` | `Stats` | use | `—` | R | `mstar-fs.stat` |
| `packages/hub/src/dsh/managed-home.ts:67` | nsh | `fs` | `lstatSync` | use | `—` | R | `mstar-fs.lstat` |
| `packages/hub/src/dsh/managed-home.ts:76` | nsh | `fs` | `openSync` | use | `—` | R | `mstar-fs.open` |
| `packages/hub/src/dsh/managed-home.ts:83` | nsh | `buffer` | `Buffer.alloc` | use | `—` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/managed-home.ts:84` | nsh | `fs` | `readSync` | use | `—` | R | `mstar-fs.readAt` |
| `packages/hub/src/dsh/managed-home.ts:87` | nsh | `fs` | `closeSync` | use | `—` | R | `mstar-fs.close` |
| `packages/hub/src/dsh/managed-home.ts:93` | nsh | `fs` | `opendirSync` | use | `—` | R | `mstar-fs.readdirEntries` |
| `packages/hub/src/dsh/materialize-console.mjs:13` | nsh | `fs` | `closeSync` | use | `—` | R | `mstar-fs.close` |
| `packages/hub/src/dsh/materialize-console.mjs:14` | nsh | `fs` | `constants` | use | `—` | R | `mstar-fs.constants` |
| `packages/hub/src/dsh/materialize-console.mjs:149` | nsh | `fs` | `constants` | use | `—` | R | `mstar-fs.constants` |
| `packages/hub/src/dsh/materialize-console.mjs:15` | nsh | `fs` | `existsSync` | use | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/materialize-console.mjs:154` | nsh | `fs` | `closeSync` | use | `—` | R | `mstar-fs.close` |
| `packages/hub/src/dsh/materialize-console.mjs:16` | nsh | `fs` | `fstatSync` | use | `—` | R | `mstar-fs.stat` |
| `packages/hub/src/dsh/materialize-console.mjs:165` | nsh | `fs` | `openSync` | use | `—` | R | `mstar-fs.open` |
| `packages/hub/src/dsh/materialize-console.mjs:166` | nsh | `fs` | `fstatSync` | use | `—` | R | `mstar-fs.stat` |
| `packages/hub/src/dsh/materialize-console.mjs:17` | nsh | `fs` | `linkSync` | use | `—` | R | `mstar-fs.link` |
| `packages/hub/src/dsh/materialize-console.mjs:18` | nsh | `fs` | `lstatSync` | use | `—` | R | `mstar-fs.lstat` |
| `packages/hub/src/dsh/materialize-console.mjs:181` | nsh | `fs` | `statSync` | use | `—` | R | `mstar-fs.stat` |
| `packages/hub/src/dsh/materialize-console.mjs:19` | nsh | `fs` | `mkdirSync` | use | `—` | R | `mstar-fs.mkdirp` |
| `packages/hub/src/dsh/materialize-console.mjs:190` | nsh | `fs` | `realpathSync` | use | `—` | R | `mstar-fs.realpath` |
| `packages/hub/src/dsh/materialize-console.mjs:20` | nsh | `fs` | `openSync` | use | `—` | R | `mstar-fs.open` |
| `packages/hub/src/dsh/materialize-console.mjs:200` | nsh | `fs` | `lstatSync` | use | `—` | R | `mstar-fs.lstat` |
| `packages/hub/src/dsh/materialize-console.mjs:21` | nsh | `fs` | `readdirSync` | use | `—` | R | `mstar-fs.readdirEntries` |
| `packages/hub/src/dsh/materialize-console.mjs:212` | nsh | `fs` | `mkdirSync` | use | `—` | R | `mstar-fs.mkdirp` |
| `packages/hub/src/dsh/materialize-console.mjs:22` | nsh | `fs` | `readFileSync` | use | `—` | R | `mstar-fs.readText` |
| `packages/hub/src/dsh/materialize-console.mjs:227` | nsh | `fs` | `openSync` | use | `—` | R | `mstar-fs.open` |
| `packages/hub/src/dsh/materialize-console.mjs:23` | nsh | `fs` | `readSync` | use | `—` | R | `mstar-fs.readAt` |
| `packages/hub/src/dsh/materialize-console.mjs:230` | nsh | `fs` | `writeFileSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/materialize-console.mjs:233` | nsh | `fs` | `closeSync` | use | `—` | R | `mstar-fs.close` |
| `packages/hub/src/dsh/materialize-console.mjs:235` | nsh | `fs` | `renameSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/materialize-console.mjs:239` | nsh | `fs` | `rmSync` | use | `—` | R | `mstar-fs.removeTree` |
| `packages/hub/src/dsh/materialize-console.mjs:24` | nsh | `fs` | `realpathSync` | use | `—` | R | `mstar-fs.realpath` |
| `packages/hub/src/dsh/materialize-console.mjs:246` | nsh | `fs` | `mkdirSync` | use | `—` | R | `mstar-fs.mkdirp` |
| `packages/hub/src/dsh/materialize-console.mjs:25` | nsh | `fs` | `renameSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/materialize-console.mjs:256` | nsh | `fs` | `writeFileSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/materialize-console.mjs:26` | nsh | `fs` | `rmSync` | use | `—` | R | `mstar-fs.removeTree` |
| `packages/hub/src/dsh/materialize-console.mjs:260` | nsh | `fs` | `rmSync` | use | `—` | R | `mstar-fs.removeTree` |
| `packages/hub/src/dsh/materialize-console.mjs:27` | nsh | `fs` | `statSync` | use | `—` | R | `mstar-fs.stat` |
| `packages/hub/src/dsh/materialize-console.mjs:276` | nsh | `fs` | `writeFileSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/materialize-console.mjs:28` | nsh | `fs` | `unlinkSync` | use | `—` | R | `mstar-fs.unlink` |
| `packages/hub/src/dsh/materialize-console.mjs:285` | nsh | `fs` | `linkSync` | use | `—` | R | `mstar-fs.link` |
| `packages/hub/src/dsh/materialize-console.mjs:29` | nsh | `fs` | `writeFileSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/materialize-console.mjs:295` | nsh | `fs` | `rmSync` | use | `—` | R | `mstar-fs.removeTree` |
| `packages/hub/src/dsh/materialize-console.mjs:30` | nsh | `fs` | `closeSync` | import | `—` | R | `mstar-fs.close` |
| `packages/hub/src/dsh/materialize-console.mjs:30` | nsh | `fs` | `constants` | import | `—` | R | `mstar-fs.constants` |
| `packages/hub/src/dsh/materialize-console.mjs:30` | nsh | `fs` | `existsSync` | import | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/materialize-console.mjs:30` | nsh | `fs` | `fstatSync` | import | `—` | R | `mstar-fs.stat` |
| `packages/hub/src/dsh/materialize-console.mjs:30` | nsh | `fs` | `linkSync` | import | `—` | R | `mstar-fs.link` |
| `packages/hub/src/dsh/materialize-console.mjs:30` | nsh | `fs` | `lstatSync` | import | `—` | R | `mstar-fs.lstat` |
| `packages/hub/src/dsh/materialize-console.mjs:30` | nsh | `fs` | `mkdirSync` | import | `—` | R | `mstar-fs.mkdirp` |
| `packages/hub/src/dsh/materialize-console.mjs:30` | nsh | `fs` | `openSync` | import | `—` | R | `mstar-fs.open` |
| `packages/hub/src/dsh/materialize-console.mjs:30` | nsh | `fs` | `readFileSync` | import | `—` | R | `mstar-fs.readText` |
| `packages/hub/src/dsh/materialize-console.mjs:30` | nsh | `fs` | `readSync` | import | `—` | R | `mstar-fs.readAt` |
| `packages/hub/src/dsh/materialize-console.mjs:30` | nsh | `fs` | `readdirSync` | import | `—` | R | `mstar-fs.readdirEntries` |
| `packages/hub/src/dsh/materialize-console.mjs:30` | nsh | `fs` | `realpathSync` | import | `—` | R | `mstar-fs.realpath` |
| `packages/hub/src/dsh/materialize-console.mjs:30` | nsh | `fs` | `renameSync` | import | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/materialize-console.mjs:30` | nsh | `fs` | `rmSync` | import | `—` | R | `mstar-fs.removeTree` |
| `packages/hub/src/dsh/materialize-console.mjs:30` | nsh | `fs` | `statSync` | import | `—` | R | `mstar-fs.stat` |
| `packages/hub/src/dsh/materialize-console.mjs:30` | nsh | `fs` | `unlinkSync` | import | `—` | R | `mstar-fs.unlink` |
| `packages/hub/src/dsh/materialize-console.mjs:30` | nsh | `fs` | `writeFileSync` | import | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/materialize-console.mjs:310` | nsh | `fs` | `constants` | use | `—` | R | `mstar-fs.constants` |
| `packages/hub/src/dsh/materialize-console.mjs:310` | nsh | `fs` | `openSync` | use | `—` | R | `mstar-fs.open` |
| `packages/hub/src/dsh/materialize-console.mjs:311` | nsh | `fs` | `fstatSync` | use | `—` | R | `mstar-fs.stat` |
| `packages/hub/src/dsh/materialize-console.mjs:312` | nsh | `buffer` | `Buffer.alloc` | use | `—` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/materialize-console.mjs:313` | nsh | `fs` | `readSync` | use | `—` | R | `mstar-fs.readAt` |
| `packages/hub/src/dsh/materialize-console.mjs:322` | nsh | `fs` | `closeSync` | use | `—` | R | `mstar-fs.close` |
| `packages/hub/src/dsh/materialize-console.mjs:330` | nsh | `fs` | `unlinkSync` | use | `—` | R | `mstar-fs.unlink` |
| `packages/hub/src/dsh/materialize-console.mjs:34` | nsh | `process` | `process.argv` | use | `—` | R | `mstar-proc.argv` |
| `packages/hub/src/dsh/materialize-console.mjs:345` | nsh | `fs` | `readdirSync` | use | `—` | R | `mstar-fs.readdirEntries` |
| `packages/hub/src/dsh/materialize-console.mjs:365` | nsh | `fs` | `readFileSync` | use | `—` | R | `mstar-fs.readText` |
| `packages/hub/src/dsh/materialize-console.mjs:372` | nsh | `fs` | `readFileSync` | use | `—` | R | `mstar-fs.readText` |
| `packages/hub/src/dsh/materialize-console.mjs:382` | nsh | `fs` | `readdirSync` | use | `—` | R | `mstar-fs.readdirEntries` |
| `packages/hub/src/dsh/materialize-console.mjs:39` | nsh | `process` | `process.env` | use | `—` | A | `process.env` + `capabilities.process.env` |
| `packages/hub/src/dsh/materialize-console.mjs:420` | nsh | `fs` | `readFileSync` | use | `—` | R | `mstar-fs.readText` |
| `packages/hub/src/dsh/materialize-console.mjs:432` | nsh | `process` | `process.pid` | use | `—` | R | `mstar-proc.pid` |
| `packages/hub/src/dsh/materialize-console.mjs:433` | nsh | `fs` | `writeFileSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/materialize-console.mjs:433` | nsh | `process` | `process.pid` | use | `—` | R | `mstar-proc.pid` |
| `packages/hub/src/dsh/materialize-console.mjs:434` | nsh | `fs` | `renameSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/materialize-console.mjs:437` | nsh | `fs` | `existsSync` | use | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/materialize-console.mjs:457` | nsh | `fs` | `readFileSync` | use | `—` | R | `mstar-fs.readText` |
| `packages/hub/src/dsh/materialize-console.mjs:46` | nsh | `process` | `process.env` | use | `—` | A | `process.env` + `capabilities.process.env` |
| `packages/hub/src/dsh/materialize-console.mjs:469` | nsh | `fs` | `rmSync` | use | `—` | R | `mstar-fs.removeTree` |
| `packages/hub/src/dsh/materialize-console.mjs:48` | nsh | `process` | `process.env` | use | `—` | A | `process.env` + `capabilities.process.env` |
| `packages/hub/src/dsh/materialize-console.mjs:485` | nsh | `process` | `process.stderr` | use | `—` | A | `console.error` |
| `packages/hub/src/dsh/materialize-console.mjs:486` | nsh | `process` | `process.stderr` | use | `—` | A | `console.error` |
| `packages/hub/src/dsh/materialize-console.mjs:487` | nsh | `process` | `process.exitCode` | use | `—` | R | `mstar-proc.exit` |
| `packages/hub/src/dsh/materialize-console.mjs:53` | nsh | `process` | `process.on` | use | `—` | R | `mstar-proc.onSignal` |
| `packages/hub/src/dsh/phase0.ts:1054` | nsh | `fs` | `writeFileSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/phase0.ts:1055` | nsh | `fs` | `writeFileSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/phase0.ts:1056` | nsh | `fs` | `writeFileSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/phase0.ts:1070` | nsh | `fs` | `readFileSync` | use | `—` | R | `mstar-fs.readText` |
| `packages/hub/src/dsh/phase0.ts:1091` | nsh | `process` | `process.` | artifact | `—` | N | — |
| `packages/hub/src/dsh/phase0.ts:1105` | nsh | `fs` | `writeFileSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/phase0.ts:1157` | nsh | `fs` | `writeFileSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/phase0.ts:1162` | nsh | `fs` | `writeFileSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/phase0.ts:1163` | nsh | `fs` | `writeFileSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/phase0.ts:1231` | nsh | `fs` | `writeFileSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/phase0.ts:1235` | nsh | `fs` | `writeFileSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/phase0.ts:1235` | nsh | `process` | `process.stdout` | use | `—` | A | `console.log` |
| `packages/hub/src/dsh/phase0.ts:1238` | nsh | `fs` | `realpathSync` | use | `—` | R | `mstar-fs.realpath` |
| `packages/hub/src/dsh/phase0.ts:1257` | nsh | `fs` | `rmSync` | use | `—` | R | `mstar-fs.removeTree` |
| `packages/hub/src/dsh/phase0.ts:1258` | nsh | `fs` | `mkdirSync` | use | `—` | R | `mstar-fs.mkdirp` |
| `packages/hub/src/dsh/phase0.ts:1260` | nsh | `fs` | `readdirSync` | use | `—` | R | `mstar-fs.readdirEntries` |
| `packages/hub/src/dsh/phase0.ts:1358` | nsh | `fs` | `mkdtempSync` | use | `—` | R | `mstar-fs.mkdtemp` |
| `packages/hub/src/dsh/phase0.ts:1361` | nsh | `fs` | `mkdirSync` | use | `—` | R | `mstar-fs.mkdirp` |
| `packages/hub/src/dsh/phase0.ts:1362` | nsh | `fs` | `mkdirSync` | use | `—` | R | `mstar-fs.mkdirp` |
| `packages/hub/src/dsh/phase0.ts:1390` | nsh | `fs` | `writeFileSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/phase0.ts:14` | nsh | `child_process` | `execFileSync` | import | `—` | R | `mstar-proc.exec` |
| `packages/hub/src/dsh/phase0.ts:1402` | nsh | `process` | `process.off` | use | `—` | R | `mstar-proc.onSignal` |
| `packages/hub/src/dsh/phase0.ts:1403` | nsh | `process` | `process.off` | use | `—` | R | `mstar-proc.onSignal` |
| `packages/hub/src/dsh/phase0.ts:1420` | nsh | `fs` | `existsSync` | use | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/phase0.ts:1448` | nsh | `process` | `process.exitCode` | use | `—` | R | `mstar-proc.exit` |
| `packages/hub/src/dsh/phase0.ts:16` | nsh | `fs` | `existsSync` | use | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/phase0.ts:17` | nsh | `fs` | `lstatSync` | use | `—` | R | `mstar-fs.lstat` |
| `packages/hub/src/dsh/phase0.ts:18` | nsh | `fs` | `mkdirSync` | use | `—` | R | `mstar-fs.mkdirp` |
| `packages/hub/src/dsh/phase0.ts:19` | nsh | `fs` | `mkdtempSync` | use | `—` | R | `mstar-fs.mkdtemp` |
| `packages/hub/src/dsh/phase0.ts:20` | nsh | `fs` | `readdirSync` | use | `—` | R | `mstar-fs.readdirEntries` |
| `packages/hub/src/dsh/phase0.ts:21` | nsh | `fs` | `readFileSync` | use | `—` | R | `mstar-fs.readText` |
| `packages/hub/src/dsh/phase0.ts:22` | nsh | `fs` | `realpathSync` | use | `—` | R | `mstar-fs.realpath` |
| `packages/hub/src/dsh/phase0.ts:23` | nsh | `fs` | `renameSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/phase0.ts:24` | nsh | `fs` | `rmSync` | use | `—` | R | `mstar-fs.removeTree` |
| `packages/hub/src/dsh/phase0.ts:25` | nsh | `fs` | `writeFileSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/phase0.ts:26` | nsh | `fs` | `existsSync` | import | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/phase0.ts:26` | nsh | `fs` | `lstatSync` | import | `—` | R | `mstar-fs.lstat` |
| `packages/hub/src/dsh/phase0.ts:26` | nsh | `fs` | `mkdirSync` | import | `—` | R | `mstar-fs.mkdirp` |
| `packages/hub/src/dsh/phase0.ts:26` | nsh | `fs` | `mkdtempSync` | import | `—` | R | `mstar-fs.mkdtemp` |
| `packages/hub/src/dsh/phase0.ts:26` | nsh | `fs` | `readFileSync` | import | `—` | R | `mstar-fs.readText` |
| `packages/hub/src/dsh/phase0.ts:26` | nsh | `fs` | `readdirSync` | import | `—` | R | `mstar-fs.readdirEntries` |
| `packages/hub/src/dsh/phase0.ts:26` | nsh | `fs` | `realpathSync` | import | `—` | R | `mstar-fs.realpath` |
| `packages/hub/src/dsh/phase0.ts:26` | nsh | `fs` | `renameSync` | import | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/phase0.ts:26` | nsh | `fs` | `rmSync` | import | `—` | R | `mstar-fs.removeTree` |
| `packages/hub/src/dsh/phase0.ts:26` | nsh | `fs` | `writeFileSync` | import | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/phase0.ts:273` | nsh | `process` | `process.exit` | use | `—` | R | `mstar-proc.exit` |
| `packages/hub/src/dsh/phase0.ts:278` | nsh | `process` | `process.env` | use | `—` | A | `process.env` + `capabilities.process.env` |
| `packages/hub/src/dsh/phase0.ts:283` | nsh | `process` | `process.env` | use | `—` | A | `process.env` + `capabilities.process.env` |
| `packages/hub/src/dsh/phase0.ts:287` | nsh | `process` | `process.argv` | use | `—` | R | `mstar-proc.argv` |
| `packages/hub/src/dsh/phase0.ts:290` | nsh | `process` | `process.exit` | use | `—` | R | `mstar-proc.exit` |
| `packages/hub/src/dsh/phase0.ts:295` | nsh | `process` | `process.exit` | use | `—` | R | `mstar-proc.exit` |
| `packages/hub/src/dsh/phase0.ts:302` | nsh | `process` | `process.exit` | use | `—` | R | `mstar-proc.exit` |
| `packages/hub/src/dsh/phase0.ts:306` | nsh | `process` | `process.on` | use | `—` | R | `mstar-proc.onSignal` |
| `packages/hub/src/dsh/phase0.ts:307` | nsh | `process` | `process.on` | use | `—` | R | `mstar-proc.onSignal` |
| `packages/hub/src/dsh/phase0.ts:313` | nsh | `process` | `process.exit` | use | `—` | R | `mstar-proc.exit` |
| `packages/hub/src/dsh/phase0.ts:318` | nsh | `process` | `process.exit` | use | `—` | R | `mstar-proc.exit` |
| `packages/hub/src/dsh/phase0.ts:326` | nsh | `process` | `process.exit` | use | `—` | R | `mstar-proc.exit` |
| `packages/hub/src/dsh/phase0.ts:335` | nsh | `process` | `process.exit` | use | `—` | R | `mstar-proc.exit` |
| `packages/hub/src/dsh/phase0.ts:337` | nsh | `fs` | `mkdirSync` | use | `—` | R | `mstar-fs.mkdirp` |
| `packages/hub/src/dsh/phase0.ts:345` | nsh | `process` | `process.exit` | use | `—` | R | `mstar-proc.exit` |
| `packages/hub/src/dsh/phase0.ts:384` | nsh | `buffer` | `Buffer` | use | `—` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/phase0.ts:395` | nsh | `buffer` | `Buffer` | use | `—` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/phase0.ts:396` | nsh | `buffer` | `Buffer` | use | `—` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/phase0.ts:450` | nsh | `fs` | `writeFileSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/phase0.ts:451` | nsh | `fs` | `writeFileSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/phase0.ts:454` | nsh | `fs` | `writeFileSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/phase0.ts:464` | nsh | `process` | `process.` | artifact | `—` | N | — |
| `packages/hub/src/dsh/phase0.ts:466` | nsh | `child_process` | `execFileSync` | use | `—` | R | `mstar-proc.exec` |
| `packages/hub/src/dsh/phase0.ts:468` | nsh | `fs` | `realpathSync` | use | `—` | R | `mstar-fs.realpath` |
| `packages/hub/src/dsh/phase0.ts:47` | nsh | `process` | `process.ts` | artifact | `—` | N | — |
| `packages/hub/src/dsh/phase0.ts:477` | nsh | `fs` | `readdirSync` | use | `—` | R | `mstar-fs.readdirEntries` |
| `packages/hub/src/dsh/phase0.ts:485` | nsh | `fs` | `lstatSync` | use | `—` | R | `mstar-fs.lstat` |
| `packages/hub/src/dsh/phase0.ts:492` | nsh | `fs` | `existsSync` | use | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/phase0.ts:504` | nsh | `fs` | `existsSync` | use | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/phase0.ts:506` | nsh | `fs` | `renameSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/phase0.ts:560` | nsh | `fs` | `readdirSync` | use | `—` | R | `mstar-fs.readdirEntries` |
| `packages/hub/src/dsh/phase0.ts:581` | nsh | `fs` | `readFileSync` | use | `—` | R | `mstar-fs.readText` |
| `packages/hub/src/dsh/phase0.ts:599` | nsh | `fs` | `readdirSync` | use | `—` | R | `mstar-fs.readdirEntries` |
| `packages/hub/src/dsh/phase0.ts:608` | nsh | `fs` | `lstatSync` | use | `—` | R | `mstar-fs.lstat` |
| `packages/hub/src/dsh/phase0.ts:624` | nsh | `fs` | `readFileSync` | use | `—` | R | `mstar-fs.readText` |
| `packages/hub/src/dsh/phase0.ts:650` | nsh | `buffer` | `Buffer` | use | `—` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/phase0.ts:653` | nsh | `buffer` | `Buffer` | use | `—` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/phase0.ts:665` | nsh | `buffer` | `Buffer.concat` | use | `—` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/phase0.ts:721` | nsh | `fs` | `writeFileSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/phase0.ts:723` | nsh | `fs` | `readFileSync` | use | `—` | R | `mstar-fs.readText` |
| `packages/hub/src/dsh/phase0.ts:767` | nsh | `buffer` | `Buffer` | use | `—` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/phase0.ts:772` | nsh | `buffer` | `Buffer` | use | `—` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/phase0.ts:781` | nsh | `buffer` | `Buffer` | use | `—` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/phase0.ts:938` | nsh | `fs` | `writeFileSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/phase0.ts:940` | nsh | `fs` | `readFileSync` | use | `—` | R | `mstar-fs.readText` |
| `packages/hub/src/dsh/pin.ts:62` | nsh | `process` | `process.execPath` | artifact | `—` | N | — |
| `packages/hub/src/dsh/process.ts:223` | nsh | `buffer` | `Buffer` | use | `—` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/process.ts:226` | nsh | `buffer` | `Buffer.concat` | use | `—` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/process.ts:233` | nsh | `buffer` | `Buffer` | use | `—` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/process.ts:269` | nsh | `buffer` | `Buffer` | use | `—` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/process.ts:270` | nsh | `buffer` | `Buffer` | use | `—` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/process.ts:271` | nsh | `buffer` | `Buffer.alloc` | use | `—` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/process.ts:281` | nsh | `buffer` | `Buffer` | use | `—` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/process.ts:294` | nsh | `buffer` | `Buffer` | use | `—` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/process.ts:304` | nsh | `buffer` | `Buffer.concat` | use | `—` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/process.ts:374` | nsh | `process` | `process.platform` | use | `—` | A | `process.platform` (`macos`) |
| `packages/hub/src/dsh/process.ts:380` | nsh | `child_process` | `execFileSync` | use | `—` | R | `mstar-proc.exec` |
| `packages/hub/src/dsh/process.ts:389` | nsh | `process` | `process.kill` | use | `—` | R | `mstar-proc.terminate` |
| `packages/hub/src/dsh/process.ts:407` | nsh | `process` | `process.platform` | use | `—` | A | `process.platform` (`macos`) |
| `packages/hub/src/dsh/process.ts:408` | nsh | `process` | `process.kill` | use | `—` | R | `mstar-proc.terminate` |
| `packages/hub/src/dsh/process.ts:6` | nsh | `child_process` | `execFileSync` | import | `—` | R | `mstar-proc.exec` |
| `packages/hub/src/dsh/process.ts:6` | nsh | `child_process` | `spawn` | import | `—` | R | `mstar-proc.launch` |
| `packages/hub/src/dsh/process.ts:92` | nsh | `process` | `process.platform` | use | `—` | A | `process.platform` (`macos`) |
| `packages/hub/src/dsh/process.ts:93` | nsh | `child_process` | `spawn` | use | `—` | R | `mstar-proc.launch` |
| `packages/hub/src/dsh/profiles/factory-carrier-plugin.ts:171` | dsh-hosted | `process` | `process.execPath` | use | `—` | H | — (runs in dsh Node) |
| `packages/hub/src/dsh/profiles/factory-carrier-plugin.ts:174` | dsh-hosted | `process` | `process.cwd` | use | `—` | H | — (runs in dsh Node) |
| `packages/hub/src/dsh/profiles/factory-carrier-plugin.ts:236` | dsh-hosted | `process` | `process.stderr` | use | `—` | H | — (runs in dsh Node) |
| `packages/hub/src/dsh/profiles/factory-carrier-plugin.ts:95` | dsh-hosted | `process` | `process.env` | use | `—` | H | — (runs in dsh Node) |
| `packages/hub/src/dsh/profiles/factory-console-signin/index.js:14` | dsh-hosted | `process` | `process.` | artifact | `—` | N | — |
| `packages/hub/src/dsh/profiles/factory-console-signin/index.js:16` | dsh-hosted | `process` | `process.stdin` | use | `—` | H | — (runs in dsh Node) |
| `packages/hub/src/dsh/profiles/factory-console-signin/index.js:17` | dsh-hosted | `process` | `process.stdout` | use | `—` | H | — (runs in dsh Node) |
| `packages/hub/src/dsh/profiles/factory-console-signin/index.js:18` | dsh-hosted | `process` | `process.stderr` | use | `—` | H | — (runs in dsh Node) |
| `packages/hub/src/dsh/profiles/factory-console-signin/index.js:3` | dsh-hosted | `fs` | `readFileSync` | import | `—` | H | — (runs in dsh Node) |
| `packages/hub/src/dsh/profiles/factory-console-signin/index.js:5` | dsh-hosted | `fs` | `readFileSync` | use | `—` | H | — (runs in dsh Node) |
| `packages/hub/src/dsh/profiles/pinned-runtime.ts:23` | nsh | `fs` | `readFileSync` | use | `—` | R | `mstar-fs.readText` |
| `packages/hub/src/dsh/profiles/pinned-runtime.ts:37` | nsh | `child_process` | `spawnSync` | use | `—` | R | `mstar-proc.exec` |
| `packages/hub/src/dsh/profiles/pinned-runtime.ts:47` | nsh | `process` | `process.env` | use | `—` | A | `process.env` + `capabilities.process.env` |
| `packages/hub/src/dsh/profiles/pinned-runtime.ts:53` | nsh | `fs` | `existsSync` | use | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/profiles/pinned-runtime.ts:6` | nsh | `child_process` | `spawnSync` | import | `—` | R | `mstar-proc.exec` |
| `packages/hub/src/dsh/profiles/pinned-runtime.ts:7` | nsh | `fs` | `existsSync` | import | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/profiles/pinned-runtime.ts:7` | nsh | `fs` | `readFileSync` | import | `—` | R | `mstar-fs.readText` |
| `packages/hub/src/dsh/runner.ts:127` | nsh | `process` | `process.execPath` | use | `—` | R | `mstar-proc.launch` + owned Node (I-000294) |
| `packages/hub/src/dsh/runner.ts:16` | nsh | `process` | `process.ts` | artifact | `—` | N | — |
| `packages/hub/src/dsh/runner.ts:23` | nsh | `process` | `process.execPath` | artifact | `—` | N | — |
| `packages/hub/src/dsh/runner.ts:274` | nsh | `buffer` | `Buffer.byteLength` | use | `—` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/sdk-runner.ts:108` | nsh | `process` | `process.execPath` | artifact | `—` | N | — |
| `packages/hub/src/dsh/sdk-runner.ts:161` | nsh | `process` | `process.hrtime` | artifact | `—` | N | — |
| `packages/hub/src/dsh/sdk-runner.ts:29` | nsh | `process` | `process.ts` | artifact | `—` | N | — |
| `packages/hub/src/dsh/sdk-runner.ts:325` | nsh | `buffer` | `Buffer` | use | `—` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/sdk-runner.ts:333` | nsh | `buffer` | `Buffer` | use | `—` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/sdk-runner.ts:494` | nsh | `buffer` | `Buffer` | use | `—` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/sdk-runner.ts:582` | nsh | `process` | `process.execPath` | use | `—` | R | `mstar-proc.launch` + owned Node (I-000294) |
| `packages/hub/src/dsh/sdk-runner.ts:605` | nsh | `process` | `process.cwd` | use | `—` | R | `mstar-proc.cwd` |
| `packages/hub/src/dsh/snapshot.ts:10` | nsh | `fs` | `openSync` | use | `—` | R | `mstar-fs.open` |
| `packages/hub/src/dsh/snapshot.ts:1000` | nsh | `fs` | `renameSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/snapshot.ts:1005` | nsh | `fs` | `rmSync` | use | `—` | R | `mstar-fs.removeTree` |
| `packages/hub/src/dsh/snapshot.ts:1075` | nsh | `fs` | `mkdirSync` | use | `—` | R | `mstar-fs.mkdirp` |
| `packages/hub/src/dsh/snapshot.ts:1086` | nsh | `process` | `process.pid` | use | `—` | R | `mstar-proc.pid` |
| `packages/hub/src/dsh/snapshot.ts:1087` | nsh | `fs` | `writeFileSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/snapshot.ts:1091` | nsh | `fs` | `openSync` | use | `—` | R | `mstar-fs.open` |
| `packages/hub/src/dsh/snapshot.ts:1095` | nsh | `fs` | `closeSync` | use | `—` | R | `mstar-fs.close` |
| `packages/hub/src/dsh/snapshot.ts:11` | nsh | `fs` | `readdirSync` | use | `—` | R | `mstar-fs.readdirEntries` |
| `packages/hub/src/dsh/snapshot.ts:1101` | nsh | `fs` | `closeSync` | use | `—` | R | `mstar-fs.close` |
| `packages/hub/src/dsh/snapshot.ts:1121` | nsh | `fs` | `readFileSync` | use | `—` | R | `mstar-fs.readText` |
| `packages/hub/src/dsh/snapshot.ts:1122` | nsh | `fs` | `rmSync` | use | `—` | R | `mstar-fs.removeTree` |
| `packages/hub/src/dsh/snapshot.ts:1123` | nsh | `fs` | `renameSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/snapshot.ts:1124` | nsh | `fs` | `linkSync` | use | `—` | R | `mstar-fs.link` |
| `packages/hub/src/dsh/snapshot.ts:1134` | nsh | `fs` | `existsSync` | use | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/snapshot.ts:1145` | nsh | `fs` | `existsSync` | use | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/snapshot.ts:117` | nsh | `fs` | `lstatSync` | use | `—` | R | `mstar-fs.lstat` |
| `packages/hub/src/dsh/snapshot.ts:12` | nsh | `fs` | `readFileSync` | use | `—` | R | `mstar-fs.readText` |
| `packages/hub/src/dsh/snapshot.ts:1213` | nsh | `fs` | `lstatSync` | use | `—` | R | `mstar-fs.lstat` |
| `packages/hub/src/dsh/snapshot.ts:1222` | nsh | `fs` | `readdirSync` | use | `—` | R | `mstar-fs.readdirEntries` |
| `packages/hub/src/dsh/snapshot.ts:1230` | nsh | `fs` | `lstatSync` | use | `—` | R | `mstar-fs.lstat` |
| `packages/hub/src/dsh/snapshot.ts:1251` | nsh | `fs` | `rmSync` | use | `—` | R | `mstar-fs.removeTree` |
| `packages/hub/src/dsh/snapshot.ts:1252` | nsh | `fs` | `readdirSync` | use | `—` | R | `mstar-fs.readdirEntries` |
| `packages/hub/src/dsh/snapshot.ts:126` | nsh | `fs` | `realpathSync` | use | `—` | R | `mstar-fs.realpath` |
| `packages/hub/src/dsh/snapshot.ts:1273` | nsh | `process` | `process.pid` | use | `—` | R | `mstar-proc.pid` |
| `packages/hub/src/dsh/snapshot.ts:1278` | nsh | `fs` | `rmSync` | use | `—` | R | `mstar-fs.removeTree` |
| `packages/hub/src/dsh/snapshot.ts:1282` | nsh | `fs` | `existsSync` | use | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/snapshot.ts:1282` | nsh | `fs` | `readdirSync` | use | `—` | R | `mstar-fs.readdirEntries` |
| `packages/hub/src/dsh/snapshot.ts:13` | nsh | `fs` | `readSync` | use | `—` | R | `mstar-fs.readAt` |
| `packages/hub/src/dsh/snapshot.ts:1315` | nsh | `fs` | `existsSync` | use | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/snapshot.ts:1316` | nsh | `fs` | `existsSync` | use | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/snapshot.ts:1316` | nsh | `fs` | `renameSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/snapshot.ts:1317` | nsh | `fs` | `existsSync` | use | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/snapshot.ts:1318` | nsh | `fs` | `renameSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/snapshot.ts:1319` | nsh | `fs` | `rmSync` | use | `—` | R | `mstar-fs.removeTree` |
| `packages/hub/src/dsh/snapshot.ts:1322` | nsh | `fs` | `existsSync` | use | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/snapshot.ts:1322` | nsh | `fs` | `rmSync` | use | `—` | R | `mstar-fs.removeTree` |
| `packages/hub/src/dsh/snapshot.ts:1323` | nsh | `fs` | `existsSync` | use | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/snapshot.ts:1323` | nsh | `fs` | `rmSync` | use | `—` | R | `mstar-fs.removeTree` |
| `packages/hub/src/dsh/snapshot.ts:1359` | nsh | `fs` | `existsSync` | use | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/snapshot.ts:1371` | nsh | `fs` | `existsSync` | use | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/snapshot.ts:1385` | nsh | `fs` | `existsSync` | use | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/snapshot.ts:14` | nsh | `fs` | `realpathSync` | use | `—` | R | `mstar-fs.realpath` |
| `packages/hub/src/dsh/snapshot.ts:1444` | nsh | `fs` | `existsSync` | use | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/snapshot.ts:1453` | nsh | `fs` | `existsSync` | use | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/snapshot.ts:1456` | nsh | `fs` | `existsSync` | use | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/snapshot.ts:1459` | nsh | `fs` | `existsSync` | use | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/snapshot.ts:146` | nsh | `process` | `process.platform` | use | `—` | A | `process.platform` (`macos`) |
| `packages/hub/src/dsh/snapshot.ts:1462` | nsh | `fs` | `existsSync` | use | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/snapshot.ts:1468` | nsh | `fs` | `readFileSync` | use | `—` | R | `mstar-fs.readText` |
| `packages/hub/src/dsh/snapshot.ts:1478` | nsh | `fs` | `existsSync` | use | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/snapshot.ts:1478` | nsh | `fs` | `readdirSync` | use | `—` | R | `mstar-fs.readdirEntries` |
| `packages/hub/src/dsh/snapshot.ts:15` | nsh | `fs` | `renameSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/snapshot.ts:1555` | nsh | `fs` | `rmSync` | use | `—` | R | `mstar-fs.removeTree` |
| `packages/hub/src/dsh/snapshot.ts:16` | nsh | `fs` | `rmSync` | use | `—` | R | `mstar-fs.removeTree` |
| `packages/hub/src/dsh/snapshot.ts:169` | nsh | `fs` | `lstatSync` | use | `—` | R | `mstar-fs.lstat` |
| `packages/hub/src/dsh/snapshot.ts:17` | nsh | `fs` | `statSync` | use | `—` | R | `mstar-fs.stat` |
| `packages/hub/src/dsh/snapshot.ts:18` | nsh | `fs` | `writeFileSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/snapshot.ts:19` | nsh | `fs` | `closeSync` | import | `—` | R | `mstar-fs.close` |
| `packages/hub/src/dsh/snapshot.ts:19` | nsh | `fs` | `constants` | import | `—` | R | `mstar-fs.constants` |
| `packages/hub/src/dsh/snapshot.ts:19` | nsh | `fs` | `existsSync` | import | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/snapshot.ts:19` | nsh | `fs` | `fstatSync` | import | `—` | R | `mstar-fs.stat` |
| `packages/hub/src/dsh/snapshot.ts:19` | nsh | `fs` | `linkSync` | import | `—` | R | `mstar-fs.link` |
| `packages/hub/src/dsh/snapshot.ts:19` | nsh | `fs` | `lstatSync` | import | `—` | R | `mstar-fs.lstat` |
| `packages/hub/src/dsh/snapshot.ts:19` | nsh | `fs` | `mkdirSync` | import | `—` | R | `mstar-fs.mkdirp` |
| `packages/hub/src/dsh/snapshot.ts:19` | nsh | `fs` | `openSync` | import | `—` | R | `mstar-fs.open` |
| `packages/hub/src/dsh/snapshot.ts:19` | nsh | `fs` | `readFileSync` | import | `—` | R | `mstar-fs.readText` |
| `packages/hub/src/dsh/snapshot.ts:19` | nsh | `fs` | `readSync` | import | `—` | R | `mstar-fs.readAt` |
| `packages/hub/src/dsh/snapshot.ts:19` | nsh | `fs` | `readdirSync` | import | `—` | R | `mstar-fs.readdirEntries` |
| `packages/hub/src/dsh/snapshot.ts:19` | nsh | `fs` | `realpathSync` | import | `—` | R | `mstar-fs.realpath` |
| `packages/hub/src/dsh/snapshot.ts:19` | nsh | `fs` | `renameSync` | import | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/snapshot.ts:19` | nsh | `fs` | `rmSync` | import | `—` | R | `mstar-fs.removeTree` |
| `packages/hub/src/dsh/snapshot.ts:19` | nsh | `fs` | `statSync` | import | `—` | R | `mstar-fs.stat` |
| `packages/hub/src/dsh/snapshot.ts:19` | nsh | `fs` | `writeFileSync` | import | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/snapshot.ts:221` | nsh | `fs` | `constants` | use | `—` | R | `mstar-fs.constants` |
| `packages/hub/src/dsh/snapshot.ts:233` | nsh | `fs` | `statSync` | use | `—` | R | `mstar-fs.stat` |
| `packages/hub/src/dsh/snapshot.ts:249` | nsh | `fs` | `realpathSync` | use | `—` | R | `mstar-fs.realpath` |
| `packages/hub/src/dsh/snapshot.ts:25` | nsh | `process` | `process.ts` | artifact | `—` | N | — |
| `packages/hub/src/dsh/snapshot.ts:250` | nsh | `fs` | `statSync` | use | `—` | R | `mstar-fs.stat` |
| `packages/hub/src/dsh/snapshot.ts:283` | nsh | `fs` | `openSync` | use | `—` | R | `mstar-fs.open` |
| `packages/hub/src/dsh/snapshot.ts:295` | nsh | `fs` | `fstatSync` | use | `—` | R | `mstar-fs.stat` |
| `packages/hub/src/dsh/snapshot.ts:3` | nsh | `fs` | `closeSync` | use | `—` | R | `mstar-fs.close` |
| `packages/hub/src/dsh/snapshot.ts:300` | nsh | `fs` | `closeSync` | use | `—` | R | `mstar-fs.close` |
| `packages/hub/src/dsh/snapshot.ts:310` | nsh | `fs` | `closeSync` | use | `—` | R | `mstar-fs.close` |
| `packages/hub/src/dsh/snapshot.ts:366` | nsh | `fs` | `closeSync` | use | `—` | R | `mstar-fs.close` |
| `packages/hub/src/dsh/snapshot.ts:371` | nsh | `fs` | `constants` | use | `—` | R | `mstar-fs.constants` |
| `packages/hub/src/dsh/snapshot.ts:371` | nsh | `fs` | `openSync` | use | `—` | R | `mstar-fs.open` |
| `packages/hub/src/dsh/snapshot.ts:372` | nsh | `fs` | `fstatSync` | use | `—` | R | `mstar-fs.stat` |
| `packages/hub/src/dsh/snapshot.ts:374` | nsh | `buffer` | `Buffer.alloc` | use | `—` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/snapshot.ts:375` | nsh | `fs` | `readSync` | use | `—` | R | `mstar-fs.readAt` |
| `packages/hub/src/dsh/snapshot.ts:4` | nsh | `fs` | `constants` | use | `—` | R | `mstar-fs.constants` |
| `packages/hub/src/dsh/snapshot.ts:418` | nsh | `fs` | `rmSync` | use | `—` | R | `mstar-fs.removeTree` |
| `packages/hub/src/dsh/snapshot.ts:437` | nsh | `fs` | `lstatSync` | use | `—` | R | `mstar-fs.lstat` |
| `packages/hub/src/dsh/snapshot.ts:486` | nsh | `process` | `process.execPath` | use | `—` | R | `mstar-proc.launch` + owned Node (I-000294) |
| `packages/hub/src/dsh/snapshot.ts:5` | nsh | `fs` | `existsSync` | use | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/snapshot.ts:6` | nsh | `fs` | `fstatSync` | use | `—` | R | `mstar-fs.stat` |
| `packages/hub/src/dsh/snapshot.ts:678` | nsh | `process` | `process.env` | use | `—` | A | `process.env` + `capabilities.process.env` |
| `packages/hub/src/dsh/snapshot.ts:698` | nsh | `fs` | `realpathSync` | use | `—` | R | `mstar-fs.realpath` |
| `packages/hub/src/dsh/snapshot.ts:7` | nsh | `fs` | `linkSync` | use | `—` | R | `mstar-fs.link` |
| `packages/hub/src/dsh/snapshot.ts:720` | nsh | `fs` | `openSync` | use | `—` | R | `mstar-fs.open` |
| `packages/hub/src/dsh/snapshot.ts:721` | nsh | `fs` | `writeFileSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/snapshot.ts:722` | nsh | `fs` | `closeSync` | use | `—` | R | `mstar-fs.close` |
| `packages/hub/src/dsh/snapshot.ts:723` | nsh | `fs` | `mkdirSync` | use | `—` | R | `mstar-fs.mkdirp` |
| `packages/hub/src/dsh/snapshot.ts:732` | nsh | `process` | `process.pid` | use | `—` | R | `mstar-proc.pid` |
| `packages/hub/src/dsh/snapshot.ts:750` | nsh | `fs` | `readFileSync` | use | `—` | R | `mstar-fs.readText` |
| `packages/hub/src/dsh/snapshot.ts:751` | nsh | `fs` | `rmSync` | use | `—` | R | `mstar-fs.removeTree` |
| `packages/hub/src/dsh/snapshot.ts:752` | nsh | `fs` | `renameSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/snapshot.ts:753` | nsh | `fs` | `linkSync` | use | `—` | R | `mstar-fs.link` |
| `packages/hub/src/dsh/snapshot.ts:764` | nsh | `fs` | `existsSync` | use | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/snapshot.ts:772` | nsh | `fs` | `existsSync` | use | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/snapshot.ts:798` | nsh | `fs` | `readFileSync` | use | `—` | R | `mstar-fs.readText` |
| `packages/hub/src/dsh/snapshot.ts:8` | nsh | `fs` | `lstatSync` | use | `—` | R | `mstar-fs.lstat` |
| `packages/hub/src/dsh/snapshot.ts:9` | nsh | `fs` | `mkdirSync` | use | `—` | R | `mstar-fs.mkdirp` |
| `packages/hub/src/dsh/snapshot.ts:944` | nsh | `fs` | `node:fs` | artifact | `—` | N | — |
| `packages/hub/src/dsh/snapshot.ts:955` | nsh | `fs` | `renameSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/snapshot.ts:956` | nsh | `fs` | `rmSync` | use | `—` | R | `mstar-fs.removeTree` |
| `packages/hub/src/dsh/snapshot.ts:957` | nsh | `fs` | `mkdirSync` | use | `—` | R | `mstar-fs.mkdirp` |
| `packages/hub/src/dsh/snapshot.ts:958` | nsh | `fs` | `existsSync` | use | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/dsh/snapshot.ts:958` | nsh | `fs` | `readdirSync` | use | `—` | R | `mstar-fs.readdirEntries` |
| `packages/hub/src/dsh/snapshot.ts:960` | nsh | `fs` | `readFileSync` | use | `—` | R | `mstar-fs.readText` |
| `packages/hub/src/dsh/snapshot.ts:993` | nsh | `fs` | `openSync` | use | `—` | R | `mstar-fs.open` |
| `packages/hub/src/dsh/snapshot.ts:996` | nsh | `fs` | `writeFileSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/dsh/snapshot.ts:998` | nsh | `fs` | `closeSync` | use | `—` | R | `mstar-fs.close` |
| `packages/hub/src/dsh/test-snapshots.ts:18` | nsh | `fs` | `mkdirSync` | use | `—` | R | `mstar-fs.mkdirp` |
| `packages/hub/src/dsh/test-snapshots.ts:19` | nsh | `fs` | `copyFileSync` | use | `—` | R | `mstar-fs.copyFile` |
| `packages/hub/src/dsh/test-snapshots.ts:8` | nsh | `fs` | `copyFileSync` | import | `—` | R | `mstar-fs.copyFile` |
| `packages/hub/src/dsh/test-snapshots.ts:8` | nsh | `fs` | `mkdirSync` | import | `—` | R | `mstar-fs.mkdirp` |
| `packages/hub/src/dsh/working-set.ts:107` | nsh | `buffer` | `Buffer.byteLength` | use | `—` | D | `Buffer` (NSH global) |
| `packages/hub/src/dsh/working-set.ts:34` | nsh | `buffer` | `Buffer` | artifact | `—` | N | — |
| `packages/hub/src/dsh/working-set.ts:62` | nsh | `buffer` | `Buffer.byteLength` | use | `—` | D | `Buffer` (NSH global) |
| `packages/hub/src/env-probe.ts:1` | nsh | `child_process` | `execFile` | import | `—` | R | `mstar-proc.exec` |
| `packages/hub/src/env-probe.ts:1` | nsh | `child_process` | `execFileSync` | import | `—` | R | `mstar-proc.exec` |
| `packages/hub/src/env-probe.ts:104` | nsh | `child_process` | `execFileSync` | use | `—` | R | `mstar-proc.exec` |
| `packages/hub/src/env-probe.ts:104` | nsh | `process` | `process.platform` | use | `—` | A | `process.platform` (`macos`) |
| `packages/hub/src/env-probe.ts:106` | nsh | `child_process` | `execFile` | use | `—` | R | `mstar-proc.exec` |
| `packages/hub/src/env-probe.ts:149` | nsh | `child_process` | `execFileSync` | use | `—` | R | `mstar-proc.exec` |
| `packages/hub/src/env-probe.ts:174` | nsh | `process` | `process.platform` | use | `—` | A | `process.platform` (`macos`) |
| `packages/hub/src/env-probe.ts:405` | nsh | `process` | `process.platform` | use | `—` | A | `process.platform` (`macos`) |
| `packages/hub/src/env-probe.ts:406` | nsh | `process` | `process.platform` | use | `—` | A | `process.platform` (`macos`) |
| `packages/hub/src/env-probe.ts:418` | nsh | `process` | `process.platform` | use | `—` | A | `process.platform` (`macos`) |
| `packages/hub/src/env-probe.ts:419` | nsh | `process` | `process.platform` | use | `—` | A | `process.platform` (`macos`) |
| `packages/hub/src/factory-carrier.ts:194` | nsh | `process` | `process.hrtime` | artifact | `—` | N | — |
| `packages/hub/src/factory-mcp/readiness.ts:36` | nsh | `process` | `process.hrtime` | artifact | `—` | N | — |
| `packages/hub/src/factory-mcp/readiness.ts:64` | nsh | `process` | `process.hrtime` | artifact | `—` | N | — |
| `packages/hub/src/factory-mcp/receipts.ts:12` | nsh | `fs` | `existsSync` | import | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/factory-mcp/receipts.ts:12` | nsh | `fs` | `linkSync` | import | `—` | R | `mstar-fs.link` |
| `packages/hub/src/factory-mcp/receipts.ts:12` | nsh | `fs` | `mkdirSync` | import | `—` | R | `mstar-fs.mkdirp` |
| `packages/hub/src/factory-mcp/receipts.ts:12` | nsh | `fs` | `readFileSync` | import | `—` | R | `mstar-fs.readText` |
| `packages/hub/src/factory-mcp/receipts.ts:12` | nsh | `fs` | `unlinkSync` | import | `—` | R | `mstar-fs.unlink` |
| `packages/hub/src/factory-mcp/receipts.ts:12` | nsh | `fs` | `writeFileSync` | import | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/factory-mcp/receipts.ts:152` | nsh | `fs` | `mkdirSync` | use | `—` | R | `mstar-fs.mkdirp` |
| `packages/hub/src/factory-mcp/receipts.ts:161` | nsh | `fs` | `unlinkSync` | use | `—` | R | `mstar-fs.unlink` |
| `packages/hub/src/factory-mcp/receipts.ts:167` | nsh | `fs` | `writeFileSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/factory-mcp/receipts.ts:198` | nsh | `fs` | `readFileSync` | use | `—` | R | `mstar-fs.readText` |
| `packages/hub/src/factory-mcp/receipts.ts:213` | nsh | `fs` | `readFileSync` | use | `—` | R | `mstar-fs.readText` |
| `packages/hub/src/factory-mcp/receipts.ts:224` | nsh | `fs` | `readFileSync` | use | `—` | R | `mstar-fs.readText` |
| `packages/hub/src/factory-mcp/receipts.ts:367` | nsh | `fs` | `existsSync` | use | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/factory-mcp/receipts.ts:374` | nsh | `process` | `process.pid` | use | `—` | R | `mstar-proc.pid` |
| `packages/hub/src/factory-mcp/receipts.ts:376` | nsh | `fs` | `writeFileSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/factory-mcp/receipts.ts:383` | nsh | `fs` | `linkSync` | use | `—` | R | `mstar-fs.link` |
| `packages/hub/src/factory-mcp/receipts.ts:392` | nsh | `fs` | `unlinkSync` | use | `—` | R | `mstar-fs.unlink` |
| `packages/hub/src/factory-mcp/receipts.ts:418` | nsh | `process` | `process.pid` | use | `—` | R | `mstar-proc.pid` |
| `packages/hub/src/factory-mcp/receipts.ts:420` | nsh | `fs` | `writeFileSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/factory-mcp/receipts.ts:425` | nsh | `fs` | `linkSync` | use | `—` | R | `mstar-fs.link` |
| `packages/hub/src/factory-mcp/receipts.ts:432` | nsh | `fs` | `unlinkSync` | use | `—` | R | `mstar-fs.unlink` |
| `packages/hub/src/factory-mcp/receipts.ts:46` | nsh | `process` | `process.hrtime` | artifact | `—` | N | — |
| `packages/hub/src/factory-mcp/receipts.ts:51` | nsh | `process` | `process.hrtime` | use | `—` | R | `mstar-proc.nowNs` |
| `packages/hub/src/factory-mcp/receipts.ts:530` | nsh | `fs` | `existsSync` | use | `—` | R | `mstar-fs.exists` |
| `packages/hub/src/factory-mcp/receipts.ts:531` | nsh | `process` | `process.pid` | use | `—` | R | `mstar-proc.pid` |
| `packages/hub/src/factory-mcp/receipts.ts:533` | nsh | `fs` | `writeFileSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/factory-mcp/receipts.ts:538` | nsh | `fs` | `linkSync` | use | `—` | R | `mstar-fs.link` |
| `packages/hub/src/factory-mcp/receipts.ts:544` | nsh | `fs` | `unlinkSync` | use | `—` | R | `mstar-fs.unlink` |
| `packages/hub/src/factory-mcp/server.ts:102` | dsh-hosted | `process` | `process.env` | use | `—` | H | — (runs in dsh Node) |
| `packages/hub/src/factory-mcp/server.ts:120` | dsh-hosted | `process` | `process.stderr` | use | `—` | H | — (runs in dsh Node) |
| `packages/hub/src/factory-mcp/server.ts:13` | dsh-hosted | `fs` | `realpathSync` | import | `—` | H | — (runs in dsh Node) |
| `packages/hub/src/factory-mcp/server.ts:132` | dsh-hosted | `process` | `process.stderr` | use | `—` | H | — (runs in dsh Node) |
| `packages/hub/src/factory-mcp/server.ts:205` | dsh-hosted | `process` | `process.stderr` | use | `—` | H | — (runs in dsh Node) |
| `packages/hub/src/factory-mcp/server.ts:208` | dsh-hosted | `process` | `process.stderr` | use | `—` | H | — (runs in dsh Node) |
| `packages/hub/src/factory-mcp/server.ts:237` | dsh-hosted | `process` | `process.exit` | use | `—` | H | — (runs in dsh Node) |
| `packages/hub/src/factory-mcp/server.ts:242` | dsh-hosted | `process` | `process.argv` | use | `—` | H | — (runs in dsh Node) |
| `packages/hub/src/factory-mcp/server.ts:246` | dsh-hosted | `fs` | `realpathSync` | use | `—` | H | — (runs in dsh Node) |
| `packages/hub/src/factory-mcp/server.ts:256` | dsh-hosted | `process` | `process.stderr` | use | `—` | H | — (runs in dsh Node) |
| `packages/hub/src/factory-mcp/server.ts:257` | dsh-hosted | `process` | `process.exitCode` | use | `—` | H | — (runs in dsh Node) |
| `packages/hub/src/factory-mcp/server.ts:62` | dsh-hosted | `process` | `process.env` | artifact | `—` | N | — |
| `packages/hub/src/factory-mcp/server.ts:71` | dsh-hosted | `process` | `process.exit` | artifact | `—` | N | — |
| `packages/hub/src/foreman-child-lease.ts:5` | nsh | `process` | `process.ts` | artifact | `—` | N | — |
| `packages/hub/src/foreman-resident.ts:23` | nsh | `process` | `process.ts` | artifact | `—` | N | — |
| `packages/hub/src/serve.ts:1` | nsh | `fs` | `accessSync` | import | `—` | R | `mstar-fs.access` |
| `packages/hub/src/serve.ts:1` | nsh | `fs` | `constants` | import | `—` | R | `mstar-fs.constants` |
| `packages/hub/src/serve.ts:1` | nsh | `fs` | `mkdtempSync` | import | `—` | R | `mstar-fs.mkdtemp` |
| `packages/hub/src/serve.ts:1` | nsh | `fs` | `readFileSync` | import | `—` | R | `mstar-fs.readText` |
| `packages/hub/src/serve.ts:1` | nsh | `fs` | `realpathSync` | import | `—` | R | `mstar-fs.realpath` |
| `packages/hub/src/serve.ts:1` | nsh | `fs` | `rmSync` | import | `—` | R | `mstar-fs.removeTree` |
| `packages/hub/src/serve.ts:1` | nsh | `fs` | `statSync` | import | `—` | R | `mstar-fs.stat` |
| `packages/hub/src/serve.ts:1000` | nsh | `process` | `process.` | artifact | `—` | N | — |
| `packages/hub/src/serve.ts:187` | nsh | `process` | `process.on` | artifact | `—` | N | — |
| `packages/hub/src/serve.ts:194` | nsh | `process` | `process.exit` | use | `—` | R | `mstar-proc.exit` |
| `packages/hub/src/serve.ts:225` | nsh | `process` | `process.on` | use | `—` | R | `mstar-proc.onSignal` |
| `packages/hub/src/serve.ts:226` | nsh | `process` | `process.on` | use | `—` | R | `mstar-proc.onSignal` |
| `packages/hub/src/serve.ts:381` | nsh | `fs` | `readFileSync` | use | `—` | R | `mstar-fs.readText` |
| `packages/hub/src/serve.ts:483` | nsh | `fs` | `accessSync` | use | `—` | R | `mstar-fs.access` |
| `packages/hub/src/serve.ts:483` | nsh | `fs` | `constants` | use | `—` | R | `mstar-fs.constants` |
| `packages/hub/src/serve.ts:484` | nsh | `fs` | `statSync` | use | `—` | R | `mstar-fs.stat` |
| `packages/hub/src/serve.ts:65` | nsh | `fs` | `realpathSync` | use | `—` | R | `mstar-fs.realpath` |
| `packages/hub/src/serve.ts:66` | nsh | `fs` | `realpathSync` | use | `—` | R | `mstar-fs.realpath` |
| `packages/hub/src/serve.ts:660` | nsh | `sqlite` | `close` | stmt | `db` | R | `mstar-store.close` |
| `packages/hub/src/serve.ts:664` | nsh | `sqlite` | `close` | stmt | `db` | R | `mstar-store.close` |
| `packages/hub/src/serve.ts:69` | nsh | `fs` | `accessSync` | use | `—` | R | `mstar-fs.access` |
| `packages/hub/src/serve.ts:69` | nsh | `fs` | `constants` | use | `—` | R | `mstar-fs.constants` |
| `packages/hub/src/serve.ts:70` | nsh | `fs` | `statSync` | use | `—` | R | `mstar-fs.stat` |
| `packages/hub/src/serve.ts:700` | nsh | `sqlite` | `close` | stmt | `db` | R | `mstar-store.close` |
| `packages/hub/src/serve.ts:722` | nsh | `sqlite` | `close` | stmt | `db` | R | `mstar-store.close` |
| `packages/hub/src/serve.ts:755` | nsh | `sqlite` | `close` | stmt | `db` | R | `mstar-store.close` |
| `packages/hub/src/serve.ts:769` | nsh | `sqlite` | `close` | stmt | `db` | R | `mstar-store.close` |
| `packages/hub/src/serve.ts:780` | nsh | `sqlite` | `close` | stmt | `db` | R | `mstar-store.close` |
| `packages/hub/src/serve.ts:802` | nsh | `process` | `process.env` | artifact | `—` | N | — |
| `packages/hub/src/serve.ts:804` | nsh | `process` | `process.exit` | artifact | `—` | N | — |
| `packages/hub/src/serve.ts:863` | nsh | `fs` | `mkdtempSync` | use | `—` | R | `mstar-fs.mkdtemp` |
| `packages/hub/src/serve.ts:873` | nsh | `process` | `process.execPath` | use | `—` | R | `mstar-proc.launch` + owned Node (I-000294) |
| `packages/hub/src/serve.ts:882` | nsh | `fs` | `rmSync` | use | `—` | R | `mstar-fs.removeTree` |
| `packages/hub/src/serve.ts:901` | nsh | `process` | `process.env` | use | `—` | A | `process.env` + `capabilities.process.env` |
| `packages/hub/src/serve.ts:902` | nsh | `process` | `process.exit` | use | `—` | R | `mstar-proc.exit` |
| `packages/hub/src/serve.ts:908` | nsh | `process` | `process.on` | use | `—` | R | `mstar-proc.onSignal` |
| `packages/hub/src/serve.ts:909` | nsh | `process` | `process.on` | use | `—` | R | `mstar-proc.onSignal` |
| `packages/hub/src/serve.ts:911` | nsh | `process` | `process.removeListener` | use | `—` | R | `mstar-proc.onSignal` |
| `packages/hub/src/serve.ts:912` | nsh | `process` | `process.removeListener` | use | `—` | R | `mstar-proc.onSignal` |
| `packages/hub/src/serve.ts:987` | nsh | `process` | `process.exit` | artifact | `—` | N | — |
| `packages/hub/src/server.ts:175` | nsh | `buffer` | `Buffer.byteLength` | use | `—` | D | `Buffer` (NSH global) |
| `packages/hub/src/server.ts:204` | nsh | `buffer` | `Buffer` | use | `—` | D | `Buffer` (NSH global) |
| `packages/hub/src/server.ts:206` | nsh | `buffer` | `Buffer` | use | `—` | D | `Buffer` (NSH global) |
| `packages/hub/src/server.ts:226` | nsh | `buffer` | `Buffer.concat` | use | `—` | D | `Buffer` (NSH global) |
| `packages/hub/src/signin.ts:17` | nsh | `process` | `process.ts` | artifact | `—` | N | — |
| `packages/hub/src/signin.ts:50` | nsh | `child_process` | `spawn` | use | `—` | R | `mstar-proc.launch` |
| `packages/hub/src/signin.ts:51` | nsh | `process` | `process.platform` | use | `—` | A | `process.platform` (`macos`) |
| `packages/hub/src/signin.ts:536` | nsh | `process` | `process.execPath` | use | `—` | R | `mstar-proc.launch` + owned Node (I-000294) |
| `packages/hub/src/signin.ts:560` | nsh | `process` | `process.execPath` | use | `—` | R | `mstar-proc.launch` + owned Node (I-000294) |
| `packages/hub/src/signin.ts:6` | nsh | `child_process` | `spawn` | import | `—` | R | `mstar-proc.launch` |
| `packages/hub/src/state-dir.ts:1` | nsh | `fs` | `chmodSync` | import | `—` | R | `mstar-fs.chmod` |
| `packages/hub/src/state-dir.ts:1` | nsh | `fs` | `mkdirSync` | import | `—` | R | `mstar-fs.mkdirp` |
| `packages/hub/src/state-dir.ts:14` | nsh | `process` | `process.` | artifact | `—` | N | — |
| `packages/hub/src/state-dir.ts:33` | nsh | `fs` | `mkdirSync` | use | `—` | R | `mstar-fs.mkdirp` |
| `packages/hub/src/state-dir.ts:34` | nsh | `fs` | `chmodSync` | use | `—` | R | `mstar-fs.chmod` |
| `packages/hub/src/token.ts:10` | nsh | `fs` | `unlinkSync` | use | `—` | R | `mstar-fs.unlink` |
| `packages/hub/src/token.ts:11` | nsh | `fs` | `writeSync` | use | `—` | R | `mstar-fs.writeAt` |
| `packages/hub/src/token.ts:12` | nsh | `fs` | `closeSync` | import | `—` | R | `mstar-fs.close` |
| `packages/hub/src/token.ts:12` | nsh | `fs` | `fchmodSync` | import | `—` | R | `mstar-fs.chmod` |
| `packages/hub/src/token.ts:12` | nsh | `fs` | `fsyncSync` | import | `—` | R | `mstar-fs.fsync` |
| `packages/hub/src/token.ts:12` | nsh | `fs` | `openSync` | import | `—` | R | `mstar-fs.open` |
| `packages/hub/src/token.ts:12` | nsh | `fs` | `readFileSync` | import | `—` | R | `mstar-fs.readText` |
| `packages/hub/src/token.ts:12` | nsh | `fs` | `renameSync` | import | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/token.ts:12` | nsh | `fs` | `rmSync` | import | `—` | R | `mstar-fs.removeTree` |
| `packages/hub/src/token.ts:12` | nsh | `fs` | `unlinkSync` | import | `—` | R | `mstar-fs.unlink` |
| `packages/hub/src/token.ts:12` | nsh | `fs` | `writeSync` | import | `—` | R | `mstar-fs.writeAt` |
| `packages/hub/src/token.ts:3` | nsh | `fs` | `closeSync` | use | `—` | R | `mstar-fs.close` |
| `packages/hub/src/token.ts:39` | nsh | `fs` | `writeSync` | use | `—` | R | `mstar-fs.writeAt` |
| `packages/hub/src/token.ts:4` | nsh | `fs` | `fchmodSync` | use | `—` | R | `mstar-fs.chmod` |
| `packages/hub/src/token.ts:40` | nsh | `fs` | `fsyncSync` | use | `—` | R | `mstar-fs.fsync` |
| `packages/hub/src/token.ts:41` | nsh | `fs` | `closeSync` | use | `—` | R | `mstar-fs.close` |
| `packages/hub/src/token.ts:42` | nsh | `fs` | `renameSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/token.ts:43` | nsh | `fs` | `unlinkSync` | use | `—` | R | `mstar-fs.unlink` |
| `packages/hub/src/token.ts:44` | nsh | `process` | `process.pid` | use | `—` | R | `mstar-proc.pid` |
| `packages/hub/src/token.ts:47` | nsh | `fs` | `rmSync` | use | `—` | R | `mstar-fs.removeTree` |
| `packages/hub/src/token.ts:48` | nsh | `fs` | `openSync` | use | `—` | R | `mstar-fs.open` |
| `packages/hub/src/token.ts:5` | nsh | `fs` | `fsyncSync` | use | `—` | R | `mstar-fs.fsync` |
| `packages/hub/src/token.ts:50` | nsh | `fs` | `fchmodSync` | use | `—` | R | `mstar-fs.chmod` |
| `packages/hub/src/token.ts:6` | nsh | `fs` | `openSync` | use | `—` | R | `mstar-fs.open` |
| `packages/hub/src/token.ts:7` | nsh | `fs` | `readFileSync` | use | `—` | R | `mstar-fs.readText` |
| `packages/hub/src/token.ts:79` | nsh | `fs` | `readFileSync` | use | `—` | R | `mstar-fs.readText` |
| `packages/hub/src/token.ts:8` | nsh | `fs` | `renameSync` | use | `—` | R | `mstar-fs.writeAtomic` |
| `packages/hub/src/token.ts:9` | nsh | `fs` | `rmSync` | use | `—` | R | `mstar-fs.removeTree` |
| `packages/hub/src/token.ts:95` | nsh | `buffer` | `Buffer.from` | use | `—` | D | `Buffer` (NSH global) |
| `packages/hub/src/token.ts:96` | nsh | `buffer` | `Buffer.from` | use | `—` | D | `Buffer` (NSH global) |
| `packages/hub/src/ws.ts:101` | nsh | `ws` | `WebSocket` | use | `—` | X | deleted (no NSH server) |
| `packages/hub/src/ws.ts:102` | nsh | `ws` | `WebSocket` | use | `—` | X | deleted (no NSH server) |
| `packages/hub/src/ws.ts:113` | nsh | `ws` | `WebSocket` | use | `—` | X | deleted (no NSH server) |
| `packages/hub/src/ws.ts:114` | nsh | `ws` | `WebSocket` | use | `—` | X | deleted (no NSH server) |
| `packages/hub/src/ws.ts:132` | nsh | `ws` | `WebSocketServer` | use | `—` | X | deleted (no NSH server) |
| `packages/hub/src/ws.ts:135` | nsh | `ws` | `WebSocket` | use | `—` | X | deleted (no NSH server) |
| `packages/hub/src/ws.ts:147` | nsh | `ws` | `WebSocket` | use | `—` | X | deleted (no NSH server) |
| `packages/hub/src/ws.ts:180` | nsh | `process` | `process.` | artifact | `—` | N | — |
| `packages/hub/src/ws.ts:3` | nsh | `ws` | `WebSocket` | import | `—` | X | deleted (no NSH server) |
| `packages/hub/src/ws.ts:3` | nsh | `ws` | `WebSocketServer` | import | `—` | X | deleted (no NSH server) |
| `packages/hub/src/ws.ts:9` | nsh | `ws` | `WebSocket` | use | `—` | X | deleted (no NSH server) |
| `packages/node/src/cli/factory-tools.ts:155` | nsh | `process` | `process.argv` | use | `—` | R | `mstar-proc.argv` |
| `packages/node/src/cli/factory-tools.ts:159` | nsh | `fs` | `realpathSync` | use | `—` | R | `mstar-fs.realpath` |
| `packages/node/src/cli/factory-tools.ts:166` | nsh | `process` | `process.exitCode` | use | `—` | R | `mstar-proc.exit` |
| `packages/node/src/cli/factory-tools.ts:2` | nsh | `fs` | `realpathSync` | import | `—` | R | `mstar-fs.realpath` |
| `packages/node/src/workspace/alarm-log.ts:288` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/alarm-log.ts:292` | nsh | `sqlite` | `get` | stmt | `db.connection` | R | `mstar-store.get` |
| `packages/node/src/workspace/alarm-log.ts:314` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/alarm-log.ts:379` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/alarm-log.ts:383` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/alarm-log.ts:387` | nsh | `sqlite` | `get` | stmt | `db.connection` | R | `mstar-store.get` |
| `packages/node/src/workspace/alarm-log.ts:403` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/alarm-log.ts:412` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/alarm-log.ts:438` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/alarm-log.ts:439` | nsh | `sqlite` | `run` | stmt | `db.connection` | R | `mstar-store.run` |
| `packages/node/src/workspace/alarm-log.ts:452` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/alarm-log.ts:455` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/alarm-log.ts:483` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/alarm-log.ts:487` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/alarm-log.ts:492` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/alarm-log.ts:493` | nsh | `sqlite` | `get` | stmt | `db.connection` | R | `mstar-store.get` |
| `packages/node/src/workspace/alarm-log.ts:497` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/alarm-log.ts:501` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/alarm-log.ts:505` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/alarm-log.ts:512` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/alarm-log.ts:517` | nsh | `sqlite` | `run` | stmt | `db.connection` | R | `mstar-store.run` |
| `packages/node/src/workspace/alarm-log.ts:519` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/alarm-log.ts:528` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/alarm-log.ts:550` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/alarm-log.ts:551` | nsh | `sqlite` | `run` | stmt | `db.connection` | R | `mstar-store.run` |
| `packages/node/src/workspace/alarm-log.ts:568` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/alarm-log.ts:572` | nsh | `sqlite` | `run` | stmt | `db.connection` | R | `mstar-store.run` |
| `packages/node/src/workspace/alarm-log.ts:573` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/alarm-log.ts:576` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/alarm-log.ts:600` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/alarm-log.ts:604` | nsh | `sqlite` | `all` | stmt | `db.connection` | R | `mstar-store.all` |
| `packages/node/src/workspace/alarm-log.ts:606` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/alarm-log.ts:611` | nsh | `sqlite` | `all` | stmt | `db.connection` | R | `mstar-store.all` |
| `packages/node/src/workspace/alarm-log.ts:650` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/alarm-log.ts:653` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/alarm-log.ts:654` | nsh | `sqlite` | `get` | stmt | `db.connection` | R | `mstar-store.get` |
| `packages/node/src/workspace/alarm-log.ts:656` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/alarm-log.ts:662` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/alarm-log.ts:668` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/alarm-log.ts:673` | nsh | `sqlite` | `run` | stmt | `db.connection` | R | `mstar-store.run` |
| `packages/node/src/workspace/alarm-log.ts:674` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/alarm-log.ts:677` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/alarm-log.ts:99` | nsh | `sqlite` | `node:sqlite` | artifact | `—` | N | — |
| `packages/node/src/workspace/charter.ts:1` | nsh | `child_process` | `execFile` | import | `—` | R | `mstar-proc.exec` |
| `packages/node/src/workspace/charter.ts:14` | nsh | `child_process` | `execFile` | use | `—` | R | `mstar-proc.exec` |
| `packages/node/src/workspace/charter.ts:2` | nsh | `fs` | `mkdir` | import | `—` | A | `fs/promises.mkdir` |
| `packages/node/src/workspace/charter.ts:2` | nsh | `fs` | `writeFile` | import | `—` | A | `fs/promises.writeFile` |
| `packages/node/src/workspace/charter.ts:43` | nsh | `fs` | `mkdir` | use | `—` | A | `fs/promises.mkdir` |
| `packages/node/src/workspace/charter.ts:44` | nsh | `fs` | `writeFile` | use | `—` | A | `fs/promises.writeFile` |
| `packages/node/src/workspace/factory-notepad.ts:1` | nsh | `fs` | `closeSync` | import | `—` | R | `mstar-fs.close` |
| `packages/node/src/workspace/factory-notepad.ts:1` | nsh | `fs` | `constants` | import | `—` | R | `mstar-fs.constants` |
| `packages/node/src/workspace/factory-notepad.ts:1` | nsh | `fs` | `lstatSync` | import | `—` | R | `mstar-fs.lstat` |
| `packages/node/src/workspace/factory-notepad.ts:1` | nsh | `fs` | `openSync` | import | `—` | R | `mstar-fs.open` |
| `packages/node/src/workspace/factory-notepad.ts:1` | nsh | `fs` | `realpathSync` | import | `—` | R | `mstar-fs.realpath` |
| `packages/node/src/workspace/factory-notepad.ts:33` | nsh | `fs` | `closeSync` | use | `—` | R | `mstar-fs.close` |
| `packages/node/src/workspace/factory-notepad.ts:34` | nsh | `fs` | `constants` | use | `—` | R | `mstar-fs.constants` |
| `packages/node/src/workspace/factory-notepad.ts:34` | nsh | `fs` | `openSync` | use | `—` | R | `mstar-fs.open` |
| `packages/node/src/workspace/factory-notepad.ts:40` | nsh | `fs` | `lstatSync` | use | `—` | R | `mstar-fs.lstat` |
| `packages/node/src/workspace/factory-notepad.ts:48` | nsh | `fs` | `realpathSync` | use | `—` | R | `mstar-fs.realpath` |
| `packages/node/src/workspace/factory-notepad.ts:70` | nsh | `sqlite` | `close` | stmt | `db` | R | `mstar-store.close` |
| `packages/node/src/workspace/factory-notepad.ts:89` | nsh | `sqlite` | `close` | stmt | `db` | R | `mstar-store.close` |
| `packages/node/src/workspace/factory-registry.ts:1` | nsh | `fs` | `realpathSync` | import | `—` | R | `mstar-fs.realpath` |
| `packages/node/src/workspace/factory-registry.ts:1` | nsh | `fs` | `statSync` | import | `—` | R | `mstar-fs.stat` |
| `packages/node/src/workspace/factory-registry.ts:106` | nsh | `fs` | `realpathSync` | use | `—` | R | `mstar-fs.realpath` |
| `packages/node/src/workspace/factory-registry.ts:113` | nsh | `fs` | `statSync` | use | `—` | R | `mstar-fs.stat` |
| `packages/node/src/workspace/factory-registry.ts:118` | nsh | `sqlite` | `DatabaseSync` | use | `—` | R | `mstar-store` (rusqlite) |
| `packages/node/src/workspace/factory-registry.ts:120` | nsh | `sqlite` | `DatabaseSync` | use | `—` | R | `mstar-store` (rusqlite) |
| `packages/node/src/workspace/factory-registry.ts:127` | nsh | `sqlite` | `prepare` | stmt | `db` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/factory-registry.ts:128` | nsh | `sqlite` | `get` | stmt | `db` | R | `mstar-store.get` |
| `packages/node/src/workspace/factory-registry.ts:130` | nsh | `sqlite` | `get` | stmt | `db` | R | `mstar-store.get` |
| `packages/node/src/workspace/factory-registry.ts:130` | nsh | `sqlite` | `prepare` | stmt | `db` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/factory-registry.ts:134` | nsh | `sqlite` | `close` | stmt | `db` | R | `mstar-store.close` |
| `packages/node/src/workspace/factory-registry.ts:21` | nsh | `sqlite` | `node:sqlite` | artifact | `—` | N | — |
| `packages/node/src/workspace/factory-registry.ts:3` | nsh | `sqlite` | `DatabaseSync` | import | `—` | R | `mstar-store` (rusqlite) |
| `packages/node/src/workspace/factory-registry.ts:38` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/factory-registry.ts:39` | nsh | `sqlite` | `all` | stmt | `db.connection` | R | `mstar-store.all` |
| `packages/node/src/workspace/factory-registry.ts:43` | nsh | `sqlite` | `exec` | stmt | `connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/factory-registry.ts:45` | nsh | `sqlite` | `exec` | stmt | `connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/factory-registry.ts:52` | nsh | `sqlite` | `exec` | stmt | `connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/factory-registry.ts:56` | nsh | `sqlite` | `exec` | stmt | `connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/factory-registry.ts:68` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/factory-registry.ts:69` | nsh | `sqlite` | `all` | stmt | `db.connection` | R | `mstar-store.all` |
| `packages/node/src/workspace/factory-registry.ts:81` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/factory-registry.ts:88` | nsh | `sqlite` | `run` | stmt | `db.connection` | R | `mstar-store.run` |
| `packages/node/src/workspace/factory-runtime-context.ts:1` | nsh | `fs` | `Stats` | import | `—` | R | `mstar-fs.stat` |
| `packages/node/src/workspace/factory-runtime-context.ts:1` | nsh | `fs` | `existsSync` | import | `—` | R | `mstar-fs.exists` |
| `packages/node/src/workspace/factory-runtime-context.ts:1` | nsh | `fs` | `lstatSync` | import | `—` | R | `mstar-fs.lstat` |
| `packages/node/src/workspace/factory-runtime-context.ts:1` | nsh | `fs` | `mkdirSync` | import | `—` | R | `mstar-fs.mkdirp` |
| `packages/node/src/workspace/factory-runtime-context.ts:1` | nsh | `fs` | `realpathSync` | import | `—` | R | `mstar-fs.realpath` |
| `packages/node/src/workspace/factory-runtime-context.ts:102` | nsh | `process` | `process.env` | use | `—` | A | `process.env` + `capabilities.process.env` |
| `packages/node/src/workspace/factory-runtime-context.ts:124` | nsh | `fs` | `Stats` | use | `—` | R | `mstar-fs.stat` |
| `packages/node/src/workspace/factory-runtime-context.ts:126` | nsh | `fs` | `lstatSync` | use | `—` | R | `mstar-fs.lstat` |
| `packages/node/src/workspace/factory-runtime-context.ts:138` | nsh | `fs` | `realpathSync` | use | `—` | R | `mstar-fs.realpath` |
| `packages/node/src/workspace/factory-runtime-context.ts:27` | nsh | `fs` | `mkdirSync` | use | `—` | R | `mstar-fs.mkdirp` |
| `packages/node/src/workspace/factory-runtime-context.ts:33` | nsh | `fs` | `Stats` | use | `—` | R | `mstar-fs.stat` |
| `packages/node/src/workspace/factory-runtime-context.ts:35` | nsh | `fs` | `lstatSync` | use | `—` | R | `mstar-fs.lstat` |
| `packages/node/src/workspace/factory-runtime-context.ts:44` | nsh | `fs` | `realpathSync` | use | `—` | R | `mstar-fs.realpath` |
| `packages/node/src/workspace/factory-runtime-context.ts:74` | nsh | `fs` | `realpathSync` | use | `—` | R | `mstar-fs.realpath` |
| `packages/node/src/workspace/factory-runtime-context.ts:88` | nsh | `fs` | `existsSync` | use | `—` | R | `mstar-fs.exists` |
| `packages/node/src/workspace/factory-tools.ts:260` | nsh | `process` | `process.` | artifact | `—` | N | — |
| `packages/node/src/workspace/factory-tools.ts:260` | nsh | `sqlite` | `node:sqlite` | artifact | `—` | N | — |
| `packages/node/src/workspace/factory-tools.ts:273` | nsh | `process` | `process.` | artifact | `—` | N | — |
| `packages/node/src/workspace/factory-tools.ts:290` | nsh | `process` | `process.` | artifact | `—` | N | — |
| `packages/node/src/workspace/factory-tools.ts:577` | nsh | `process` | `process.` | artifact | `—` | N | — |
| `packages/node/src/workspace/foreman-archive.ts:218` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/foreman-archive.ts:219` | nsh | `sqlite` | `get` | stmt | `db.connection` | R | `mstar-store.get` |
| `packages/node/src/workspace/foreman-archive.ts:223` | nsh | `sqlite` | `exec` | stmt | `connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/foreman-archive.ts:225` | nsh | `sqlite` | `exec` | stmt | `connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/foreman-archive.ts:233` | nsh | `sqlite` | `exec` | stmt | `connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/foreman-archive.ts:234` | nsh | `sqlite` | `exec` | stmt | `connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/foreman-archive.ts:236` | nsh | `sqlite` | `exec` | stmt | `connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/foreman-archive.ts:268` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/foreman-archive.ts:271` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/foreman-archive.ts:274` | nsh | `sqlite` | `get` | stmt | `db.connection` | R | `mstar-store.get` |
| `packages/node/src/workspace/foreman-archive.ts:277` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/foreman-archive.ts:278` | nsh | `sqlite` | `run` | stmt | `db.connection` | R | `mstar-store.run` |
| `packages/node/src/workspace/foreman-archive.ts:287` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/foreman-archive.ts:299` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/foreman-archive.ts:321` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/foreman-archive.ts:326` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/foreman-archive.ts:329` | nsh | `sqlite` | `get` | stmt | `db.connection` | R | `mstar-store.get` |
| `packages/node/src/workspace/foreman-archive.ts:331` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/foreman-archive.ts:332` | nsh | `sqlite` | `run` | stmt | `db.connection` | R | `mstar-store.run` |
| `packages/node/src/workspace/foreman-archive.ts:343` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/foreman-archive.ts:346` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/foreman-archive.ts:353` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/foreman-archive.ts:354` | nsh | `sqlite` | `all` | stmt | `db.connection` | R | `mstar-store.all` |
| `packages/node/src/workspace/foreman-archive.ts:365` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/foreman-archive.ts:369` | nsh | `sqlite` | `all` | stmt | `db.connection` | R | `mstar-store.all` |
| `packages/node/src/workspace/foreman-archive.ts:381` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/foreman-archive.ts:384` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/foreman-archive.ts:391` | nsh | `sqlite` | `get` | stmt | `db.connection` | R | `mstar-store.get` |
| `packages/node/src/workspace/foreman-archive.ts:394` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/foreman-archive.ts:408` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/foreman-archive.ts:411` | nsh | `sqlite` | `get` | stmt | `db.connection` | R | `mstar-store.get` |
| `packages/node/src/workspace/foreman-archive.ts:413` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/foreman-archive.ts:414` | nsh | `sqlite` | `get` | stmt | `db.connection` | R | `mstar-store.get` |
| `packages/node/src/workspace/foreman-archive.ts:418` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/foreman-archive.ts:421` | nsh | `sqlite` | `run` | stmt | `db.connection` | R | `mstar-store.run` |
| `packages/node/src/workspace/foreman-archive.ts:423` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/foreman-archive.ts:426` | nsh | `sqlite` | `run` | stmt | `db.connection` | R | `mstar-store.run` |
| `packages/node/src/workspace/foreman-archive.ts:427` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/foreman-archive.ts:440` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/foreman-archive.ts:455` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/foreman-archive.ts:458` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/foreman-archive.ts:461` | nsh | `sqlite` | `get` | stmt | `db.connection` | R | `mstar-store.get` |
| `packages/node/src/workspace/foreman-archive.ts:464` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/foreman-archive.ts:467` | nsh | `sqlite` | `run` | stmt | `db.connection` | R | `mstar-store.run` |
| `packages/node/src/workspace/foreman-archive.ts:468` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/foreman-archive.ts:472` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/foreman-archive.ts:486` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/foreman-archive.ts:489` | nsh | `sqlite` | `get` | stmt | `db.connection` | R | `mstar-store.get` |
| `packages/node/src/workspace/foreman-archive.ts:500` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/foreman-archive.ts:503` | nsh | `sqlite` | `all` | stmt | `db.connection` | R | `mstar-store.all` |
| `packages/node/src/workspace/foreman-archive.ts:543` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/foreman-archive.ts:546` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/foreman-archive.ts:552` | nsh | `sqlite` | `get` | stmt | `db.connection` | R | `mstar-store.get` |
| `packages/node/src/workspace/foreman-archive.ts:555` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/foreman-archive.ts:560` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/foreman-archive.ts:563` | nsh | `sqlite` | `get` | stmt | `db.connection` | R | `mstar-store.get` |
| `packages/node/src/workspace/foreman-archive.ts:566` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/foreman-archive.ts:569` | nsh | `sqlite` | `get` | stmt | `db.connection` | R | `mstar-store.get` |
| `packages/node/src/workspace/foreman-archive.ts:572` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/foreman-archive.ts:575` | nsh | `sqlite` | `run` | stmt | `db.connection` | R | `mstar-store.run` |
| `packages/node/src/workspace/foreman-archive.ts:584` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/foreman-archive.ts:587` | nsh | `sqlite` | `run` | stmt | `db.connection` | R | `mstar-store.run` |
| `packages/node/src/workspace/foreman-archive.ts:588` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/foreman-archive.ts:602` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/foreman-archive.ts:612` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/foreman-archive.ts:618` | nsh | `sqlite` | `get` | stmt | `db.connection` | R | `mstar-store.get` |
| `packages/node/src/workspace/foreman-archive.ts:628` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/foreman-archive.ts:631` | nsh | `sqlite` | `get` | stmt | `db.connection` | R | `mstar-store.get` |
| `packages/node/src/workspace/foreman-archive.ts:640` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/foreman-archive.ts:643` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/foreman-archive.ts:646` | nsh | `sqlite` | `get` | stmt | `db.connection` | R | `mstar-store.get` |
| `packages/node/src/workspace/foreman-archive.ts:648` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/foreman-archive.ts:649` | nsh | `sqlite` | `get` | stmt | `db.connection` | R | `mstar-store.get` |
| `packages/node/src/workspace/foreman-archive.ts:653` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/foreman-archive.ts:656` | nsh | `sqlite` | `run` | stmt | `db.connection` | R | `mstar-store.run` |
| `packages/node/src/workspace/foreman-archive.ts:658` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/foreman-archive.ts:661` | nsh | `sqlite` | `run` | stmt | `db.connection` | R | `mstar-store.run` |
| `packages/node/src/workspace/foreman-archive.ts:662` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/foreman-archive.ts:67` | nsh | `sqlite` | `node:sqlite` | artifact | `—` | N | — |
| `packages/node/src/workspace/foreman-archive.ts:672` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/foreman-archive.ts:683` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/foreman-archive.ts:686` | nsh | `sqlite` | `run` | stmt | `db.connection` | R | `mstar-store.run` |
| `packages/node/src/workspace/foreman-archive.ts:692` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/foreman-archive.ts:693` | nsh | `sqlite` | `all` | stmt | `db.connection` | R | `mstar-store.all` |
| `packages/node/src/workspace/foreman-archive.ts:703` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/foreman-archive.ts:722` | nsh | `sqlite` | `all` | stmt | `db.connection` | R | `mstar-store.all` |
| `packages/node/src/workspace/foreman-archive.ts:748` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/foreman-archive.ts:754` | nsh | `sqlite` | `run` | stmt | `db.connection` | R | `mstar-store.run` |
| `packages/node/src/workspace/foreman-archive.ts:772` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/foreman-archive.ts:776` | nsh | `sqlite` | `iterate` | stmt | `statement` | R | `mstar-store.iterate` |
| `packages/node/src/workspace/foreman-archive.ts:786` | nsh | `buffer` | `Buffer.byteLength` | use | `—` | D | `Buffer` (NSH global) |
| `packages/node/src/workspace/install.ts:1` | nsh | `child_process` | `execFile` | import | `—` | R | `mstar-proc.exec` |
| `packages/node/src/workspace/install.ts:32` | nsh | `process` | `process.env` | use | `—` | A | `process.env` + `capabilities.process.env` |
| `packages/node/src/workspace/install.ts:74` | nsh | `child_process` | `execFile` | use | `—` | R | `mstar-proc.exec` |
| `packages/node/src/workspace/intent-log.ts:102` | nsh | `sqlite` | `DatabaseSync` | use | `—` | R | `mstar-store` (rusqlite) |
| `packages/node/src/workspace/intent-log.ts:105` | nsh | `sqlite` | `exec` | stmt | `connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/intent-log.ts:111` | nsh | `sqlite` | `exec` | stmt | `connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/intent-log.ts:119` | nsh | `sqlite` | `prepare` | stmt | `connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/intent-log.ts:123` | nsh | `sqlite` | `run` | stmt | `connection` | R | `mstar-store.run` |
| `packages/node/src/workspace/intent-log.ts:125` | nsh | `sqlite` | `exec` | stmt | `connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/intent-log.ts:127` | nsh | `sqlite` | `exec` | stmt | `connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/intent-log.ts:147` | nsh | `fs` | `mkdirSync` | use | `—` | R | `mstar-fs.mkdirp` |
| `packages/node/src/workspace/intent-log.ts:149` | nsh | `sqlite` | `DatabaseSync` | use | `—` | R | `mstar-store` (rusqlite) |
| `packages/node/src/workspace/intent-log.ts:151` | nsh | `sqlite` | `exec` | stmt | `connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/intent-log.ts:152` | nsh | `sqlite` | `exec` | stmt | `connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/intent-log.ts:153` | nsh | `sqlite` | `exec` | stmt | `connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/intent-log.ts:157` | nsh | `sqlite` | `close` | stmt | `connection` | R | `mstar-store.close` |
| `packages/node/src/workspace/intent-log.ts:160` | nsh | `sqlite` | `close` | stmt | `connection` | R | `mstar-store.close` |
| `packages/node/src/workspace/intent-log.ts:177` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/intent-log.ts:178` | nsh | `sqlite` | `get` | stmt | `db.connection` | R | `mstar-store.get` |
| `packages/node/src/workspace/intent-log.ts:183` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/intent-log.ts:184` | nsh | `sqlite` | `get` | stmt | `db.connection` | R | `mstar-store.get` |
| `packages/node/src/workspace/intent-log.ts:2` | nsh | `fs` | `mkdirSync` | import | `—` | R | `mstar-fs.mkdirp` |
| `packages/node/src/workspace/intent-log.ts:210` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/intent-log.ts:213` | nsh | `sqlite` | `get` | stmt | `db.connection` | R | `mstar-store.get` |
| `packages/node/src/workspace/intent-log.ts:229` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/intent-log.ts:233` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/intent-log.ts:266` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/intent-log.ts:270` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/intent-log.ts:278` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/intent-log.ts:30` | nsh | `sqlite` | `DatabaseSync` | use | `—` | R | `mstar-store` (rusqlite) |
| `packages/node/src/workspace/intent-log.ts:303` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/intent-log.ts:307` | nsh | `sqlite` | `run` | stmt | `db.connection` | R | `mstar-store.run` |
| `packages/node/src/workspace/intent-log.ts:318` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/intent-log.ts:321` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/intent-log.ts:34` | nsh | `sqlite` | `node:sqlite` | artifact | `—` | N | — |
| `packages/node/src/workspace/intent-log.ts:342` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/intent-log.ts:347` | nsh | `sqlite` | `all` | stmt | `db.connection` | R | `mstar-store.all` |
| `packages/node/src/workspace/intent-log.ts:361` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/intent-log.ts:365` | nsh | `sqlite` | `run` | stmt | `db.connection` | R | `mstar-store.run` |
| `packages/node/src/workspace/intent-log.ts:379` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/intent-log.ts:383` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/intent-log.ts:390` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/intent-log.ts:394` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/intent-log.ts:4` | nsh | `sqlite` | `DatabaseSync` | import | `—` | R | `mstar-store` (rusqlite) |
| `packages/node/src/workspace/intent-log.ts:403` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/intent-log.ts:408` | nsh | `sqlite` | `run` | stmt | `db.connection` | R | `mstar-store.run` |
| `packages/node/src/workspace/intent-log.ts:410` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/intent-log.ts:413` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/intent-log.ts:416` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/intent-log.ts:86` | nsh | `sqlite` | `DatabaseSync` | use | `—` | R | `mstar-store` (rusqlite) |
| `packages/node/src/workspace/intent-log.ts:87` | nsh | `sqlite` | `all` | stmt | `connection` | R | `mstar-store.all` |
| `packages/node/src/workspace/intent-log.ts:87` | nsh | `sqlite` | `prepare` | stmt | `connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/land.ts:227` | nsh | `process` | `process.pid` | use | `—` | R | `mstar-proc.pid` |
| `packages/node/src/workspace/land.ts:245` | nsh | `process` | `process.pid` | use | `—` | R | `mstar-proc.pid` |
| `packages/node/src/workspace/lease.ts:13` | nsh | `sqlite` | `DatabaseSync` | use | `—` | R | `mstar-store` (rusqlite) |
| `packages/node/src/workspace/lease.ts:139` | nsh | `fs` | `mkdirSync` | use | `—` | R | `mstar-fs.mkdirp` |
| `packages/node/src/workspace/lease.ts:141` | nsh | `sqlite` | `DatabaseSync` | use | `—` | R | `mstar-store` (rusqlite) |
| `packages/node/src/workspace/lease.ts:142` | nsh | `sqlite` | `exec` | stmt | `connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/lease.ts:143` | nsh | `sqlite` | `exec` | stmt | `connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/lease.ts:144` | nsh | `sqlite` | `exec` | stmt | `connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/lease.ts:145` | nsh | `sqlite` | `close` | stmt | `connection` | R | `mstar-store.close` |
| `packages/node/src/workspace/lease.ts:146` | nsh | `sqlite` | `exec` | stmt | `connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/lease.ts:152` | nsh | `sqlite` | `close` | stmt | `connection` | R | `mstar-store.close` |
| `packages/node/src/workspace/lease.ts:155` | nsh | `sqlite` | `exec` | stmt | `connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/lease.ts:160` | nsh | `sqlite` | `close` | stmt | `connection` | R | `mstar-store.close` |
| `packages/node/src/workspace/lease.ts:2` | nsh | `fs` | `mkdirSync` | import | `—` | R | `mstar-fs.mkdirp` |
| `packages/node/src/workspace/lease.ts:208` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/lease.ts:229` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/lease.ts:230` | nsh | `sqlite` | `get` | stmt | `db.connection` | R | `mstar-store.get` |
| `packages/node/src/workspace/lease.ts:232` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/lease.ts:237` | nsh | `sqlite` | `get` | stmt | `db.connection` | R | `mstar-store.get` |
| `packages/node/src/workspace/lease.ts:242` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/lease.ts:246` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/lease.ts:251` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/lease.ts:252` | nsh | `sqlite` | `get` | stmt | `db.connection` | R | `mstar-store.get` |
| `packages/node/src/workspace/lease.ts:258` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/lease.ts:266` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/lease.ts:267` | nsh | `sqlite` | `run` | stmt | `db.connection` | R | `mstar-store.run` |
| `packages/node/src/workspace/lease.ts:279` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/lease.ts:285` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/lease.ts:285` | nsh | `sqlite` | `run` | stmt | `db.connection` | R | `mstar-store.run` |
| `packages/node/src/workspace/lease.ts:305` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/lease.ts:317` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/lease.ts:318` | nsh | `sqlite` | `run` | stmt | `db.connection` | R | `mstar-store.run` |
| `packages/node/src/workspace/lease.ts:348` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/lease.ts:357` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/lease.ts:358` | nsh | `sqlite` | `get` | stmt | `db.connection` | R | `mstar-store.get` |
| `packages/node/src/workspace/lease.ts:368` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/lease.ts:372` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/lease.ts:380` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/lease.ts:387` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/lease.ts:388` | nsh | `sqlite` | `get` | stmt | `db.connection` | R | `mstar-store.get` |
| `packages/node/src/workspace/lease.ts:394` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/lease.ts:395` | nsh | `sqlite` | `all` | stmt | `db.connection` | R | `mstar-store.all` |
| `packages/node/src/workspace/lease.ts:4` | nsh | `sqlite` | `DatabaseSync` | import | `—` | R | `mstar-store` (rusqlite) |
| `packages/node/src/workspace/lease.ts:52` | nsh | `sqlite` | `node:sqlite` | artifact | `—` | N | — |
| `packages/node/src/workspace/mount.ts:104` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/mount.ts:105` | nsh | `sqlite` | `get` | stmt | `db.connection` | R | `mstar-store.get` |
| `packages/node/src/workspace/mount.ts:112` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/mount.ts:113` | nsh | `sqlite` | `get` | stmt | `db.connection` | R | `mstar-store.get` |
| `packages/node/src/workspace/mount.ts:146` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/mount.ts:147` | nsh | `sqlite` | `run` | stmt | `db.connection` | R | `mstar-store.run` |
| `packages/node/src/workspace/mount.ts:174` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/mount.ts:178` | nsh | `sqlite` | `run` | stmt | `db.connection` | R | `mstar-store.run` |
| `packages/node/src/workspace/mount.ts:194` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/mount.ts:197` | nsh | `sqlite` | `run` | stmt | `db.connection` | R | `mstar-store.run` |
| `packages/node/src/workspace/mount.ts:205` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/mount.ts:206` | nsh | `sqlite` | `run` | stmt | `db.connection` | R | `mstar-store.run` |
| `packages/node/src/workspace/mount.ts:225` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/mount.ts:228` | nsh | `sqlite` | `all` | stmt | `db.connection` | R | `mstar-store.all` |
| `packages/node/src/workspace/mount.ts:237` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/mount.ts:238` | nsh | `sqlite` | `run` | stmt | `db.connection` | R | `mstar-store.run` |
| `packages/node/src/workspace/mount.ts:240` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/mount.ts:241` | nsh | `sqlite` | `run` | stmt | `db.connection` | R | `mstar-store.run` |
| `packages/node/src/workspace/mount.ts:249` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/mount.ts:250` | nsh | `sqlite` | `all` | stmt | `db.connection` | R | `mstar-store.all` |
| `packages/node/src/workspace/mount.ts:54` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/mount.ts:63` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/mount.ts:66` | nsh | `sqlite` | `exec` | stmt | `db.connection` | R | `mstar-store.exec` |
| `packages/node/src/workspace/mount.ts:76` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/mount.ts:77` | nsh | `sqlite` | `get` | stmt | `db.connection` | R | `mstar-store.get` |
| `packages/node/src/workspace/mount.ts:83` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/mount.ts:84` | nsh | `sqlite` | `run` | stmt | `db.connection` | R | `mstar-store.run` |
| `packages/node/src/workspace/mount.ts:94` | nsh | `sqlite` | `prepare` | stmt | `db.connection` | R | `mstar-store.prepare` |
| `packages/node/src/workspace/mount.ts:97` | nsh | `sqlite` | `get` | stmt | `db.connection` | R | `mstar-store.get` |
| `packages/node/src/workspace/worktree.ts:1` | nsh | `child_process` | `execFile` | import | `—` | R | `mstar-proc.exec` |
| `packages/node/src/workspace/worktree.ts:110` | nsh | `fs` | `realpathSync` | use | `—` | R | `mstar-fs.realpath` |
| `packages/node/src/workspace/worktree.ts:16` | nsh | `child_process` | `execFile` | use | `—` | R | `mstar-proc.exec` |
| `packages/node/src/workspace/worktree.ts:176` | nsh | `fs` | `readdir` | use | `—` | A | `fs/promises.readdir` |
| `packages/node/src/workspace/worktree.ts:191` | nsh | `fs` | `readFile` | use | `—` | A | `fs/promises.readFile` |
| `packages/node/src/workspace/worktree.ts:2` | nsh | `fs` | `lstatSync` | import | `—` | R | `mstar-fs.lstat` |
| `packages/node/src/workspace/worktree.ts:2` | nsh | `fs` | `realpathSync` | import | `—` | R | `mstar-fs.realpath` |
| `packages/node/src/workspace/worktree.ts:2` | nsh | `fs` | `statSync` | import | `—` | R | `mstar-fs.stat` |
| `packages/node/src/workspace/worktree.ts:216` | nsh | `fs` | `lstatSync` | use | `—` | R | `mstar-fs.lstat` |
| `packages/node/src/workspace/worktree.ts:235` | nsh | `fs` | `statSync` | use | `—` | R | `mstar-fs.stat` |
| `packages/node/src/workspace/worktree.ts:3` | nsh | `fs` | `readFile` | import | `—` | A | `fs/promises.readFile` |
| `packages/node/src/workspace/worktree.ts:3` | nsh | `fs` | `readdir` | import | `—` | A | `fs/promises.readdir` |
| `packages/node/src/workspace/worktree.ts:3` | nsh | `fs` | `rm` | import | `—` | R | `mstar-fs.removeTree` |
| `packages/node/src/workspace/worktree.ts:498` | nsh | `fs` | `rm` | use | `—` | R | `mstar-fs.removeTree` |
| `packages/node/src/workspace/worktree.ts:528` | nsh | `fs` | `rm` | use | `—` | R | `mstar-fs.removeTree` |
<!-- END CLASSIFIED ROWS -->
