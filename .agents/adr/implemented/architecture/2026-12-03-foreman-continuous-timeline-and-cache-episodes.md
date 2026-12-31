# ADR: One continuous foreman timeline per factory, executed in cache-stable bounded episodes

Status: implemented — the resident `hub_chief` timeline, Archive/Identity/Working Set separation, `0.6E` handoff header builder, L0/L1/L2 attention gating and `ReclaimProof` checks are shipped; write-ahead offloading and live KV-cache/recall measurements remain unbuilt or unmeasured as noted under Consequences
Date: 2026-12-03
Depends on: [external brain runtime](2026-12-24-agents-hub-external-brain-runtime.md), [single-process Factory](2026-12-08-single-process-factory-runtime.md)
Related: [Attention Hub and multi-process Mindcore](2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md)

## Problem

An ephemeral Short Session per call isolates turns but gives the owner no continuous timeline and loses earlier constraints across multi-topic work.

Keeping the timeline in one unbounded Harness session causes the opposite failure. External Harnesses own their context windows and may compact on their own schedule, rewriting admitted history without Factory deciding when. With `agents-hub` multi-driver sessions, Factory owns the session handle and closes it explicitly, while the Harness still owns internal prompt assembly and condensation.

Provider prefix caches also make early-prefix mutation expensive: every request resends history, and changing an early block breaks prefix reuse for everything after it. Zero-extra-friction hosting forbids Factory plugins and profile tool stripping, so continuity must come from Factory-owned state and bounded episodes rather than profile surgery.

## Decision

The application presents one continuous resident `hub_chief` timeline across factories in `HubAssistantPanel`, backed by Factory-owned state and bounded execution episodes.

- **Three Factory-owned states:**
  | State | Property | Purpose |
  | --- | --- | --- |
  | Archive | Append-only, never edited | Human messages, assistant replies, event wakes, evidence outcomes and episode transitions |
  | Identity | Structured, versioned | Persona, controlled interfaces, policies, standing decisions and Mindcore rules |
  | Working Set | Assembled per episode, disposable | The frozen baseline, admitted history and candidate turn that one episode's model sees |
- **Bounded execution episodes:** each `agents-hub` session runs `open → admit → seal → reclaim`. A resident session carries a multi-turn human episode until a turn-boundary seal trigger closes it; isolated one-shot sessions carry single-turn wakes; `deterministic` mode opens no episode and sends no model request.
- **Stable-first, dynamic-last request layout:** Factory places the driver frame, capability frame, frozen baseline (Identity, standing decisions, structured handoff header and bounded Archive tail) and append-only episode history before dynamic input. Factory performs no mid-episode history rewrite and installs no loop-reordering plugin.
- **`0.6E` asynchronous handoff compaction:** `packages/hub/src/handoff-header.ts` builds a structured handoff header carrying active decisions, constraints and blockers at the 60% episode budget threshold so the next episode rotates cleanly without mutating the current episode's Archive rows or blocking the active turn.
- **Deterministic L0/L1/L2 attention gating:** `hc events` and outbox drops enter persistent `hub_inbox` and pass through the zero-LLM gate. Routine L0 events never open a model session; L1 updates coalesce into the assistant feed; only L2 decisions and blockers create owner interrupts with bounded cards and zero preselection.
- **Explicit reclamation proof:** closing a session requires a normalized `ReclaimProof` (`gone` or `zombies_only` normalized to `gone`) before recording `reclaimed`. Missing, alive or unverified proofs fail closed instead of silently launching a replacement session.
- **Cache is observed, never obeyed:** reported token/cache usage is stored as observed (absent fields remain `NULL`). No routing, sealing or escalation decision reads a cache counter.

## Alternatives considered

- **Short Session per call, hydrated on connect.** Avoids new episode state, but breaks the continuous timeline and places dynamic context ahead of stable input. Rejected; the hydration set survives as the frozen baseline.
- **One unbounded session per factory with Harness-built-in condensation.** Maximizes in-session continuity, but the session never closes on Factory's schedule and compaction rewrites history silently. Rejected.
- **In-episode sawtooth compaction with model-written checkpoints.** Fewer cold starts, but every checkpoint breaks the prefix and spends a model call. Rejected in favor of rotation with a structured handoff header.
- **A sliding window that drops the oldest messages.** Simple bound, but every turn mutates the prefix and loses early context. Rejected.
- **No idle bound.** Eliminates cold starts between turns, but conflicts with zero-residency and idle session reclamation. Rejected.
- **Trust Harness compaction as a safety net.** Avoids Factory-owned Working Set bounds, but allows silent history rewrites. Rejected; observed compaction is a seal trigger.
- **Deliver the baseline through a runtime-context slot or injected plugin.** Violates zero-extra-friction hosting and couples Factory to Harness internals. Rejected.
- **Route or rotate on cache counters.** Couples control flow to best-effort provider caching not owned by Factory. Rejected.
- **One visible timeline per factory.** Preserves local focus, but fragments owner attention across factories. Rejected in favor of one resident `hub_chief` timeline with per-factory Archive records.

## Consequences

- **Unified timeline and predictable state:** `HubAssistantPanel` renders human messages, assistant replies, L1 briefs, L2 decisions and dynamic snapshot cards in order across factories. Discarding a disposable Working Set loses no durable Archive or Identity fact.
- **Deterministic gating and reclamation:** L0 events incur zero model calls, L1 coalesces, L2 alone interrupts the owner, and session teardown requires verified `ReclaimProof`. Raw intent blocks, credential shapes and driver diagnostics are stripped from public rendering.
- **Unbuilt write-ahead offloading:** offloading large evidence payloads to external pointers before admission with bounded inline previews is not yet implemented as a general pipeline. Until it lands, oversized evidence remains bounded by caller formatting and episode rotation.
- **Unmeasured live KV-cache and recall quality:** unit and integration tests verify deterministic layout, gating, handoff-header construction and reclamation contracts, but live provider KV-cache hit share and quantitative cross-episode recall targets remain unmeasured and require separate external E2E evidence.
- **Driver-owned preamble variance and rotation cost:** external Harness preambles can reduce cross-episode prefix reuse, and rotation incurs a new session open. Archive growth remains unbounded by design until a separate retention decision is made.
