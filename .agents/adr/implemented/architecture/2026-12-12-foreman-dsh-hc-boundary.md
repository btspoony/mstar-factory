# ADR: Foreman owns the line, agents-hub runs its brain, HC runs the workers, and Mindcore remembers

Status: implemented — Factory owns state, agents-hub owns external sessions, hc owns workers, Hub and Pet are surfaces, and Mindcore owns memory

Date: 2026-12-12
Supersedes: P42 `mstar-proc`, its fd-3 private channel, the P43 app-to-MCP escalation callback and custom process supervision
Related: [v0.3 Attention Hub and multi-process Mindcore](2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md) — v0.3 master record lifting the Hub resident-assistant restriction and defining `hub_inbox`/`hub_outbox`, unified persona, Layout 3a, and multi-process Mindcore; [Use agents-hub as the external brain runtime inside single-process NSH](../../implemented/architecture/2026-12-24-agents-hub-external-brain-runtime.md) — Owner-locked target for the external Harness runtime

## Problem



## Decision

The factory has one production-line head and fixed ownership boundaries. Factory in the single-process Native Shell writes all business SQLite through `mstar-store`. Foreman reasoning, dispatch decisions and owner-facing escalation become state only through Factory-controlled interfaces and persisted intents.

`agents-hub-nshm` runs the resident `hub_chief` assistant and bounded Foreman episodes on user-owned external Harnesses. It owns model sessions, not worker terminals or SQLite. Hub and Pet are thin in-process surfaces over the same state and assistant persona; they hold no model client or second store. The shared scene contract is `packages/hub/src/scene-ir.ts`, re-exported by `apps/desktop/src/components/scene-ir-contract.ts`.

`hc` is the sole worker orchestration and terminal control plane. Workers run in labelled `hc` terminals and worktrees, produce evidence and never write the Factory ledger. Interactive line supervision uses `runSession` with `hc --keep orche`; `factory-exec` adds bounded external calls, path enrichment, closed parameters, live-label checks, read-only terminal observation and Herdr focus/template access. Human takeover goes through `herdr-app do agent.focus`; `TAKING_OVER` suppresses automatic sends until hand-back.

Mindcore is an independent per-factory tenant memory layer, not the business store. `mindcore-nshm` supplies Hub and Factory Minds with candidate capture, serial review/absorb, `ingestStep` and cross-Mind `adopt`; concurrent `hc` terminals use upstream `mindcore-mcp`/`mindcore-cli`. Reasoning routes through `agents-hub`, and a memory outage degrades memory rather than orders, gates or approvals.

`hub_inbox`/`hub_outbox`, L0/L1/L2 attention gating, the unified assistant timeline, OpenUI dynamic surfaces and four-card work templates are current. The retired standalone Node Hub, gateway, DSH compatibility layer, `runtime-probe`, `mstar-proc`, fd-3 channel and `factory-mcp` remain deleted.

## Alternatives considered



## Consequences

One worker supervisor, one SQLite writer and one decision-maker remove competing process and state authorities. Workers survive application restart in `hc`, and the brain runtime can change external Harnesses without changing the worker plane.

`hc` availability is a hard dispatch dependency, and labels remain same-UID mutable data. The intent log, live-label checks and report-only reconciliation are mitigations, not a security boundary.

The retired MCP carrier leaves no guaranteed model-callable escalation tool; Factory-controlled entry points and the retained escalation ledger carry the outcome. A future carrier requires a separate ADR.

Configuration-carrier decisions and the worker evidence schema remain open. This record names no tracked file as a settled Factory configuration authority.
