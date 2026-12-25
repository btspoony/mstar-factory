# ADR: v0.3 Attention Hub, unified assistant persona, 4-card work templates, and cross-platform multi-process Mindcore

Status: proposed — owner-confirmed design direction (`OD-002`, goal contract `r2`, prototype `p2`); implementation proceeds across V1–V3 after V0 lands and Spikes F1–F3 report go.
Date: 2026-12-25
Related: [Foreman, agents-hub, HC and Mindcore boundary](2026-12-12-foreman-dsh-hc-boundary.md), [Factory work surfaces](../feature/2026-12-13-factory-work-surfaces.md), [Continuous timeline and cache episodes](2026-12-03-foreman-continuous-timeline-and-cache-episodes.md), [Factory positioning layers](../feature/2026-12-02-factory-positioning-layers.md), [Factory sleep semantics](2026-12-01-factory-sleep-semantics.md), [Slot and port lease carrier](2026-12-01-slot-and-port-lease-carrier.md), [Factory and harness lifecycle authority](2026-12-01-factory-and-harness-lifecycle-authority.md), [Factory Soft design language](../../implemented/architecture/2026-12-13-factory-soft-design-language.md)

## Problem

The v0.2 baseline (`05e97d98`) implemented a 1:N manual console topology with synchronous, open-loop dispatch:

- **Human attention is the sole bottleneck.** Every additional Factory or concurrent task forces the owner to switch views, re-mount repositories, poll worker output, judge completion, and manually trigger teardown. There is no Hub-level chief assistant, no persistent event inbox/outbox, and no spatial overview of concurrent lines.
- **Open-loop execution.** `wake()` has zero production callers, worker exits do not automatically trigger acceptance or owner reporting, and `factory-exec` launches one-shot print-mode workers that cannot be steered, resumed, or taken over interactively.
- **Context amnesia across episode rotations.** Raw 16 KiB tail truncation drops earlier constraints and owner corrections during long multi-topic work, while event preemption interrupts active resident conversations unnecessarily.
- **Overexposed plumbing and fragmented surfaces.** Showing raw `hc --keep` toggles or CLI invocations leaks implementation mechanics into the UI, while building a heavy artifact-review workbench inside NSH duplicates `MStar View`.
- **Single-owner Mindcore assumptions.** Earlier records assumed a single-process, single-owner Mindcore boundary, which would block concurrent `hc` `orche`/`pm` terminals from accessing shared project memory without introducing a Unix socket, daemon, or TCP listener.

## Proposal

Adopt **Option A (Attention Hub)** as the v0.3 architecture: a single-process Native Shell application centered on human attention, event-driven closed loops, minimal UI plumbing, and cross-platform multi-process Mindcore access without Unix sockets, daemons, or TCP ports.

### 1. Event Kernel and Attention Gating (Option A)

- **Persistent `hub_inbox` / `hub_outbox` in `mstar-store`.** All inbound runtime events (from `hc events --json --label owner_app=mstar-factory`, atomic `${dataDir}/factories/<id>/workspace/outbox/` drops, and user messages) enter `hub_inbox` idempotently. Outbound owner notifications advance via a persisted `hub_outbox` cursor so restarts never drop or duplicate escalations.
- **Zero-LLM gate (0-token steady state).** Quiet monitoring invokes zero model calls. A deterministic gate handles batching, cooldown windows, deduplication, and direct push updates to the Canvas state projection.
- **Three-tier L0 / L1 / L2 attention gating:**
  - **L0 (silent):** routine heartbeats, intermediate tool churn, and state transitions reflected directly on Canvas nodes. Zero feed entries, zero interrupts.
  - **L1 (feed):** noteworthy completions, milestones, and non-blocking updates appended to the collapsible resident assistant feed.
  - **L2 (interrupt):** actionable owner decisions, blockers, or policy escalations. Each L2 card is capped at **450 characters**, leads with **conclusion and deliverable first**, and carries **zero preselected default options**.
- **`0.6E` asynchronous handoff header compaction.** When an episode approaches its context threshold, a background asynchronous pass compacts the handoff header at `0.6E` (60% of the episode budget `E`) instead of applying 16 KiB raw tail truncation. Active turns remain unblocked, and durable constraints persist in Mindcore and structured Archive/Identity state.

