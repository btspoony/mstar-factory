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

const projectedEntry = (sequence: number, role: string, text: string) => ({
  sequence,
  occurredAt: AT,
  role,
  text,
});

describe("foreman conversation projection", () => {
  it("maps a human row and the reply of that turn to human and foreman", () => {
    expect(projectConversation([entry(1, "human", "hello there", TURN)])).toEqual({
      ok: true,
      entries: [projectedEntry(1, "human", "hello there")],
    });
    expect(
      projectConversation([
        entry(1, "human", "hello", TURN),
        entry(2, "reply", "hi back", TURN),
      ]),
    ).toEqual({
      ok: true,
      entries: [
        projectedEntry(1, "human", "hello"),
        projectedEntry(2, "foreman", "hi back"),
      ],
    });
  });

  it("maps an aborted-turn outcome to turn-failed and refuses an orphan aborted outcome", () => {
    expect(
      projectConversation([
        entry(1, "human", "hello", TURN),
        entry(2, "outcome", OUTCOME_TURN_ABORTED, TURN),
      ]),
    ).toEqual({
      ok: true,
      entries: [
        projectedEntry(1, "human", "hello"),
        // The panel owns the failure copy; the entry carries no stored text.
        projectedEntry(2, "turn-failed", ""),
      ],
    });

    expect(projectConversation([entry(2, "outcome", OUTCOME_TURN_ABORTED, TURN)])).toEqual({
      ok: false,
      reason: "malformed-store",
      sequence: 2,
    });

    const ascending = projectConversation([
      entry(5, "human", "first", TURN),
      entry(6, "reply", "second", TURN),
      entry(7, "outcome", OUTCOME_TURN_ABORTED, TURN),
    ]);
    expect(ascending.ok).toBe(true);
    if (ascending.ok) {
      expect(ascending.entries.map((projectedEntry) => projectedEntry.sequence)).toEqual([5, 6, 7]);
    }
  });

  it("skips event rows, wake replies and wake outcomes, and rotation outcomes", () => {
    expect(
      projectConversation([
        entry(1, "event", EVENT_TEXT),
        entry(2, "human", "hello", TURN),
      ]),
    ).toEqual({ ok: true, entries: [projectedEntry(2, "human", "hello")] });
    expect(
      projectConversation([
        entry(1, "reply", "wake reply"),
        entry(2, "outcome", OUTCOME_SEALED),
      ]),
    ).toEqual({ ok: true, entries: [] });
    expect(
      projectConversation([
        entry(1, "outcome", OUTCOME_ROTATED["idle-bound"]),
        entry(2, "outcome", OUTCOME_ROTATED["drain"]),
      ]),
    ).toEqual({ ok: true, entries: [] });
  });

  it("refuses an outcome outside the allow-list, a credential-shaped human text, and a non-instant timestamp", () => {
    expect(projectConversation([entry(3, "outcome", "something else")])).toEqual({
      ok: false,
      reason: "malformed-store",
      sequence: 3,
    });

    const sentinel = `sk-${"a".repeat(20)}`;
    expect(projectConversation([entry(1, "human", `credential ${sentinel}`, TURN)])).toEqual({
      ok: false,
      reason: "malformed-store",
      sequence: 1,
    });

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

});
