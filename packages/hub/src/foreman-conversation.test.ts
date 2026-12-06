import { describe, expect, it } from "vitest";
import { factoryId, type ArchiveEntry, type ArchiveKind } from "@mstar-factory/node";

import {
  EVENT_TEXT,
  OUTCOME_ROTATED,
  OUTCOME_SEALED,
  OUTCOME_TURN_ABORTED,
} from "./foreman-episode.js";
import { projectConversation } from "./foreman-conversation.js";

const FACTORY = factoryId("factory-1");
const AT = "2026-12-05T09:00:00.000Z";
/** The wake and ordinal a resident episode writes on its human row and its reply. */
const TURN = { wakeId: "resident:1:1", attempt: 1 } as const;

function entry(
  sequence: number,
  kind: ArchiveKind,
  text: string,
  turn: { readonly wakeId: string; readonly attempt: number } = { wakeId: "wake-1", attempt: 1 },
  occurredAt = AT,
): ArchiveEntry {
  return {
    factoryId: FACTORY,
    sequence,
    wakeId: turn.wakeId,
    attempt: turn.attempt,
    kind,
    occurredAt,
    text,
  };
}

describe("foreman conversation projection", () => {
  it("maps a human row", () => {
    expect(projectConversation([entry(1, "human", "hello there", TURN)])).toEqual({
      ok: true,
      entries: [{ sequence: 1, occurredAt: AT, role: "human", text: "hello there" }],
    });
  });

  it("maps the reply of that turn to foreman", () => {
    const projected = projectConversation([
      entry(1, "human", "hello", TURN),
      entry(2, "reply", "hi back", TURN),
    ]);

    expect(projected).toEqual({
      ok: true,
      entries: [
        { sequence: 1, occurredAt: AT, role: "human", text: "hello" },
        { sequence: 2, occurredAt: AT, role: "foreman", text: "hi back" },
      ],
    });
  });

  it("maps an aborted-turn outcome to turn-failed", () => {
    expect(
      projectConversation([
        entry(1, "human", "hello", TURN),
        entry(2, "outcome", OUTCOME_TURN_ABORTED, TURN),
      ]),
    ).toEqual({
      ok: true,
      entries: [
        { sequence: 1, occurredAt: AT, role: "human", text: "hello" },
        // The panel owns the failure copy; the entry carries no stored text.
        { sequence: 2, occurredAt: AT, role: "turn-failed", text: "" },
      ],
    });

    // An aborted outcome belongs to a human row, or the read refuses it.
    expect(projectConversation([entry(2, "outcome", OUTCOME_TURN_ABORTED, TURN)])).toEqual({
      ok: false,
      reason: "malformed-store",
      sequence: 2,
    });
  });

  it("skips event rows", () => {
    expect(
      projectConversation([
        entry(1, "event", EVENT_TEXT),
        entry(2, "human", "hello", TURN),
      ]),
    ).toEqual({
      ok: true,
      entries: [{ sequence: 2, occurredAt: AT, role: "human", text: "hello" }],
    });
  });

  it("skips wake replies and wake outcomes", () => {
    expect(
      projectConversation([
        entry(1, "reply", "wake reply"),
        entry(2, "outcome", OUTCOME_SEALED),
      ]),
    ).toEqual({ ok: true, entries: [] });
  });

  it("skips rotation outcomes", () => {
    expect(
      projectConversation([
        entry(1, "outcome", OUTCOME_ROTATED["idle-bound"]),
        entry(2, "outcome", OUTCOME_ROTATED["drain"]),
      ]),
    ).toEqual({ ok: true, entries: [] });
  });

  it("refuses an outcome outside the allow-list", () => {
    expect(projectConversation([entry(3, "outcome", "something else")])).toEqual({
      ok: false,
      reason: "malformed-store",
      sequence: 3,
    });
  });

  it("refuses a non-instant occurredAt on every projected and excluded row", () => {
    // The timeline refuses these same rows: one store cannot be malformed for one read only.
    const at = "2026-02-30T09:00:00.000Z";
    const cases = [
      [entry(1, "human", "hello", TURN, at)],
      [entry(1, "human", "hello", TURN), entry(2, "reply", "hi back", TURN, at)],
      [entry(1, "human", "hello", TURN), entry(2, "outcome", OUTCOME_TURN_ABORTED, TURN, at)],
      [entry(1, "outcome", OUTCOME_SEALED, undefined, at)],
    ];

    for (const rows of cases) {
      expect(projectConversation(rows)).toEqual({
        ok: false,
        reason: "malformed-store",
        sequence: rows[rows.length - 1]!.sequence,
      });
    }
  });

  it("refuses a credential-shaped human text", () => {
    const sentinel = `sk-${"a".repeat(20)}`;

    expect(projectConversation([entry(1, "human", `credential ${sentinel}`, TURN)])).toEqual({
      ok: false,
      reason: "malformed-store",
      sequence: 1,
    });
  });

  it("keeps ascending sequence", () => {
    const projected = projectConversation([
      entry(5, "human", "first", TURN),
      entry(6, "reply", "second", TURN),
      entry(7, "outcome", OUTCOME_TURN_ABORTED, TURN),
    ]);

    expect(projected.ok).toBe(true);
    if (!projected.ok) return;
    expect(projected.entries.map((projectedEntry) => projectedEntry.sequence)).toEqual([5, 6, 7]);
  });
});