### 2. Unified Assistant Persona (`Xiao Xing`)

- The **single resident Hub chief assistant** (driven via `agents-hub-nshm`, never recreated per Factory or per topic) and the floating **`64×64` Pet overlay** are **one unified persona**.
- Its display name is **user-customizable** (default `Xiao Xing` in localized UI).
- Live operational state (active line count, pending L2 decisions, deliverable arrivals, blockers) pushes directly to the Pet status bubble; clicking the Pet focuses the existing Hub window and jumps to the active L2 card when one is pending.

### 3. Layout 3a (Large Canvas Main Stage)

- **Wide default `1360×860+`:** a large **Canvas main stage (~70%)** beside a **collapsible resident assistant feed (~30%)**, supporting pan/zoom/reset and view switches (Canvas overview, Work Arrangement Templates, plain list fallback, Driving Engines & Settings).
- **Graceful compact degradation:** shrinks cleanly to `720×560` as a switchable single-primary pane with zero loss of actions or state.
- **Topology model:** renders multi-Factory clusters and concurrent `orche` sessions for the same project sharing a single authoritative Mindcore card topology. Edges reflect observed runtime events only (no inferred or decorative links).

### 4. Simplified 4-Card Work Arrangement Template

- **No exposed plumbing.** Remove raw `hc --keep` toggles and bare CLI commands from the UI. Factory automatically applies best practices (`--keep`, Codex `--no-daemon`, `first_message.sent` confirmation) behind the scenes.
- **Plugin-first orchestration.** Matching external Harnesses install the MStar Harness plugin directly, so internal sub-roles follow plugin orchestration by default.
- **Four top-level role cards:**
  1. **Foreman** — line supervisor mapped to `mstar-harness` `orche` (driving engine + model).
  2. **R&D (`pm`)** — delivery lead (driving engine + model; internal sub-roles follow plugin defaults).
  3. **Management (`mgr`)** — independent verification, audit, and patrol (driving engine + model).
  4. **Specialist (`drt`)** — direct leaf execution (driving engine + model) with a **default-collapsed advanced override** exposing the 12 canonical leaf roles only when cross-engine overrides are needed.
- Task routing uses product-level language (`small fix -> Specialist`, `standard feature -> R&D + Management`, `large iteration -> R&D + Management`, `research/audit -> Management`) and remains compatible with reading `~/.config/herdr-core/templates/*.md`.

### 5. Minimal 5-Item Node Briefing Drawer and Browser `MStar View` Split

The Factory node drawer stays intentionally minimal and never rebuilds a heavy review workbench inside NSH. It renders exactly five sections:

1. **Identity header:** role label, driving engine, worktree/branch, and real elapsed time.
2. **Conclusion / blocker:** at most 3 lines, no raw log dump.
3. **Inline L2 decision card:** rendered only when a decision is pending, with zero preselected default; confirmation writes to `owner-decisions.md` in sync with browser review.
4. **Three exit buttons:** **Open `MStar View` in system browser** (primary for HTML prototypes, multi-image visual diffs, long design docs, and direction memos), **Take over in Herdr**, and **View project Mind**.
5. **Default-collapsed technical details:** changed files, terminal tail lines, and `hc` terminal address.

### 6. Cross-Platform Multi-Process Mindcore (macOS / Linux / Windows)

Zero Unix sockets, zero background daemons, and zero local TCP/HTTP ports:

