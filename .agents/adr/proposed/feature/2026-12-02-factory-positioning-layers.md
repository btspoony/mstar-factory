# ADR: The factory is positioned as a third layer — not a harness, not only an orchestrator

Status: proposed — updated for v0.3 Attention Hub (`OD-002`): adds the top-level **human-attention chief assistant layer** above Factories and clarifies **`Foreman = mstar-harness orche`**. Historical three-layer positioning prose is preserved below.
Date: 2026-12-02
Related: [v0.3 Attention Hub and multi-process Mindcore](../architecture/2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md) — defines the top-level Hub chief assistant (`Xiao Xing`), `Foreman = mstar-harness orche`, and terminology rules; [Use agents-hub as the external brain runtime inside single-process NSH](../../proposed/architecture/2026-12-24-agents-hub-external-brain-runtime.md) — external Harness runtime and `hc` worker control plane

## v0.3 Layer Clarification (2026-12-25)

Under [2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md](../architecture/2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md), the stack explicitly includes a top-level **Attention Hub / chief assistant layer** above the per-project production lines:

1. **Human-attention chief assistant layer (Hub + Pet):** One resident assistant persona (default customizable name `Xiao Xing`, unified with the `64×64` Pet overlay) operating over persistent `hub_inbox`/`hub_outbox`, zero-LLM gating, and L0/L1/L2 triage across all Factories. It owns owner attention and escalation presentation, never worker execution.
2. **Factory (production line):** Single-process Native Shell + `mstar-store` (sole SQLite writer for orders, `hub_inbox`/`hub_outbox`, Archive, and alarms) paired with cross-platform multi-process Mindcore memory (`mindcore-nshm` + upstream `mindcore-mcp`/`mindcore-cli`).
3. **Foreman (`mstar-harness` `orche`):** Each Factory's interactive line supervisor running in `hc` with `--keep` (and Codex `--no-daemon`), orchestrating `pm` / `mgr` / `drt` through the installed MStar Harness plugin and reporting back via `hc events --json` and atomic `workspace/outbox/` drops.
4. **Harness:** The external execution environment around one model (OMP, OpenCode, Codex, etc.), managing its own credentials and tools.

Per v0.3 terminology rules, product UI and new docs avoid organ metaphors (e.g. "brain") and never label a driving engine `"Agents Hub"`. The historical three-layer analysis below is kept for decision lineage.

## Problem

PRD §1 positions the factory by a feature list against orchestration tooling, and the list leaves two real differences: a foreman with its own brain, and a deterministic gate. Read in the orchestrator's vocabulary, every other difference looks like a missing orchestrator feature — no worker-to-worker channel, no mailbox — rather than a different way of accepting work. The records already decided those "missing" features away: Factory-side state and merge authority are bounded by the single-writer ledger and external merge gates rather than by patching a Harness's tools (`proposed/architecture/2026-12-01-foreman-no-shell-boundary.md`, A-10 as revised); cells never address each other and path conflicts are deferred to PR merge (`proposed/architecture/2026-12-01-repo-mount-exclusivity.md`, A-24); the commit belongs to the gate (`proposed/architecture/2026-12-01-task-leader-git-write-and-commit-ownership.md`, A-13); and push, PR and `SHIPPED` are deterministic steps (`proposed/process/2026-12-01-inspector-position-in-pipeline.md`, A-17). A vocabulary that promises the opposite of the records is a vocabulary someone will implement.

The PRD also states the factory's acceptance model — output is accepted by the gate — in the vocabulary of a class of tool whose acceptance model is the end of a conversation. An orchestrator's coordinator finishes when the conversation finishes; the factory finishes when a process exits zero. Deterministic state comes only from a protocol message or an exit code, and that is the line between the two.

## Proposal

PRD §1 is rewritten with three layers, one sentence each, and the factory named as the third.

