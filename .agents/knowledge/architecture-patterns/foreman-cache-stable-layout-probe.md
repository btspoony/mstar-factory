---
module: packages/hub/src/dsh
date: 2026-12-03
last_updated: 2026-12-05
problem_type: architecture_pattern
category: architecture-patterns
severity: medium
applies_when:
  - a provider prefix cache makes request ordering a design claim
  - a pinned third-party runtime owns the wire format, so the order must be measured rather than assumed
  - an operator-run probe, not CI, produces the only evidence that the committed layout ships
  - a probe judges serialized bodies where the same text can appear escaped, duplicated or in several fields
plan_id: 14-foreman-cache-stable-episodes
tags:
  - dsh
  - request-layout
  - prefix-cache
  - phase0
  - probe-evidence
  - request-shape
  - tool-surface
  - usage-evidence
related_components:
  - packages/hub/src/dsh/layout.ts
  - packages/hub/src/dsh/phase0-layout.ts
  - packages/hub/src/dsh/phase0.ts
  - packages/hub/src/dsh/snapshot.ts
  - packages/hub/src/dsh/contract.ts
  - packages/hub/src/dsh/pin.test.ts
---

# Prove the request layout from recorded bodies, not from the intended order

## Context

Cache reuse over a provider prefix cache is a byte property: everything ahead of the first differing byte is eligible to be reused, and everything after it is not. The foreman design claims that layout — system prompt, tool schemas, frozen baseline, episode history, dynamic input — but the factory authors only the first input of an episode. dsh builds its pre-step decision as `[...claimed, context]` (`@deepseek-ai/dsh-agent-loop` `src/agent.ts:299-305`, `:445-458`), so whatever the factory puts in that input leads, and dsh's own runtime context follows it. The claim therefore lives in the serialized request, not in the profile YAML, and the runtime is on a pre-release line where a re-pin can change it.

A probe answers the question the design cannot: record every request body a loopback mock provider receives during a pinned-dsh run, then judge those bodies with pure functions. The timeline episode ADR (`.agents/adr/proposed/architecture/2026-12-03-foreman-continuous-timeline-and-cache-episodes.md`) assigns the request layout to Phase 0 must-test 8, which is why the probe belongs to Phase 0 and not to a unit test; A-11 (`.agents/adr/implemented/process/2026-12-01-dsh-version-pin-and-composition-assert.md`) owns the pin and the per-profile composition assertion, not the layout-evidence assignment.

Implemented here: the composer, the body scanner, the request-shape and count gates, the stage-1 model-visible tool-surface assertion, usage-field capture and Phase 0's layout must-test. The stage-1 surface keeps `tool-registry-native` mounted as runtime infrastructure, closes every model-visible tool row, pins `approval` to `never`, and treats an omitted `tools` field as the empty roster. Not implemented, and never claimed by the evidence: the episode runtime, baseline freeze, rotation, Archive and Identity, the MCP carrier, and any cache-hit measurement. The evidence establishes *eligibility* and the observed stage-1 wire shape on one pinned version; it says nothing about whether the provider served those bytes.

## Guidance

1. **Carry the frozen baseline in the first input, ahead of the turn's text.** Compose it as `baseline + BASELINE_END + turn` and send that as the episode's first user text in both channels. The baseline is then ahead of everything that varies in a fresh process as much as in a resident one, and the factory contributes nothing to the runtime-context slot whose shipped order would otherwise decide the layout. Two markers do different jobs: `BASELINE_END` closes the frozen baseline for the within-episode cut, `STANDING_END` closes its standing part for the cross-episode cut, because the timeline tail that follows may differ between episodes.

2. **Treat the markers as protocol delimiters with a stated precondition.** The composers and markers document that caller-supplied `baseline`/`turn` text must not contain them, and the checker is scoped to the fixed probe inputs. A marker that can appear in user data makes every cut ambiguous; the precondition is cheaper than escaping and is what keeps the cut unambiguous.

3. **Scan the body positionally; never search the raw text globally.** A serialized body holds the marker escaped (`\n` becomes `\\n`), may repeat identical text in the system message, and may hold a literal backslash run that only looks like a newline escape. The scanner therefore walks the top-level object to the actual first `user` message, takes that message's text spans, matches the JSON-escaped needle inside them, and rejects a match whose preceding backslashes are odd (`\\n` is text, `\n` is a newline). That position-aware serialized-body cut is the one production uses; a literal byte search over the raw JSON is not a substitute, because the escaped marker it would look for does not occur literally in a real body.