| Layer / Caller | Access Path | Privilege Boundary |
| --- | --- | --- |
| **NSH desktop main process** (Hub, Canvas, resident chief assistant) | In-process `mindcore-nshm` linking (`Hub Mind`: `${dataDir}/hub/mind/`; `Factory Mind`: `${dataDir}/factories/<id>/mind/`) | Administrator / serial convergence: principal grants & revocations, serial `review` / `absorb` / `ingestStep`, cross-Mind `adopt` |
| **Concurrent `hc` `orche` / `pm` terminals** (MCP-capable Harnesses) | Upstream pure-Rust **`mindcore-mcp`** over stdio opening the multi-process-safe store directly | Least-privilege scoped by `authority_root`, `tenant`, `mind_id`, and `principal_id`: `recall` + `knowledge_read` + `capture` (candidate writes requiring idempotency key and provenance) |
| **Concurrent `hc` `orche` / `pm` terminals** (non-MCP Harnesses) | Upstream pure-Rust **`mindcore-cli`** sharing the same Rust core and authorization logic | Identical least-privilege contract (`recall` + `knowledge_read` + `capture`) |
| **Hub ↔ Foreman (`orche`) control/event plane** | Downlink: `hc send` (verbatim intent + constraints + template + Mindcore `ContextPack` anchor). Uplink: `hc events --json --label owner_app=mstar-factory` + atomic drops under `${dataDir}/factories/<id>/workspace/outbox/` | Zero Unix socket, zero TCP/HTTP port, zero lossy relay paraphrase |

Desktop restarts do not interrupt `hc` terminals' Mindcore reads or candidate captures.

### 7. Upstream Dependencies (No Wheel Reinvention)

- **`mindcore` (`t1tr`, `pm-b-multiprocess`):** owns the cross-platform multi-process-safe embedded store, pure-Rust stdio `mindcore-mcp`, and `mindcore-cli` (`mind_recall_context`, `mind_recall`, `mind_search`, `mind_knowledge_get`, `mind_knowledge_list_page`, `mind_cognition_read`, `mind_read_source` / `mind_source_passage`, `mind_capture`, and authorized `mind_review` / `mind_knowledge_put` / `mind_adopt` / `mind_write_receipt`). Factory does not build a replacement MCP server, CLI, socket bridge, or daemon.
- **`mstar-harness` (`t2kj`):** three lightweight collaboration requests aligned on 2026-12-25:
  1. Structured compact node summary output (`view list` summary fields / `status --brief --json`: stage, one-line conclusion, deliverable path or PR ref, `bundleId`).
  2. Shared append-only `owner-decisions.md` write CLI (e.g., `mstar view decide` using `OD-NNN`, `decision_id`, `supersedes`, `O_APPEND | O_NOFOLLOW`) so inline L2 confirmations and browser `MStar View` share one receipt contract.
  3. Multi-bundle single-instance `mstar view serve` deep-linking via `/p/<root>/<relPath>` (plus optional `--focus`) so opening different nodes reuses one server instance.

### 8. Hard Constraints and Terminology Rules

- **Zero credential hosting:** Factory, Hub, Desktop, and `agents-hub-nshm` never read, map, or store provider API keys. External Harnesses authenticate inside their own credential stores.
- **Single-process, single Mach-O:** Do not bundle Node, `dsh`, or `hc`. `apps/desktop/nsh.json` keeps JS `process` and `network` capabilities empty.
- **Two-window ceiling:** One main Hub/Canvas window plus one non-activating `64×64` Pet overlay.
- **Honest control loop:** Zero fake percentages, zero guessed ETA, zero fabricated token or cost figures; only observed events and real elapsed time may render. L2 cards have zero preselection.
- **Accessibility:** Visible keyboard focus ring (`#ffcb91`), complete static usability under `prefers-reduced-motion: reduce`, and a plain text list fallback for Canvas.
- **Forbidden terminology:** Never label an engine `"Agents Hub"` (use "driving engine" plus the official Harness name). Never use cognitive/organ metaphors such as `"brain"` or `"Foreman brain"` in product surfaces or new architectural prose; use `Hub chief assistant`, `external Harness session`, or `resident assistant session`.
- **DesignMe reference rule (repository records only):** Component design may consult `https://designme.dev/` strictly within existing Factory Soft and [`design-system/THIRD-PARTY-NOTICES.md`](../../../../design-system/THIRD-PARTY-NOTICES.md) boundaries (no non-MIT assets, Factory-owned markup only). This reference note lives solely in repository documentation and ADRs and **must never appear in product UI copy**; this is separate from the unchanged legal MIT notice obligation requiring `Copyright (c) 2026 DesignMe` plus the full MIT text in packaged notices and `nsh/bundle.nshc`. (CI step `bundle.notice` in `.github/workflows/macos.yml` and `.github/workflows/release.yml` checks only for the `Copyright (c) 2026 DesignMe` line, not the full MIT grant text.)
- **Testing baseline:** Local live-machine smoke tests default to OMP while keeping production discovery engine-neutral and CI deterministic (`mock-acp` / fakes).

