# ADR: The factory is positioned as a third layer — not a harness, not only an orchestrator

Status: rejected — the proposed PRD §1 rewrite and remote-machine positioning draft were never adopted as a standalone standing record and are superseded by current architecture ADRs and the `HC + mstar-harness` boundary; the original proposal body is frozen for lineage
Date: 2026-12-02
Related: [Attention Hub and multi-process Mindcore](../../implemented/architecture/2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md), [external brain runtime](../../implemented/architecture/2026-12-24-agents-hub-external-brain-runtime.md), [Factory work surfaces](../../implemented/feature/2026-12-13-factory-work-surfaces.md)

## v0.4 Direction Update (2026-12-27)

The positioning is a **Herdr Client**: the owner uses Factory to direct work across the machines and `hc` terminals they already control, while Factory remains the production-line authority for intent, deterministic gates and accepted evidence.

1. **Herdr Client layer (Hub + Pet):** one resident `hub_chief` assistant, one attention timeline and the owner's factory/machine overview. It presents local and remote machines without pretending they are one physical host.
2. **Factory (production line):** the single-process Native Shell application and `mstar-store` own business state, event ingress, decisions and acceptance. Worker execution remains in external `hc` terminals, including terminals on remote machines.
3. **Foreman (`mstar-harness` `orche`):** an interactive line supervisor in an `hc` terminal, coordinating `pm`, `mgr` and `drt` through plugin defaults and reporting structured evidence through `hc events` and outbox drops.
4. **External Harnesses:** user-owned execution environments such as OMP, OpenCode and Codex, each owning its credentials, model access and built-in tools.

A remote machine is an observed `hc` endpoint, not a second Factory state store. Factory shows machine connectivity and terminal state from real observations; it does not claim a remote action succeeded until the corresponding protocol evidence arrives. Local and remote workers use the same labels, intent boundary and gate semantics.

The historical three-layer analysis below remains the decision lineage. The v0.4 proposal adds the Herdr Client and remote-machine scope; it does not make Factory a harness, a terminal multiplexer or a cross-harness orchestrator.

## Problem

PRD §1 positions the factory by a feature list against orchestration tooling, and the list leaves two real differences: a foreman with its own external model runtime, and a deterministic gate. Read in the orchestrator's vocabulary, every other difference looks like a missing orchestrator feature — no worker-to-worker channel, no mailbox — rather than a different way of accepting work. The records already decided those "missing" features away: Factory-side state and merge authority are bounded by the single-writer ledger and external merge gates rather than by patching a Harness's tools; cells never address each other and path conflicts are deferred to PR merge.

The PRD also states the factory's acceptance model — output is accepted by the gate — in the vocabulary of a class of tool whose acceptance model is the end of a conversation. An orchestrator's coordinator finishes when the conversation finishes; the factory finishes when a process exits zero. Deterministic state comes only from a protocol message or an exit code, and that is the line between the two.

## Proposal

PRD §1 is rewritten with the v0.4 layers above, one sentence each, and the Factory named as the production-line control layer rather than a harness.

1. **Herdr Client** — the owner-facing client for factories, machines, terminals, decisions and accepted work across the Herdr ecosystem.
2. **Factory** — a production line with its own deterministic state and acceptance boundary. It runs no model of its own: the resident assistant and Foreman episodes use `agents-hub` on an external Harness, while worker terminals are isolated by `hc`.
3. **Foreman** — the interactive `mstar-harness orche` line supervisor, not a second client-side state authority.
4. **External Harness** — the user-owned execution environment around a model, its tools and credentials.

Factory differs from an orchestrator in three stated ways: model execution is external and zero-credential from Factory's perspective; cells never talk to each other and collaboration is deferred to the merge gate; and output is accepted by deterministic evidence, never by the end of a conversation. Herdr Client positioning adds remote-machine visibility and takeover without moving worker process truth into Factory.

`agents-hub` drives external Harness sessions and is neither a worker orchestrator nor a second owner of business state. `hc` remains the worker orchestration and terminal plane. A remote `hc` machine extends that plane; it does not create a second Factory ledger or a separate assistant timeline.

The rewrite changes the comparison frame in PRD §1 and its precedent section. It names Herdr as the client/control-plane ecosystem and keeps Orca only as a surveyed orchestrator-layer reference; unsurveyed tools are named without invented mechanism claims.

## Alternatives considered

- **Keep PRD §1 as written: a feature list against orchestrator tooling.** No rewrite. But the frame stays the orchestrator's, so the two real differences read as features among features and the rest reads as gaps; a reader carrying that frame expects a mailbox the records reject. Lost.
- **Call the factory a harness.** It drives external Harnesses via `agents-hub` and drives `hc` worker terminals, so the name is available. But it executes no model of its own, and what the factory owns is the line — charter, budget, ledger, gate and acceptance. Lost: the name hides the one thing the factory is.
- **Call the factory an orchestrator and adopt that vocabulary throughout.** A vocabulary consistent with the tooling it is compared against. But it commits the PRD to mechanisms the records refuse — no cell-to-cell channel, no mailbox or worker relay, one charter per cell — and hides the boundary between external model sessions, `hc` worker supervision and Factory's single-writer ledger. Lost.
- **Two layers only, with the factory as a special orchestrator.** One fewer term. But "special" is where the three differences go to die: it leaves "accepted by a gate, not a conversation" as an implementation detail and blurs who runs the model and who runs workers. Lost.
- **Position Factory as a remote execution service.** It could expose work to other machines. Lost because process truth belongs to `hc`, business truth belongs to the Factory instance, and a service API would create another transport and admission surface before a named consumer exists.

## Acceptance criteria

- PRD §1 defines Herdr Client, Factory, Foreman and external Harness in that order, one sentence each, and places Factory as the production-line control layer.
- The positioning states the three differences from an orchestrator: external model execution with zero Factory credential custody and `hc`-owned terminals; cells that never talk to each other; and deterministic gate acceptance rather than conversation end.
- Local and remote machines are both described as observed `hc` endpoints; no remote worker is reported as running, settled or accepted without protocol evidence.
- The Herdr Client framing assigns one assistant timeline and one Factory business-state authority regardless of how many machines or terminals are visible.
- PRD §1 and its precedent section name Herdr as the client/control-plane ecosystem and Orca as the surveyed orchestrator reference; unsurveyed tools carry no invented mechanism description.
- No sentence contradicts the no-shell, shared-mount, gate-owned-commit, lifecycle-authority or external-brain records.

## Risks

- The Herdr Client name can be read as a terminal multiplexer. Mitigation: the positioning explicitly keeps terminal process truth in `hc` and limits Factory to intent, observation, decisions and acceptance.
- Remote-machine connectivity can make the overview look healthier than the work. Mitigation: machine and terminal state come only from current observations, and unavailable or stale state is shown as such rather than as success.
- Product positioning is not a mechanism. A PRD §1 that drifts from this record is caught only by the revision review named above.
- The three layer names are English terms of art while the PRD is Chinese; inconsistent translation can blur the client/factory/orchestrator boundary again.