4. **Judge shape before comparing bytes, and keep recorder truncation apart from invalid JSON.** Gate every judged body as a JSON object with a `messages` array and a `tools` array when the field is present. On the pinned stage-1 runtime an empty tool surface is represented by an omitted `tools` field, so omission normalizes to the empty roster; a present non-array or non-empty table is a refusal. Invalid JSON, a non-object, a missing `messages` field, or a duplicate top-level `messages` key is one `request-shape` finding, never an exception and never a fallback to string comparison. That finding is the whole judgment for a malformed body: while any judged body fails shape, the first-step, prefix and system comparisons are not run, because comparing the bytes of a request that is not a chat-completions body at all would only restate its unparsability. A body the recorder itself cut at its byte limit is `request-truncated` instead: it never reaches the shape gate or any comparison, since a cropped body can only fail as malformed, but it stays in the JSONL and in the `COUNT` line so the count gate still sees the episode it belonged to. Duplicate `messages` is refused rather than reconciled: the positional scanner enters the first field while `JSON.parse` keeps the last, so the two paths would otherwise judge different arrays.

5. **Gate exact main-loop counts, and keep the auxiliary evidence visible.** Define the expected main-loop request count per surface — two prompt turns for the SDK episode, one per headless one-shot — and fail the episode when its main-loop count differs, wherever the missing or extra request appeared. Distinguish an episode with zero recorded requests (the mock was never reached) from one that recorded only auxiliary requests (no main-loop candidate). Retain every request in the JSONL and in the per-episode `COUNT` line so the count gate stays auditable.

6. **Classify only the known auxiliary shape, and fail closed on everything else.** dsh's headless profile enables `session-title-llm`, so a wake sends a title request that is not part of the episode's history. Recognize it by the pinned title system prompt prefix alone; keep it counted and out of judging. Any other shape stays a main-loop candidate, so an unknown auxiliary request shows up as an inexact count instead of silently shrinking the episode. A re-pin that changes the title prompt must fail the probe, not pass it.

7. **Count only the checks a surface can actually exercise.** A one-request episode has no later request, so it cannot own a within-episode prefix check; comparing a body with itself is not cross-episode evidence. Assign ownership per surface (SDK: shape, first-step order, within-episode prefix; headless: shape, first-step order, cross-episode prefix, system-prompt constancy), record which checks ran, and let the probe pass only when every implemented check ran and both count lists are empty. A test that reports a check it did not run is worse than a missing one.

8. **Track the model final signal per prompt turn.** A latch shared across an episode's prompts lets a later turn's final signal cover an earlier turn that withheld one. Build one outcome record per prompt turn, judge the first turn before sending the next, and fail the turn that lacked the signal.

9. **Put the pure selection and judgment logic beside the procedure, not inside it.** Phase 0 is a top-level operator procedure (environment gate, lock, signal handlers, report), so importing it in a unit test would execute it. Keep the procedure as the only runtime caller and move classification, selection, count gating and per-surface judgment into a pure module the tests can import; the seams the tests need are then deterministic without a fake SDK client.

10. **Prove the committed head, not the working tree.** Phase 0 is operator-run and CI never runs it, so its evidence is the only proof of what ships. Record the run against a clean checkout at the commit under acceptance, and compare the evidence timestamp with the commit time: evidence written before the commit proves some earlier tree. When that ordering fails, re-run at the head into a new directory and keep the superseded one rather than overwriting it.

11. **Separate runtime infrastructure from the model-visible tool roster.** The pinned runtime needs `tool-registry-native` to start a turn, even when no tool may be exposed. Keep that row enabled, assert it in the profile contract, and close the named `jobs`, `agent-team` and `user-questions` rows plus every other `tool-*` row. Prove the product boundary on the wire: omitted `tools` and `tools: []` are the empty roster; any non-empty table stops the run. A row-name guess is not evidence, and closing the registry to make the roster look empty breaks the carrier.

