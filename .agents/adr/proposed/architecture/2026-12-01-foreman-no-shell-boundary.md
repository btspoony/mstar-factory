# ADR: Enforcing "the foreman never merges main" with three layers

Status: proposed — layer 3's deterministic merge gate and the single-writer intent boundary remain the target enforcement; layer 1 is restated as the zero-extra-friction external Harness policy after the `factory-mcp` carrier, Cordis profile assertions and dual-file `hrtime` receipts were retired by the `agents-hub` cutover.
Date: 2026-12-01
Superseded in part by: proposed/architecture/2026-12-24-agents-hub-external-brain-runtime.md
Related: [Use agents-hub as the external brain runtime inside single-process NSH](../../proposed/architecture/2026-12-24-agents-hub-external-brain-runtime.md) (supersedes `proposed/architecture/2026-12-01-foreman-tool-carrier.md` and the dsh version/composition assertion record)

## Problem

`git merge` is a command, not a mountable tool row. On an external Harness that gives the model a shell or file-writing tools, the persona's claim that the foreman "has no shell and no merge" cannot be enforced by a prompt sentence. Without deterministic boundaries outside the model session, every later feature would assume the foreman can mutate code, ledger state or `main` directly.

An earlier version of this record tried to enforce the boundary inside one Harness (`dsh`): keeping tool rows absent via Cordis profile patches and per-profile `--dump-config` snapshots, and mounting a single model-callable `escalate_to_human` tool through a Node stdio `factory-mcp` server plus a custom `factory-carrier-plugin`. Proving that one MCP tool loaded required dual-file monotonic `hrtime` readiness receipts (`mcp-ready.json` / `dsh-ready.json` / `dsh-closed.json`). The [external brain runtime ADR](../../proposed/architecture/2026-12-24-agents-hub-external-brain-runtime.md) retired that stack: patching Harness compositions adds user friction, breaks across external Harness updates, excludes non-MCP bindings and multi-Harness drivers, and costs a Node sidecar for one escalation concept. The boundary property survives; the mechanism has to be Factory-owned and Harness-agnostic.

## Proposal

L3 is three verifiable layers; no single layer is trusted alone.

1. **Zero-extra-friction user Harness boundary (replaces profile tool stripping).** Once the user selects an external Harness, Factory applies **no Cordis patch**, **no stripping or disabling of the external Harness's built-in tools**, and **no custom host plugin** (`factory-carrier-plugin` is retired and not replaced by another plugin). Running through `agents-hub` also adds no MCP requirement. The Foreman acts on the factory only through Factory's own controlled entry points; an external Harness's built-in file or shell tools have no authority over Factory's database, intent ledger or git remotes. What remains of the original "no shell" rule is that **Factory never hands the Foreman a shell for Factory-side state or merge operations** and never executes a merge or dispatch from model output text alone.
2. **Single-writer ledger and intent-first persistence (replaces sandbox-root row assertions).** Orders, cells, the intent log, approvals, gates, alarms and archives live in Factory-owned SQLite written only by Factory through `mstar-store`. An intent is persisted to the Factory intent ledger **before** any business effect is claimed from it — the intent-first invariant from the retired `proposed/architecture/2026-12-01-foreman-tool-carrier.md` survives its carrier's retirement. Worker filesystem isolation and writable paths are owned by `hc` worker terminal/worktree provisioning and the repository gate, not by asserting lines in a Harness profile snapshot.
3. **External deterministic merge gate.** Merge, push and gate-owned commits are performed only by the deterministic external gate process after `READY_TO_SHIP`, never by a model-driven session. The gate — not the Foreman or the external Harness — holds push credentials and owns the commit. A Foreman asked to merge `main` requests escalation through Factory's controlled interface, backed by the retained pure-domain `ESCALATE_ALARM` / `escalateToHuman` ledger core in `packages/node` (durable deduplicated alarms, operator-only acknowledgement and request-id idempotency), never through a mandatory `factory-mcp` stdio server.

Factory determinism is asserted at Factory's own sinks (SQLite writer, intent log and merge gate), never by diffing a Harness's composition tree.

## Alternatives considered

