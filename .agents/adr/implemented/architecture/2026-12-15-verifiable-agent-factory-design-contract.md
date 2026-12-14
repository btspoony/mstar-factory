# ADR: Verify the Factory's UX rules from one machine-readable contract

Status: implemented — `design-system/ux-contract.json` is the single machine-readable source for the UX semantics, checked by a dependency-free Node validator, its tests and CI; the record fixes why this source and this gate were chosen over prose or a rendered audit.
Date: 2026-12-15
Scope: How the UX principles of the [Agent Factory UX record](2026-12-15-agent-factory-ux-principles.md) are declared and checked. It covers the contract file, its validator, its tests and the CI step. It does not move visual tokens, change any shipped appearance, or introduce a runtime.
Depends on: [Agent Factory UX principles](2026-12-15-agent-factory-ux-principles.md) for what is enforced; [Factory Soft design language](2026-12-13-factory-soft-design-language.md) for the pinned source.
Source: [designme-dev @ 4af23ba27e97c8df09dd8acde2e8dd5f71e11771](https://github.com/bydesignme/designme-dev/tree/4af23ba27e97c8df09dd8acde2e8dd5f71e11771), the same pin the design-language record uses; the contract names it as its source and copies no unverified version fact from the live site.
Contract: [design-system/ux-contract.json](../../../../design-system/ux-contract.json) · Validator: [design-system/validate-ux-contract.mjs](../../../../design-system/validate-ux-contract.mjs) · Tests: [design-system/ux-contract.test.mjs](../../../../design-system/ux-contract.test.mjs)
Research input: the dated motion and UX study under the harness research directory (`.mstar/projects/_default/ux-research/2026-12-15-motion-ux-agent-software-factory.md`, untracked by design); this record keeps its conclusions.

## Problem

The UX principles — stable identity, event-backed progress, real elapsed time, explicit approval, no grant UI without grant authority, complete reduced-motion state, no demo defaults — were true statements with no owner and no check. A principle that lives only in prose fails in a predictable way: the next adapted upstream demo arrives with a preselected scope, a step-count ETA or an interpolated cost total, the reviewer does not recall the rule, and the forbidden default ships.

The desktop already has two working checks to learn from: `DESIGN.md` / `DESIGN.dark.md` frontmatter is the visual token source, and `apps/desktop/src/design-contract.ts` fails closed when the runtime theme drifts from it. That mechanism covers color, type, spacing and radius. It covers nothing about what a surface is allowed to claim.

Three properties were missing at once: one authoritative place where the UX vocabulary and limits are declared, a check that runs in seconds on that declaration alone, and a failure mode strict enough that a new forbidden default cannot pass by being ignored.

## Decision

**One JSON file is the single machine-readable source of UX semantics, and a strict Node validator with tests enforces it in CI.** The pieces and their division of authority:

| Concern | Authority | Role |
| --- | --- | --- |
| Visual tokens (color, type, spacing, radius) | `DESIGN.md` / `DESIGN.dark.md` frontmatter | Token source of record; checked against the runtime theme by the desktop design contract |
| Motion policy and UX limits | `DESIGN.md` body and `design-system/ux-contract.json` | Prose policy plus machine-checkable semantic limits; motion has no frontmatter token |
| Runtime theme values | `apps/desktop/theme.json` | Consumption source; must match the DESIGN frontmatter |
| UX semantics — state vocabulary, progress source, approval defaults, motion limits, reduced-motion behavior, unavailability rule | `design-system/ux-contract.json` | Single machine-readable source; carries its own schema version and source pins |
| Enforcement | `design-system/validate-ux-contract.mjs` | Node built-ins only; exits non-zero on any violation; prints coverage counts |
| Regression cover | `design-system/ux-contract.test.mjs` | `node:test`; runs the validator against the real source and against mutated copies |

The validator is strict by construction. A missing or unknown field, an unknown state, a state whose fixed semantics drift, a motion value outside the approved limit, blocking or non-interruptible motion, a preselected approval or an approval without scope, and a progress source other than observed lifecycle events each fail the run. The contract declares `unavailableNotZero` and `permissions.implemented: false`; it may never declare a state, a measurement or a permission that no real source can back. The tests cover the real source, drift from it, and each of those failure shapes, so a loosened validator is itself caught.

Execution is two scripts owned by the root `package.json`: `design:ux` runs the contract tests, and `design:check` runs both the existing desktop design check and `design:ux`. The existing Design contract CI step runs `pnpm design:check`, so a contract or validator failure blocks the pull request that introduced it.

The contract keeps its motion ceiling consistent with the DESIGN body and does not duplicate color, type, spacing or radius token values. Motion is body-only in the DESIGN format, so the JSON supplies the checkable UX limits without inventing a frontmatter field. The DesignMe pin is the one the design-language record already holds; the contract records it as provenance and nothing more. No upstream component version, count or roadmap claim is copied, because those facts belong to the pinned catalog in that record and drift silently everywhere else.

### What the gate is, and what it is not

The gate is a **static semantic check of declared intent**. It reads the contract and answers: is the declared vocabulary closed and bound to its intended semantics, is every progress source a real event, is every approval unselected and scoped, is every motion value inside the limit, does reduced motion keep every state, is the unavailable-not-zero rule present. It does **not** render a control, measure a pixel, compute contrast, run a screen reader, exercise a keyboard path, or observe a running animation. A green run certifies the declaration; it never certifies a surface. Those remain per-surface checks recorded in the [desktop contract](../../../specs/architecture/factory-soft.md).

## Alternatives considered

- **Prose only — extend `DESIGN.md` with a UX rules section.** Smallest change and no new file, but `DESIGN.md` is the token source; mixing uncheckable prose rules into it gives them the appearance of the token check without its mechanism, and the forbidden defaults would return by recall. Lost on enforcement.
- **A JSON Schema file with a generic validator.** Standard and declarative, but the rules that matter are cross-field — "a progress source of `timer` is invalid", "an approval must not be preselected", "unavailable is allowed, invented is not" — and expressing them as schema keywords needs a dependency the project does not have. Lost on the no-dependency boundary and on readability of the failure messages.
- **Encode the rules as TypeScript types in the desktop app.** Catches some mistakes at compile time, but the contract would then live inside one consumer, be invisible to documentation and review, and fail only when that app is built. Lost on single-source and on CI reach.
- **A rendered or accessibility audit in CI (snapshot comparison, axe, a headless run).** Would verify real surfaces, but the native NSH shell has no browser runtime to drive, such a suite is slow and flaky relative to a declared-contract check, and it would still not define the vocabulary — only compare against an earlier picture. Lost on fit; it remains a candidate for per-surface verification, not for this contract.
- **A lint rule over component source (searching for timers, interpolated values).** Direct, but source patterns are easy to satisfy accidentally and hard to name positively; they check how something is written, not what a surface claims. Lost on precision.
- **Copy the upstream component documentation's live numbers into the contract for parity.** Convenient, but the live site and repository metadata disagree with the pinned tree and change without a release; an unverified copied fact is a second authority that drifts. Lost on the pin discipline the design-language record already sets.

## Consequences

- **Two sources with one boundary.** Visual tokens stay in the DESIGN frontmatter; motion policy stays in the DESIGN body; UX semantics and checkable motion limits live in the JSON contract. A motion-limit change updates the body and contract deliberately. The desktop contract page names this obligation.
- **A contract change is a reviewed change.** Adding a state, widening a motion limit or allowing a new progress source edits the JSON, the validator's closed sets and the tests together; the diff makes the semantic change visible in a way prose never did.
- **Maintenance cost is small but real.** The validator and tests are first-party code with no dependency to update, and they must follow the contract whenever the vocabulary grows.
- **False confidence is the main risk.** A passing `design:check` says the declared contract is well-formed and inside its limits; it says nothing about a rendered surface. The gate's name and every reference to it must keep saying "static semantic gate", and surface-level verification stays a separate obligation.
- **Scope is deliberately narrow.** No runtime reads the contract, no shipped control changes, and no UI is created for a permission or a measurement that is not wired to real authority or real data. Widening the gate to consume the contract at runtime would be a new decision.
- **The pin ages with the catalog.** The contract's provenance is valid for `4af23ba` only, as with the design-language record. A refresh is a new pin and an edit to both records, never an unpinned fetch.