12. **Record usage as observed evidence, never as a routing or seal input.** Capture each reported count with its value, sentinel match, event type and prompt-turn ordinal, including `totalTokens` when the runtime reports it. On the pinned mock, uncached `inputTokens` is the prompt count minus the cache-read count; a clamped zero is a translation failure, not an absent field. Cache counters may explain a later measurement, but no route, outcome, retry, readiness or episode bound may read them.

13. **Test the production verdict, not only its helper.** A regression that calls a parser or stop-builder can stay green after the procedure stops recording the stop. Put the complete test-8 decision in a shared function used by the procedure, drive an otherwise layout-valid populated request through it, and assert the report-level result: `go: false` with the exact request stop. The regression must fail when the shared stop recording is removed. Pin evidence must also require completed turn ends, because a request body exists before its outcome is known.

## Why This Matters

Each gate closes a silent pass. Global text search would report a stable prefix on a body whose marker appears in a later field or as escaped text; a shrunken episode would report every remaining request as stable because the awkward one was filtered out; a shared final-signal latch would let one good turn cover a broken one; and untouched evidence would let a review approve a layout that no committed build ever produced. The probe's value is that it fails loudly on the pinned version and records what it saw, which is exactly the evidence a re-pin needs to invalidate.

The distinction between recorded and measured matters too. These checks establish that the factory-authored prefix is byte-identical across the judged requests. They do not establish a cache hit share, they do not prove an episode runtime exists, and they carry no bound or threshold. Keeping that boundary in the document prevents later work from citing the probe as proof of a behavior it never exercised.

The same boundary applies to the tool surface and usage stream. A mounted registry is infrastructure, not a product tool; an omitted `tools` field is the pinned runtime's empty-roster representation, not missing evidence. Usage counts are observations with provenance, not inputs to routing or episode policy. Treating either as a proxy for the other produces a carrier that cannot start or a cache policy that obeys the counters it was meant only to record.

## When to Apply

- A prefix cache or any byte-prefix reuse is part of the design, and request ordering is the mechanism.
- A pinned third-party runtime owns serialization, so the order can only be observed on the wire.
- The evidence can only be produced by an operator-run procedure that CI does not execute.
- Bodies are judged by scripts, and the same text can occur escaped, repeated across fields, or under a duplicate key.
- A probe reports per-surface checks whose applicability differs (one-shot versus multi-turn carriers).

## Examples

### Before

```ts
// Wrong: the marker is JSON-escaped in the body, and the same text may appear in an earlier field.
const cut = body.indexOf(BASELINE_END);

// Wrong: an unrecognized request is dropped, so the episode silently shrinks and still "passes".
const main = requests.filter((request) => request.episode === episode && !known(request));
```

### After

```ts
// Positional cut: walk to the first user message, match the escaped needle, reject literal backslash runs.
const needle = JSON.stringify(marker).slice(1, -1);
for (const span of firstUserTextSpans(body)) {
  const end = escapedMarkerEnd(body.slice(span.start, span.end), needle);
  if (end >= 0) return body.slice(0, span.start + end);
}
return null;
```

```ts
// Exact counts, with zero-request and auxiliary-only episodes kept apart.
const noRequest = counts.filter(([, , , recorded]) => recorded === 0).map(([episode]) => episode);
const mainCount = counts
  .filter(([, count, expected, recorded]) => recorded > 0 && count !== expected)
  .map(([episode]) => episode);
```

## Edit history

| Time (ISO-8601) | Seat | Model | Iteration | Scope |
| --- | --- | --- | --- | --- |
| 2026-12-03T14:58:26Z | writing-specialist | unknown | standalone / 14-foreman-cache-stable-episodes | initial capture of the request-layout probe mechanism, its fail-closed gates and its evidence discipline (observed attribution time; the exact edit time was not observed) |
| 2026-12-05T18:04:48Z | project-manager | stepfun-cn/step-5 | iter-7 / 21-foreman-sdk-profile-and-wire | stage-1 registry infrastructure vs model-visible roster, omitted-tools normalization, usage value/event/turn evidence and production-verdict regression discipline |
| 2026-12-05T18:18:38Z | fullstack-dev | ollama-cloud/deepseek-v4.1-flash:1017 | iter-7 / 21-foreman-sdk-profile-and-wire | PR #26 review fix — name the full stage-1 closure set (`jobs`, `agent-team`, `user-questions`, every other `tool-*` row) |
