# Tracked design baseline — Foreman conversation (r2)

This directory holds the tracked, redacted r2 design baseline for the lightweight Foreman
conversation panel, the generator that derives its machine-readable fixture, and the generated
fixture itself.

- Baseline: `foreman-conversation.html` — approved prototype r2, chrome removed, units marked.
- Generator: `fixture.ts` — `--write` regenerates the fixture; `--check` byte-compares it.
- Fixture: `foreman-conversation.fixture.json` — written by the generator only, never by hand.

The authority direction is one-way: `baseline → fixture → DESIGN.md`. Edit the baseline, rerun the
generator, then bring the design contract in line. The retained prototype under `.mstar/` remains
design history only; it is gitignored and is not a repository baseline.

## Baseline shape

- Every compared element carries a `data-unit` attribute; every JavaScript-built unit is declared as
  a `<template data-unit="…">` element and the script clones templates instead of building nodes.
  Each template's rendered root repeats the same `data-unit`, so a clone matches the rewritten
  `[data-unit=…]` selectors; the generator counts the template once, not the repeated marker. The
  comparator reads the first element inside every product template (skipping any leading comment,
  which the runtime clone also ignores), requiring the cloned root to repeat the marker and keep the
  baseline's tag.
- CSS selectors address units by attribute (`[data-unit="bubble"]`); the rule a declaration belongs
  to is the last `data-unit` in its selector. Declarations that belong to no unit — the universal
  box sizing, the `body` font and colours, `:focus-visible` and the keyframes — are recorded in the
  fixture's `globals` map, so editing them drifts `design:check` too. The comparator additionally
  requires the `body`'s inherited `color` and `font` from that map on each product host, because the
  overlay is not inside the baseline body.
