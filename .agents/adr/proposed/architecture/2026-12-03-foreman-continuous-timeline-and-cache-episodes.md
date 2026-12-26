# ADR: One continuous foreman timeline per factory, executed in cache-stable bounded episodes

Status: proposed — revised for v0.4: the primary visible timeline moves to the single resident `hub_chief` assistant over `hub_inbox`/`hub_outbox`; `0.6E` asynchronous handoff compaction and deterministic attention gating replace raw-tail truncation and unconditional preemption.
Date: 2026-12-03
Depends on: [external brain runtime](../../implemented/architecture/2026-12-24-agents-hub-external-brain-runtime.md), [single-process Factory](../../implemented/architecture/2026-12-08-single-process-factory-runtime.md)
Related: [Attention Hub and multi-process Mindcore](../../implemented/architecture/2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md)

## v0.4 Direction Update (2026-12-27)

Three changes revise this record for the Living Factory:

1. **The primary timeline belongs to `hub_chief`.** The owner reads one resident assistant timeline across factories in `HubAssistantPanel`, paired with Canvas/List and the Pet. Per-factory Archive records remain append-only for audit, replay and node briefings.
2. **`0.6E` asynchronous handoff compaction replaces raw-tail truncation as the continuity mechanism.** At 60% of the episode budget, a background pass builds a structured handoff header carrying active decisions, constraints and blockers without blocking the active turn. Durable constraints also remain in Mindcore and Archive/Identity. Recall quality is measured by the separate live E2E workflow; this record does not claim the target has passed.
3. **Attention gating replaces unconditional event preemption.** `hc events` and outbox drops enter persistent `hub_inbox` and pass through the zero-LLM gate. Routine L0 events never open a model session; L1 updates coalesce into the assistant feed; only L2 decisions/blockers create owner interrupts, with bounded cards and zero preselection.

The historical episode design below remains the lineage for Archive, Identity, Working Set, prefix stability and reclaim evidence.

## Problem

The tracked PRD baseline is an ephemeral Short Session: every call opens a new one and closing destroys its context. That isolates turns but gives the user no continuous timeline and loses earlier constraints across long multi-topic work.

Keeping the timeline in one unbounded Harness session is the opposite failure. External Harnesses own their context windows and may compact on their own schedule, rewriting admitted history without Factory deciding when. With `agents-hub` multi-driver sessions, Factory owns the session handle and closes it explicitly, but the Harness still owns internal prompt assembly and condensation.

Provider prefix caches make replacement expensive: every request resends history, and a changed early message ends reuse for everything after it. Earlier measurements also showed dynamic input placed ahead of runtime context, preventing the stable portion from sharing a cache prefix. Factory cannot rely on a Harness-specific loop order or plugin hook; it can only author its own first message with stable context before dynamic input.

A Notepad snapshot or Factory-injected tool that changes mid-episode has the same prefix-breaking effect. Zero-extra-friction hosting forbids Factory plugins and tool stripping, so continuity must come from Factory-owned state and bounded episodes rather than profile surgery.

## Proposal

**One visible assistant timeline, owned by Factory in three states.** The user sees one append-only `hub_chief` timeline across factories. Factory owns the states behind it:

| State | Property | Purpose |
| --- | --- | --- |
| Archive | Append-only, never edited | Human messages, assistant replies, event wakes, evidence outcomes and episode transitions in `mstar-store` |
| Identity | Structured, versioned | Persona, controlled interfaces, policies, standing decisions and Mindcore rules |
| Working Set | Assembled per episode, disposable | The frozen baseline, admitted history and candidate turn that one episode's model sees |

The view and the model are decoupled: the timeline the user reads is the controlled assistant projection; the timeline the model reads is the Working Set.

**An execution episode is the bounded life of one `agents-hub` session.**

