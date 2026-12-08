# ADR: Pipeline modeling: a three-value enum plus orthogonal switches

Status: proposed — the charter type is built: a three-value `pipeline` enum, the orthogonal switches (`require_prototype` and the inert `mindcore_review` default to `false`, while `verify_profile` is required as `"fast" | "full"`), the `spec-refactor` preset that parsing refuses as a `pipeline` value, the inert `mindcore_review` field and a deterministic validator that refuses quick-fix with a required prototype; not built are the charter builder that expands the `spec-refactor` name, any schema-version field, and the validator's place on the landing path — a landed cell's charter file is still the text the caller supplied, so no exit code decides acceptance yet; the premise that the TypeScript binding has no path to its review input is reversed by `proposed/architecture/2026-12-08-mindcore-delivery-as-an-nshm.md`, so the field's landing no longer waits on that binding.
Date: 2026-12-01
Depends on: proposed/architecture/2026-12-08-mindcore-delivery-as-an-nshm.md (what `mindcore_review` can read, and when)

## Problem

`pipeline` is a four-value enum — `quick-fix`, `standard-feature`, `spec-refactor`, `compete-and-pick` — yet the charter already carries `require_prototype` and `verify_profile`, which encode the same degrees of freedom. `spec-refactor` is assigned to no Phase, and its distinguishing step, "Mindcore L1 architecture review", assumes a Mindcore view that does not exist as the PRD imagines it: in Mindcore "L0–L3" are read layers of a Knowledge node — navigation card, outline, exact leaf content, separate history (Mindcore ADR `2026-11-27-layered-knowledge-retrieval.md:22-28`) — not classes of spec, the layered-read stage is proposed (`2026-11-27-full-lifecycle-delivery-and-evaluation.md`, S6), and the nshm contract's Mind surface exports no layered read either (`proposed/architecture/2026-12-08-mindcore-delivery-as-an-nshm.md`), so the review input the PRD assumes is still unreachable. The PRD states a review input as if the dependency provided the mechanism.

Every new combination therefore means a new enum value with a hard-coded flow, or an enum value that lies about its fields. A future contributor adding a line confronts this before touching the charter schema.

## Proposal

`pipeline` becomes a three-value enum, `quick-fix | standard-feature | compete-and-pick`, and the two degrees of freedom it used to hide become orthogonal switches on the charter: `require_prototype: boolean` and `verify_profile` with its existing value set.

`spec-refactor` is folded, not removed: it is not an enum member but the preset `standard-feature` + `require_prototype: true` + `verify_profile: "full"`. The charter builder expands the preset; the schema never sees `spec-refactor` as a `pipeline` value.

The charter schema allows a `mindcore_review` field. It is inert: optional, validated, defaulted to `false`, and read by no code path until the Mindcore read layer in `proposed/architecture/2026-12-08-mindcore-delivery-as-an-nshm.md` lands. The field exists now so that landing does not force a second schema-version bump.

## Alternatives considered

- **Keep the four-value enum.** One hard-coded flow per line; every new combination is a schema change; `spec-refactor` still has no Phase and still names a review input that does not exist.
- **No enum at all — switches only.** Loses the named line the owner picks in the hotline and on the charter, and `compete-and-pick` is not a switch combination: it changes the cell topology (several prototype cells racing), not whether a prototype or a verification profile is required.
- **Drop `spec-refactor` entirely.** Its one real difference — a full verification profile on a feature that needs a prototype — is expressible with the switches, but the owner still names it as a line; the preset keeps the name without an enum value.

## Acceptance criteria

- `WorkOrderCharter.schema_version` bumps once with the three-value enum; `require_prototype` defaults to `false`.
- A charter with `require_prototype: true` and `pipeline: "quick-fix"` is rejected at validation, not silently resolved.
- `spec-refactor` is not accepted as a `pipeline` value; the preset is expanded by the charter builder before validation.
- `mindcore_review` is optional, defaults to `false`, and a repository scan finds no reader of it outside schema validation and the charter dump.
- Discipline: the charter is validated by the factory's deterministic charter validator at creation and the validator's exit code decides acceptance — never an agent's relay of whether the charter "looks right".

## Risks

- **`mindcore_review` depends on a Mindcore read layer that is proposed and not yet delivered.** The field must stay inert until the nshm's read surface lands; the no-reader scan in the acceptance criteria is what stops an early wiring.
- **The schema bump breaks any existing charter.** None exists before Phase 0 ships, so the break is free now and would not be later — which is why the inert field is added in the same bump.