- Static controls carry `data-copy` attributes, so their copy is read from the markup, not typed into
  the generator. The comparator matches each marked control's accessible value to the fixture's
  `controls` copy, requires `lang="en"` on it, and ties the composer placeholder to the composer-label
  copy. It also requires that copy from the composer's own `lang="en"` textarea and from the `<label
  for="…">` that actually names it, so a dropped language tag or a broken association fails.
- A declaration reaches a product host only from its resting rule: the host ID alone or with its
  `data-unit` attribute, outside any `@media` block. The `body` globals and the panel's custom
  properties are checked under that rule, so moving either into `[hidden]`, a class, a pseudo-class
  or an at-rule fails even though the value still exists on a rule. Conditional declarations are
  compared symmetrically: every declaration the implementation places under an at-rule must also
  exist in the baseline for the same unit, property and condition, so a conflicting narrow-window
  override fails even while the unconditional declaration stays correct. Both directions build the
  key from the same structured halves: the at-rule context is consumed token by token — including a
  function-form prelude such as `selector(...)` — to the end of its balanced parentheses whatever the
  whitespace around it, with parentheses inside quoted strings and backslash escapes consumed
  before a quote or parenthesis is read, and compared verbatim, while only the selector is
  normalized, so `.thinking-dots>i` and `.thinking-dots > i` compare equal and
  `@scope (body#conversation)` never equals `@scope (body)` or `@scope  (body)`.
- The document follows an XHTML subset: double-quoted attributes only, every element explicitly
  closed, and no literal `<` or `>` in text or attribute values outside `script` and `style`. The
  generator refuses markup outside that subset.
- The eleven-state matrix is a `<script type="application/json" id="state-matrix">` block entered
  from the iteration spec's State contract. It is the authority for the states; the generator
  cross-checks every status key against the `COPY` object.
- The `COPY` object is the `<script type="application/json" id="copy">` block, carried from the
  prototype without a wording change.

## Redaction record

The approved r2 prototype is not committable as-is because it is a working prototype page, not a
repository baseline. The following material was removed or replaced before tracking. No rendered
value, copy string or selector intent changed.

| Removed or replaced | Reason |
|---|---|
| `.proto-bar` header, its state buttons (`data-state`), the `settlement` selector, the `reset-proto` button and the `proto-meta` line | Prototype controls, not product UI |
| `.stage` backdrop and `.fake-window` mock desktop | Prototype presentation context, not product UI |
| `details#design-notes` and its notes body | Prototype design notes, not product UI |
| Literal `Blueberry Factory` in the panel heading | Replaced by the literal token `{factory_display_name}`; no real factory name is committed |
| Imperative scenario builder (`runScenario`, `freezeSend`, timers, sample draft and reply rotation) | Prototype-only simulation; the tracked baseline keeps a small rendering script |
| `data-state`-driven `aria-pressed` state bar | Removed with the prototype chrome |

Marking changes (additive):

- `data-unit` on the sixteen static units and as a `<template>` for the seven JavaScript-built units;
- `data-copy` on the six static controls (`open`, `close`, `composerLabel`, `send`, `retry`, `newReply`);
- CSS selectors rewritten to address units by attribute, with prototype-chrome rules removed;
- `hidden` attributes written as `hidden="hidden"` and every element explicitly closed to satisfy the
  XHTML subset;
- the `COPY` object and the state matrix carried as JSON script blocks.

Nothing under this directory is ignored by Git: the baseline and the fixture are tracked files.

## Regenerating

From the repository root:

```
pnpm --filter @mstar-factory/desktop design:write
pnpm --filter @mstar-factory/desktop design:check
```

`design:check` exits 1 on drift and on a missing baseline or fixture. A missing baseline reports the
owed counts read from the tracked fixture; with neither file it reports `owed: unknown`.

It also runs the strict comparator, `node design/parity.ts --check`, which compares the tracked
fixture with `apps/desktop/index.html` and `DESIGN.dark.md` in three layers — structure (units,
parent, ordered children and product roots, tag, cloned template roots, static control copy and
English tags), appearance (declarations in their resting host scope, conditional declarations matched
to the baseline under the same condition, tokens and inherited `body` color/font
required on the unconditional host, breakpoints and every complete media condition, document
colors) and behaviour (the eleven state rows and the lost variant) — and exits 1 on
any difference. Every run prints the counts it compared; a difference that the comparison itself
produced is recorded below as a phantom, never skipped silently.

## Decision record

One block per seed row of the iteration spec's "Known baseline–spec differences" table. Decisions
are recorded here because this README is the baseline's own contract record.

### Opener control

```
unit:            launcher
baseline:        an "Open conversation" launcher button
implementation:  the first-slice panel renders the same launcher outside the panel
class:           decision
reason:          the spec was silent on the opener's copy; approved as "Open conversation" (compass
                 D16). The control table now lists it. Rejected: an icon-only opener, which would
                 lose the accessible name the baseline establishes.
```

### Retry label while reconnecting

```
unit:            retry
baseline:        the button text becomes "Reconnecting…" while connecting
implementation:  the label stays "Retry connection" and the control is disabled while connecting
class:           decision
reason:          the copy SSOT is the spec (compass D11), whose control table says the label never
                 changes. The state copy "Reconnecting to the conversation…" carries the transition.
                 Rejected: a changing control label, which would duplicate state in two places.
```

### Retry visible on an unknown settlement

```
unit:            retry
baseline:        visible
implementation:  visible (enabled) while a send's settlement is unknown and no attempt is in flight
class:           decision
reason:          the spec said "only in stale and unavailable", yet reconciliation needs the control
                 to be reachable. Approved as visible (compass D17); the control table now says so.
                 Rejected: hiding it and relying on an automatic retry, which the spec forbids.
```

### Document language

```
unit:            document
baseline:        an lang="en" document
implementation:  English fragments carry lang="en" inside the existing zh-CN desktop document
class:           phantom
reason:          the localized-document phantom class: the unit and its placement are identical, so
                 compare role and placement, not the document language.
```

### Result cards

```
unit:            card-summary, card-digest
baseline:        two fixture-only card units
implementation:  fixture-only design units; the first slice renders plain text and claims no live
                 structured result
class:           decision
reason:          r2 confirmation 4. The units are counted as fixture-only and their absence from the
                 first-slice render is never a defect. Rejected: implementing live cards, which would
                 require a tool/query surface the first slice deliberately omits.
```

### Escape closes the panel

```
unit:            panel
baseline:        Escape closes the panel
implementation:  Escape closes the panel
class:           decision
reason:          the spec is silent; the baseline behaviour stands. Closing returns focus to the
                 opener, as the baseline already does. Rejected: a modal that traps Escape, which
                 would contradict aria-modal="false".
```

### List accessible name and composer description

```
unit:            messages, input
baseline:        the list is named "Conversation"; the composer is described by the status region
implementation:  same names and relationships
class:           decision
reason:          the spec is silent on both; the baseline behaviour stands. Rejected: dropping the
                 list name, which would leave an ordered list unnamed for assistive technology.
```

### Thinking indicator

```
unit:            thinking
baseline:        three dots loop at 1.2s under prefers-reduced-motion: no-preference
implementation:  the loop stays; the static text remains sufficient when reduced motion removes it
class:           decision
reason:          the spec asks that reduced motion be respected and that the static text remain
                 sufficient. This is a recorded override of the design contract's no-looping rule:
                 the loop is confined to a transient pending indicator, never decorative, and the
                 no-preference media query removes it under reduced motion. Rejected: a static
                 indicator only, which loses the baseline's approved pending affordance.
```

### Prototype chrome

```
unit:            prototype chrome
baseline:        the state bar, the design notes and the stage backdrop
implementation:  removed
class:           none (redaction)
reason:          not product UI. The removals are listed in the redaction record above; the state
                 matrix moved into the tracked JSON block so no comparison unit was lost.
```

### Composer elevation

```
unit:            composer
baseline:        a 1px border, no box-shadow
implementation:  the same border; the composer is separated by tone, not elevation
class:           decision
reason:          the plan named a composer shadow, but the baseline is silent on composer
                 elevation. No shadow is invented; the border is the only separation from the
                 panel. Rejected: adding a shadow the prototype never had.
```

### Single width breakpoint

```
unit:            panel
baseline:        one width breakpoint, max-width 560px, plus prefers-reduced-motion: no-preference
implementation:  the same one width breakpoint
class:           decision (PM-approved scoped exception)
reason:          the panel is a fixed-width overlay on the existing console; a second responsive
                 width breakpoint would be invented. The PM approved on 2026-12-06 (P23 Task 1 fix
                 round) this single width breakpoint as an explicit scoped exception to the
                 mstar-design-md Level 1 "at least 2 responsive breakpoints" item; the achieved
                 level is MVP (Level 1) with that one exception, recorded in DESIGN.md. Rejected:
                 a fluid panel with an extra breakpoint.
```

### Panel and launcher host placement

```
unit:            panel, launcher
baseline:        position: relative, inside a standalone page whose body centres the panel
implementation:  position: fixed with inset: 0 and margin: auto, overlaying the console
class:           phantom
reason:          the host-placement phantom class. The baseline is a standalone page and its body
                 supplies the centring; the implementation embeds the same units in the desktop
                 console as an overlay (spec: opening never replaces the underlying console
                 context). The comparison reads unit-local declarations, so host placement on the
                 two top-level units is the host document's concern; their own box values still
                 compare. Rejected: changing the panel to relative flow, which would place it in
                 the console's scroll instead of overlaying it.
```

### Launcher hover

```
unit:            launcher
baseline:        background #1d1f24 on hover
implementation:  no hover background before the fix; the rule now declares #1d1f24
class:           defect
reason:          the baseline states the value explicitly and the implementation differed, so
                 apps/desktop/index.html gained the hover rule. Rejected: dropping the hover from
                 the baseline, which would answer a stated value by editing the authority.
```

### HTML boolean attributes

```
unit:            document
baseline:        hidden="hidden" and disabled="disabled", the XHTML subset the fixture reader needs
implementation:  bare hidden and disabled attributes, ordinary HTML
class:           phantom
reason:          the document-language phantom class: the units, their state and their placement are
                 identical; only the attribute spelling differs. The comparator quotes a bare
                 boolean attribute before it reads the implementation's unit declarations.
                 Rejected: rewriting the application's HTML to the baseline's subset for a check.
```

### Inherited document typography

```
unit:            document
baseline:        the body supplies color and font to the panel and the launcher by inheritance
implementation:  each product host declares the inherited color and font family itself
class:           decision
reason:          the overlay is not inside the baseline body, so inheritance must be re-established at
                 each product root; the comparator enforces body|color and body|font from the
                 fixture's globals map, and the launcher names the family while keeping the size and
                 weight its own baseline rule sets. The body's layout, background and padding stay
                 host-document concerns and are not compared. Rejected: styling the console body,
                 which would restyle the whole application.
```
