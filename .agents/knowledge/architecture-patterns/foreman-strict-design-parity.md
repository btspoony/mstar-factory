---
module: apps/desktop/design/parity.ts
date: 2026-12-06
problem_type: architecture_pattern
category: architecture-patterns
severity: high
applies_when:
  - a tracked design baseline is enforced by a static comparator
  - CSS selectors and at-rule conditions are flattened into string keys
  - forward and reverse parity checks must agree
  - a green check must prove nonzero coverage
plan_id: 23-foreman-conversation-ui
tags:
  - design-parity
  - css
  - at-rule
  - selector-normalization
  - ci
related_components:
  - apps/desktop/design/fixture.ts
  - apps/desktop/design/parity.ts
  - apps/desktop/design/foreman-conversation.html
  - .github/workflows/ci.yml
---

# Keep design-parity keys structured and comparisons symmetric

## Context

The Foreman conversation baseline is a tracked, redacted HTML file. A generator derives a fixture, and a strict comparator checks the implementation's structure, appearance and behaviour before CI passes. The comparator flattens CSS into declaration keys because the fixture stores conditional declarations as strings.

Flattening is safe only when the boundary between at-rule condition and selector remains explicit. A condition such as `@scope (body#conversation)` is not selector text. Normalizing the whole prefix as a selector removes `#conversation`, making a scoped rule compare equal to an unscoped one. The same class of bug appears with extra whitespace, function-form preludes such as `selector(...)`, quoted parentheses and backslash escapes.

The reverse check creates a second risk: if implementation keys are normalized but baseline keys are not, equivalent selectors produce false differences. If only expected baseline declarations are checked, a correct base value plus a conflicting media override passes unnoticed.

## Guidance

1. **Carry condition and selector as separate values.** Build keys from structured parts. Preserve condition text; normalize only the selector segment.
2. **Use one key function in both directions.** Forward fixture lookup, reverse baseline-conditional membership and implementation collection must call the same normalizer.
3. **Scan at-rule preludes lexically.** Consume `@name`, balanced parentheses, function-form tokens such as `selector(...)`, and prelude words independently of whitespace. Ignore parentheses inside quoted strings and consume backslash escapes before classifying quotes or parentheses.
4. **Compare conditional declarations symmetrically.** An implementation conditional declaration absent from the baseline is a difference even when its unconditional declaration is correct.
5. **Validate selector scope, not just ID presence.** A descendant unit must be selected under the host ancestor; compounding the host ID onto the descendant is a different rule. Host globals and tokens must be available on the unconditional resting host, not only under `:hover`, `[hidden]`, `@media` or `@supports`.
6. **Keep counts nonzero and failures explicit.** Every successful layer reports how many units, declarations, tokens, breakpoints, globals, states and rules it compared. A missing baseline reports the owed counts; an empty probe is not a pass.
7. **Test the counterexample, not the serializer.** Regressions should mutate one semantic fact—scope root, condition, token availability, control copy or cloned marker—and assert the comparator fails. Equivalent whitespace or selector spelling should remain accepted.

## Why This Matters

A comparator is a gate, not documentation. When it normalizes away scope or ignores extra conditional declarations, it reports zero differences for CSS that does not implement the baseline. When it normalizes only one side, it blocks valid implementations. Both failures are invisible in the shipped input and appear only under mutation.

Structured keys and symmetric comparison make the gate's contract local: condition bytes stay meaningful, selector equivalence is deliberate, and every extra conditional override must be justified by the baseline.

## When to Apply

- A fixture stores CSS or markup facts as flattened strings.
- A comparator supports conditional rules, host scoping or selector equivalence.
- A strict check must run in CI without a browser.
- A baseline is promoted from a prototype or design export.

## Examples

### Wrong key

```ts
// The condition is normalized as if it were selector text.
`${normalizeSelector("@scope (body#conversation) .thinking-dots>i")}|animation`
// "@scope (body) .thinking-dots > i|animation"
```

### Right key

```ts
declarationKey(
  "@scope (body#conversation)",
  ".thinking-dots>i",
  "animation",
);
// condition bytes preserved; only selector spacing/combinators normalize
```

## Edit history

| Time (ISO-8601) | Seat | Model | Iteration | Scope |
| --- | --- | --- | --- | --- |
| 2026-12-06T12:10:23+08:00 | project-manager | stepfun-cn/step-5 | iter-7 / 23-foreman-conversation-ui | initial capture of structured, symmetric design-parity comparison |