### 9. Filesystem Boundary Approval Record (`.agents/AGENTS.md` 5-Point Record for `mindcore-nshm`)

In accordance with [`.agents/AGENTS.md`](../../../AGENTS.md), integrating the `mindcore-nshm` native module in Track V1 is recorded against all five mandatory criteria before implementation; Track V1 must obtain explicit Owner approval referencing this 5-point record before modifying `apps/desktop/nsh.json`:

1. **Production consumer:** `apps/desktop` Hub + Canvas + `agents-hub` `ingestStep` extraction loop + the Mindcore administration and serial convergence layer (`review`, `absorb`, cross-Mind `adopt`, and `principal` lifecycle) planned for Track V1.
2. **Why `fs/promises` and existing modules cannot serve it:** None of the four shipped `apps/desktop/nsh.json` dependencies (`updater-native`, `mstar-store`, `agents-hub-nshm`, `factory-exec`) nor `fs/promises` implements a multi-process-safe embedded Mindcore store. Mindcore requires its Rust native engine for WAL/locking coordination, indexing, provenance tracking, idempotent candidate capture, and cognition/knowledge query semantics that raw JS filesystem calls and `mstar-store` SQLite tables cannot safely emulate.
3. **Security / error contract:** Filesystem access stays strictly scoped inside the existing `${dataDir}` root approved in [`apps/desktop/nsh.json`](../../../../apps/desktop/nsh.json) — specifically `${dataDir}/hub/mind/` and `${dataDir}/factories/<id>/mind/`. No new `capabilities.fs` root, no host path override, no Unix socket, no daemon, no TCP port, and no credential storage is introduced. Callers bind a least-privilege `principal_id`; lock contention, store corruption, schema mismatch, or unauthorized operations return structured error codes rather than silently falling back or deleting data.
4. **Test plan:**
   - Single Mach-O co-link test verifying `mindcore-nshm` links cleanly alongside `updater-native`, `mstar-store`, `agents-hub-nshm`, and `factory-exec`.
   - Deterministic unit and integration tests covering `Hub Mind` / `Factory Mind` isolation, idempotent `capture`, serial `review`/`absorb`, and structured error handling for lock/corrupt/unauthorized paths.
   - Spike F1 co-link plus `ingestStep` / `ingestAnswer` OMP live probe.
   - Multi-process concurrent `recall` + `knowledge_read` + `capture` safety test proving zero corruption or deadlock while the desktop app restarts underneath active `hc` terminals.
5. **Non-redundancy proof:** No existing NSHM owns Mindcore cognition or knowledge persistence. `mstar-store` owns runtime orchestration and event state only (`hub_inbox`, `hub_outbox`, work orders, alarms, Archive) — never Mindcore memory or knowledge. `mindcore-nshm` does not duplicate `mindcore-mcp` or `mindcore-cli`, which remain owned upstream by `mindcore` (`t1tr`) for external `hc` terminal callers.

*(Note: `apps/desktop/nsh.json` already grants `fs.read` and `fs.write` solely on `["${dataDir}"]` with empty JS `process` and `network`; `mindcore-nshm` operates strictly within that existing root.)*

### 10. Current Shipped Baseline Note

As of `05e97d98`, [`apps/desktop/nsh.json`](../../../../apps/desktop/nsh.json) ships four native dependencies: `updater-native`, `mstar-store`, `agents-hub-nshm` (`0.3.0`, feature `all-drivers`), and `factory-exec`. Session teardown reports `ExternalBrainReclaimProof` in [`packages/hub/src/external-brain-port.ts`](../../../../packages/hub/src/external-brain-port.ts) (mapped from `ReclaimProofView` in `apps/desktop/src/agents-hub-brain.ts`). Neither `mindcore-nshm`, `ingestStep`, nor `adoptionRoute` exists in `apps/` or `packages/` at `05e97d98`.

### 11. Quantitative Targets and Pre-Implementation Falsifiers (Spikes F1–F3)