- A resident session carries a multi-turn human episode and is reused for follow-ups until a seal trigger closes it.
- An isolated one-shot session carries a single-turn event episode or a degraded per-turn episode where replay continuity is used.
- `deterministic` mode has no episode and sends no model request.

An episode runs open → admit → seal → reclaim:

1. **Open.** Freeze a baseline from the current Identity version, open an external Harness session with no profile patch, and compose the first input with the frozen baseline before dynamic input.
2. **Admit.** Append each admitted input, reply and controlled evidence result. Factory does not rewrite admitted history inside the episode.
3. **Seal.** At a turn boundary, seal on the growth bound, idle bound, sleep drain, driver/session health or model-catalog incompatibility, one-shot close, failed/aborted turn, failed resume/adoption, observed driver compaction, restart settlement or expired wake deferral.
4. **Reclaim.** Close the session and require a clean reclamation proof before recording `reclaimed`. The next turn opens a new episode.

**The Working Set is measured by Factory.** The seal measure covers the serialized Factory-owned projection — frozen baseline, admitted history and candidate — plus a reserved margin for driver-owned text. It reads no usage or cache counter. An unmeasurable projection refuses the turn before any model call; an over-bound candidate seals and is measured again against a fresh baseline.

**No Factory replacement inside an episode.** Factory performs no summarization or history rewrite during an open episode. If a Harness compacts or replaces context anyway, that is a seal trigger rather than permission to continue on rewritten history. `0.6E` handoff compaction prepares the next episode's structured header asynchronously; it does not mutate the current episode's Archive rows.

**Write-ahead offloading.** A large evidence result is written outside the conversation history before admission; the timeline and model receive only a bounded preview and pointer. Images use a text preview. Nothing trims a result after it has been admitted.

**Rotation instead of summarization.** Sealing ends the episode's history. The next baseline is assembled mechanically from Identity, the structured handoff header and the bounded Archive tail; no summary-of-summary chain is created.

**Deferral and attention.** An event wake never enters an open resident session. It is claimed, queued and classified by the attention gate. Routine L0 work updates scene state without a model call; L1 coalesces into the assistant feed; L2 creates an owner decision. A wake that requires model work waits for the resident episode's safe boundary or deferral expiry.

**The request layout is stable first, dynamic last.**

| Block | Content | Changes |
| --- | --- | --- |
| 1. Driver system/persona frame | External Harness/`agents-hub` system prompt and any supported fixed Factory frame | On driver/configuration change, never mid-episode |
| 2. Capability frame | Factory's fixed policy/interface description | On an explicit interface change |
| 3. Frozen baseline | Identity, standing decisions and bounded Archive/handoff tail | Never inside an episode |
| 4. Episode history | Everything Factory admitted so far | Append only |
| 5. Dynamic input | Current user/event text, active-cell state and Identity changes since freeze | Every turn |

Factory authors the first message through `agents-hub`; it contributes nothing to a driver runtime-context slot and installs no loop-reordering plugin. Identical bytes make a prefix eligible for reuse, never guarantee a cache hit.

**Cache is observed, never obeyed.** Reported input, cache-read, cache-write and output counts are normalized into one vocabulary and stored on the episode. An absent count stays NULL. No routing, sealing, acceptance or escalation decision reads a cache count.

## Non-goals

- **Cell native sessions.** Sticky repair, fork/resume and Relay Handoff are not Foreman episode behavior.
- **The boundaries already decided.** Single-writer ledger, external merge gates, sleep, gate-owned commits and owner-confirmed Knowledge writes remain governed by their own records.
- **No product Session object.** The timeline is not something the user creates, names, lists or deletes; there is no new-chat workflow.
- **Background fact curation, Skills disclosure and multi-bot rooms.** Not decided here.
- **Numbers as correctness.** Bound values, margins, tail sizes, offload thresholds and hit-share targets are measured implementation parameters, not narrative version claims.

## Alternatives considered