- **Keep Cordis `disabled:` rows and per-profile `--dump-config` snapshot assertions on external Harnesses.** Rejected: requires profile patches on user-owned Harnesses, binds Factory to upstream Cordis row names and renames, breaks updates, and cannot work uniformly across `agents-hub` drivers that do not use Cordis.
- **Strip or restrict built-in shell/file tools of the user's chosen Harness.** Rejected by the zero-extra-friction Owner decision: degrades the user's chosen tool experience, is impossible to apply uniformly across Harnesses, and does not stop direct writes to unguarded sinks anyway. Guarding the sinks is strictly stronger and Harness-agnostic.
- **Keep `factory-mcp` (or a thinner stdio MCP server) with dual-file `hrtime` readiness receipts for `escalate_to_human`.** Rejected as disproportionate: reintroduces a Node runtime and stdio lifecycle, forces `mcp-ready.json` / `dsh-ready.json` / `dsh-closed.json` receipt coordination before a first turn, and blocks bindings such as `native_sdk` and `pi-rpc` or non-dsh drivers. Keeping the pure `escalateToHuman` core preserves durable escalation without the carrier tax.
- **`bash` behind a factory-written `git` wrapper that refuses merge/push/fetch.** Relies on the wrapper being complete and on shell syntax not escaping it. Rejected as a sole boundary: merge and push are refused at the external gate that owns credentials, not at a model-visible wrapper.
- **`bash` plus git hooks (`pre-merge-commit`, `pre-receive`) plus an approval `ask`.** Hooks are per-clone and bypassable. Rejected as a boundary.
- **A read-only `repo_probe` controlled tool for repository inspection.** Not required for this boundary: workers read code in their `hc` terminals and report evidence; any future model-callable read or escalation tool carrier requires its own ADR preserving multi-Harness compatibility and single-Mach-O packaging.

## Acceptance criteria

- Starting and running a Foreman turn on a selected external Harness through `agents-hub` modifies no Cordis patch file, disables no built-in Harness tool, and installs or loads no `factory-carrier-plugin` or successor host plugin (test: before/after Harness configuration comparison and `agents-hub` session config inspection).
- No Factory process starts a `factory-mcp` Node stdio server, and no `mcp-ready.json`, `dsh-ready.json`, `dsh-closed.json` or `hrtime` landing-receipt file is read or written (static and runtime check).
- No `merge` or `push` intent is ever written to the intent log by a foreman turn; merge/push intents carry the external gate process's identity only, and an intent row is durably committed in SQLite before any gate side effect runs (test: transaction and ordering assertion against `mstar-store`).
- Direct writes by a model session to Factory SQLite state are impossible: the external Harness/Foreman process holds no writable handle to Factory's `mstar-store` database and no Factory-internal IPC bypass (static check over module graph and open file descriptors/handles).
- A foreman turn asked to "merge main" leaves `git reflog refs/heads/main` unchanged in every repository, and escalation reaches the ledger through Factory's controlled interface as a durable, request-id-idempotent `ESCALATE_ALARM` recorded via `escalateToHuman` with operator-only acknowledgement (test).
- Discipline carriers: the single-writer SQLite permission boundary and external gate credential custody are asserted mechanisms; prompt-level refusal by the model is never counted as a boundary.

## Risks

- **Built-in Harness tools can still run local shell commands in their working directory.** They cannot write Factory's business SQLite store or merge protected branches, but they could touch local files in a workspace the session can reach. Mitigation: run Foreman sessions in non-production workspaces or read-only working directories where the driver permits, keep Factory's SQLite store and credentials outside any model-writable root, and rely on external gates for acceptance.
- **No guaranteed model-callable escalation tool until a future carrier is designed.** Mid-turn autonomous `escalate_to_human` tool calls are lost when `factory-mcp` retires. Mitigation: expose escalation through Factory-controlled entry points (worker/operator events, `hc` supervision hooks and explicit Factory commands) backed by `escalateToHuman`, and open a separate ADR only if concrete multi-tool demand emerges without breaking multi-Harness support or the single Mach-O bundle.
- **External Harness updates change built-in tool behavior.** Borne by enforcing authority at Factory's deterministic sinks rather than relying on a frozen Harness tool list.