| Metric | v0.2 Baseline (`05e97d98`) | v0.3 Target | Verification |
| --- | --- | --- | --- |
| HAOT (manual human ops for 3 concurrent factories) | ~25+ ops | <= 3 ops | Live OMP 3-factory walkthrough |
| End-to-end auto closed-loop rate | 0% (`wake()` unused) | 100% | `hc events` + `outbox/` + `hub_inbox` tests |
| 15-turn cross-rotation constraint recall | Unknown (measure 16 KiB baseline in F3) | >= 90% (>= 70% drop in forgetting) | Spike F3 comparison |

- **Spike F1:** Co-link `mindcore-nshm` with the four existing NSHMs in a single Mach-O and probe `ingestStep` / `ingestAnswer` on OMP.
- **Spike F2:** Under an isolated `HC_SOCKET`, validate interactive `hc` `orche` (`--keep`, `codex --no-daemon`, `first_message.sent`) + `hc events --json` + atomic `workspace/outbox/` delivery capturing terminal/blocked states within 5 seconds.
- **Spike F3:** Compare 16 KiB raw truncation against `0.6E` async handoff header compaction plus Mindcore `recallContext` over a 15-turn OMP conversation containing 5 corrections/constraints across rotation.

## Alternatives considered

- **Option B — Unix socket or local daemon proxy for Mindcore.** Rejected: breaks Windows/cross-platform parity, introduces daemon lifecycle and orphan risks, and couples active `hc` terminals to desktop restarts.
- **Option C — Keep v0.2 1:N manual console and build a heavy review workbench inside NSH.** Rejected: leaves human attention as the bottleneck, forces repetitive context switching, and duplicates `MStar View` capabilities that already render cleanly in the system browser.
- **Keep 16 KiB raw tail truncation and synchronous preemption.** Rejected: loses earlier owner constraints on rotation and interrupts active conversations for events better coalesced by the zero-LLM Inbox gate.
- **Reimplement `mindcore-mcp` / `mindcore-cli` inside `mstar-factory`.** Rejected: duplicates upstream `mindcore` (`t1tr`) ownership and creates protocol drift.
- **Expose `hc --keep`, bare CLI strings, and all 12 leaf roles at top level.** Rejected: turns product setup into terminal plumbing and obscures the default plugin-orchestrated workflow.

## Acceptance criteria

- All v0.3 decisions, upstream dependencies (`t1tr`, `t2kj`), hard constraints, terminology bans, and the 5-point `.agents/AGENTS.md` filesystem boundary record for `mindcore-nshm` are recorded and cross-referenced by the 7 revised conflicting ADRs and relevant specs.
- `2026-12-11-advisory-scorers-and-benchmarks.md` is archived (preserving history) with zero remaining references to its `proposed/` path.
- Subsequent tracks (`V1`, `V2`, `V3`) pass Spikes F1–F3 before coding, maintain zero Unix sockets / zero daemons / zero TCP ports / zero credential custody, keep JS `process`/`network` empty in `apps/desktop/nsh.json`, and satisfy the quantitative HAOT, closed-loop, and recall targets.
- Product UI copy contains zero forbidden engine/organ terms and zero `designme.dev` attribution notes.

## Risks

- **Upstream release timing (`mindcore` `t1tr`, `mstar-harness` `t2kj`).** Mitigation: lock contracts now without building throwaway replacements or socket workarounds; today's `mstar view serve` deep-link path is already usable while the remaining small PR adds summary fields, `view decide`, and `--focus`.
- **Single Mach-O co-link or multi-process lock regressions.** Mitigation: gate Track V1 implementation on Spike F1 and multi-process concurrent `recall`/`capture` stress tests.
- **Inbox flooding or noisy L2 interrupts.** Mitigation: zero-LLM gate enforces batching, cooldown, deduplication, and L0/L1/L2 gating with a 450-character L2 cap.
- **`0.6E` async compaction cost or drift.** Mitigation: measure directly in Spike F3 against the 16 KiB baseline; durable facts continue to be backed by Archive/Identity and Mindcore rather than compaction summaries alone.
- **Terminology drift across older records.** Mitigation: preserve historical decisions in superseded/revised ADRs while explicitly stating the v0.3 rule so new specs and UI code never reintroduce banned labels.