1. **Harness** — the execution environment around one model: its tool chains, prompt formatting and agent loop. A harness may serve several model providers and still be one harness; every model in it shares one tool set. The three CLI hosts (OMP, OpenCode, Codex) and dsh are harnesses.
2. **Orchestrator** — the cross-harness collaboration layer. It sits above several harnesses that know nothing of each other, injects the ability to summon other agents, carries messages between them, keeps global state across their crashes, and hands context over when the model or the harness changes. Orca sits here; T3 Code is named here as well, on its description as a cross-harness orchestration tool.
3. **Factory** — a production line with its own brain. It is not a harness: it runs no model of its own — the Foreman brain runs on a user-selected external Harness driven by `agents-hub` (`agents-hub-nshm`), and Mindcore reasoning runs through `agents-hub` as well. It is not only an orchestrator, and differs from one in three stated ways: the Foreman brain runs through `agents-hub` on an external Harness (with zero credential custody in Factory and no lock to a single dsh profile) while worker terminals are run and isolated by `hc` (`herdr-core`); cells run in other harnesses inside `hc` terminals and never talk to each other — collaboration is deferred to PR merge; and output is accepted by a deterministic gate, never by the end of a conversation. Its unit is a work order with a charter and a repair budget, not a conversation.

`agents-hub` is the runtime that drives the Foreman brain's external Harness sessions and Mindcore reasoning; it is neither a worker orchestrator nor a second Factory brain owner of business state. `hc` remains the worker orchestration and terminal plane.

The rewrite changes terms, not Factory's deterministic mechanism: every sentence above is already a decision in the records cited in Problem and in the `agents-hub` external brain ADR. What changes is the comparison frame in PRD §1 and its precedent section, which name the factory against Orca as an orchestrator-layer reference and stop describing the factory in orchestrator vocabulary (worker, mailbox, coordinator relay).

## Alternatives considered

- **Keep PRD §1 as written: a feature list against orchestrator tooling.** No rewrite. But the frame stays the orchestrator's, so the two real differences read as features among features and the rest reads as gaps; a reader carrying that frame expects a mailbox the records reject. Lost.
- **Call the factory a harness.** It drives external Harnesses via `agents-hub` and drives `hc` worker terminals, so the name is available. But it executes no model of its own: the foreman's model loop runs on an external Harness through `agents-hub`, the cells' models belong to external Harnesses in `hc` terminals, and what the factory owns is the line — charter, budget, ledger, gate, commit. Lost: the name hides the one thing the factory is.
- **Call the factory an orchestrator and adopt that vocabulary throughout.** A vocabulary consistent with the tooling it is compared against. But it commits the PRD to mechanisms the records refuse — no cell-to-cell channel (A-24), no mailbox or worker relay, one charter per cell — and hides the boundary between the Foreman's `agents-hub` brain session, `hc` worker supervision and Factory's single-writer ledger. Lost.
- **Two layers only, with the factory as a special orchestrator.** One fewer term. But "special" is where the three differences go to die: it leaves "accepted by a gate, not a conversation" as an implementation detail and blurs who runs the Foreman brain and who runs workers. Lost.

## Acceptance criteria

- PRD §1 defines harness, orchestrator and factory in that order, one sentence each, and places the factory as the third layer.
- PRD §1 states the three differences between the factory and an orchestrator: the Foreman brain running on an external Harness through `agents-hub` (not a Factory-owned model loop, and `hc` owning worker terminals); cells that never talk to each other; gate acceptance, not conversation end.
- PRD §1 and its precedent section name Orca as the surveyed orchestrator-layer reference and T3 Code by name only — unsurveyed, with no mechanism described; no unsurveyed tool is described by mechanism.
- No sentence in PRD §1 contradicts A-10 (as revised in `proposed/architecture/2026-12-01-foreman-no-shell-boundary.md`), A-24, A-13 or A-17, or the role locks in `proposed/architecture/2026-12-24-agents-hub-external-brain-runtime.md` (discipline: the product-manager's revision review of PRD §1 against this record — the carrier is the review, not a tool).

## Risks

- T3 Code's placement rests on its description as a cross-harness orchestration tool; it has not been surveyed and is not in the competitor matrix. The positioning holds on Orca alone, so nothing in the decision depends on it.
- The three terms are English and the PRD is Chinese; the layer names stay in English as terms of art, as the PRD already does for harness and orchestrator.
- A positioning is not a mechanism: this record changes no code path, and a PRD §1 that drifts from it is caught only by the revision review named above.