- **Short Session per call, hydrated on connect.** No new state, but no continuous timeline and dynamic context still sits behind the first input. Rejected; the hydration set survives as the frozen baseline.
- **One unbounded session per factory with Harness-built-in condensation.** Best in-session continuity, but the session never closes on Factory's schedule and compaction rewrites history. Rejected.
- **In-episode sawtooth compaction with model-written checkpoints.** Fewer cold starts, but every checkpoint replaces the prefix and spends a model call. Rejected; re-baselining by rotation is available without a summary chain.
- **A sliding window that drops the oldest messages.** Simple bound, but every turn changes the prefix and early context is lost. Rejected.
- **No idle bound.** No cold starts between human turns, but a standing external session per factory conflicts with sleep and zero-residency goals. Rejected.
- **Trust Harness compaction as a safety net.** Avoids Working Set measurement, but history can be rewritten silently. Rejected; Factory measures its own projection and seals on observed compaction.
- **Deliver the baseline through a runtime-context slot or injected plugin.** Binds Factory to internal hooks or requires a custom plugin, violating zero-extra-friction hosting. Rejected.
- **Route or rotate on cache numbers.** Looks cheaper, but cache is best-effort and not controlled by Factory. Rejected; cache is observation only.
- **One visible timeline per factory.** Preserves local focus, but fragments owner attention across factories. Rejected in v0.4 in favor of one `hub_chief` timeline with per-factory Archive records.

## Acceptance criteria

- One `hub_chief` timeline presents human messages, assistant replies, L1 briefs, L2 decisions and dynamic snapshot cards in observed order across factories.
- Every admitted turn can be rebuilt from Archive plus the recorded Identity/handoff version; discarding the Working Set loses no durable fact.
- The first Factory-authored input of every episode places the frozen baseline before dynamic input.
- Within an episode, Factory-authored input is byte-identical through the baseline; a clock or Identity update changes only dynamic input until rotation.
- Literal prompt frames contain no runtime template placeholder and remain identical across episodes of the same configuration.
- Episodes seal only at the named turn-boundary triggers; an unmeasurable Working Set refuses before a model call.
- Every session close records `reclaimed` only with a clean proof; an unproven reclaim writes an unsuccessful outcome, raises one alarm and latches further launches.
- At most one active assistant brain session exists per factory; event work does not open a competing session beside an open resident episode.
- `0.6E` handoff compaction runs asynchronously, leaves the active turn unblocked and does not replace Archive/Identity or Mindcore evidence.
- L0 events create no model call, L1 coalesces into the feed, and L2 alone creates an owner decision with zero preselection.
- Reported usage is stored as reported; absent fields remain NULL and no routing/seal/gate input contains a cache field.
- Raw intent blocks, credential shapes and driver diagnostics never enter the public timeline.

## Risks

- Driver-owned preambles can still reduce cross-episode cache eligibility. Factory keeps its own blocks stable and tests prefix stability where observable; it makes no provider hit guarantee.
- A Harness may compact early despite bounds. The reserved margin, write-ahead offloading and observed-compaction seal trigger bound the failure.
- A frozen baseline is stale by design. Changes arrive as dynamic input and join the baseline only at rotation.
- Rotation costs a session open and a new baseline. Growth/idle bounds and `0.6E` compaction keep rotations infrequent without hiding their cost.
- Factory's byte measure is an estimate that excludes driver-owned text. A small margin can allow pressure; reported usage is compared during measurement but never controls routing.
- Deferral expiry can end in-context continuity for an urgent event. Accepted to preserve one active session per factory; the next turn rebuilds from durable state.
- Archive growth is unbounded by design. Retention is a separate decision; no conversation path may trim it.
- The visible timeline is a projection, not a second Archive. A malformed or unavailable source must fail read-only rather than fabricate rows.
- Live recall, multi-factory and packaged behavior require external evidence. Unit tests prove the deterministic contract, not the quantitative product target.
