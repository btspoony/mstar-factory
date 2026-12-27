import { describe, expect, it } from "vitest";
import {
  buildCaptureExtensions,
  DEFAULT_RECALL_CONTEXT_MAX_BYTES,
  driveIngestLoop,
  filterAndRankSuperseded,
  isSupersededRecord,
  profileSubjectIdFor,
  resolveMindDirectory,
  utf8ByteLength,
  validateKnowledgeReserve,
  validateMindcoreExtensions,
  type MindcoreHandlePort,
  type MindcoreIngestStep,
  type MindcoreRoleReply,
  type MindcoreRoleRequest,
} from "./mindcore-port.ts";

describe("utf8ByteLength", () => {
  it("counts ASCII, multi-byte BMP, CJK, and emoji astral characters accurately", () => {
    expect(utf8ByteLength("")).toBe(0);
    expect(utf8ByteLength("hello")).toBe(5);
    expect(utf8ByteLength("café")).toBe(5); // c(1)+a(1)+f(1)+é(2)
    expect(utf8ByteLength("你好")).toBe(6); // 3 bytes per CJK char
    expect(utf8ByteLength("🚀")).toBe(4); // surrogate pair -> 4 UTF-8 bytes
    expect(utf8ByteLength("Aé中🚀")).toBe(10); // 1+2+3+4
  });

  it("handles unpaired surrogates as 3 bytes (U+FFFD)", () => {
    expect(utf8ByteLength("\ud800")).toBe(3);
    expect(utf8ByteLength("a\ud800b")).toBe(5);
  });
});

describe("buildCaptureExtensions and validateMindcoreExtensions", () => {
  it("builds nested extensions.mindcore.{source_id, quote_span} and preserves extra fields", () => {
    expect(DEFAULT_RECALL_CONTEXT_MAX_BYTES).toBe(16_384);
    const built = buildCaptureExtensions(
      { sourceId: "doc-1", start: 4, end: 18 },
      { custom: "value", mindcore: { tag: "c1" } },
    );
    expect(built).toEqual({
      ok: true,
      value: {
        custom: "value",
        mindcore: {
          tag: "c1",
          source_id: "doc-1",
          quote_span: { start: 4, end: 18 },
        },
      },
    });
  });

  it("rejects empty sourceId, invalid spans, non-objects, and flat dotted mindcore.* keys", () => {
    expect(buildCaptureExtensions({ sourceId: "   ", start: 0, end: 1 }).ok).toBe(false);
    expect(buildCaptureExtensions({ sourceId: "doc-1", start: -1, end: 1 }).ok).toBe(false);
    expect(buildCaptureExtensions({ sourceId: "doc-1", start: 5, end: 4 }).ok).toBe(false);
    expect(buildCaptureExtensions({ sourceId: "doc-1", start: 0.5, end: 4 }).ok).toBe(false);
    expect(buildCaptureExtensions({ sourceId: "doc-1", start: 0, end: 4 }, "bad").ok).toBe(false);
    expect(
      buildCaptureExtensions({ sourceId: "doc-1", start: 0, end: 4 }, { "mindcore.source_id": "x" })
        .ok,
    ).toBe(false);
    expect(validateMindcoreExtensions({ "mindcore.quote_span": { start: 0, end: 1 } }).ok).toBe(
      false,
    );
    expect(validateMindcoreExtensions(["not-an-object"]).ok).toBe(false);
    expect(validateMindcoreExtensions("not-an-object").ok).toBe(false);
    expect(validateMindcoreExtensions(42).ok).toBe(false);
    expect(validateMindcoreExtensions(true).ok).toBe(false);
    expect(validateMindcoreExtensions({ mindcore: "not-an-object" }).ok).toBe(false);
    expect(validateMindcoreExtensions({ mindcore: [] }).ok).toBe(false);
    expect(validateMindcoreExtensions({ mindcore: 7 }).ok).toBe(false);
    expect(validateMindcoreExtensions(null)).toEqual({ ok: true, value: undefined });
    expect(validateMindcoreExtensions(undefined)).toEqual({ ok: true, value: undefined });
  });

  it("rejects non-plain objects at top level and under extensions.mindcore with INVALID_INPUT", () => {
    class CustomExtensions {}
    const nonPlainValues: unknown[] = [
      new Date(),
      new Map(),
      new Set(),
      new RegExp("x"),
      new CustomExtensions(),
    ];
    for (const value of nonPlainValues) {
      expect(validateMindcoreExtensions(value)).toMatchObject({
        ok: false,
        code: "INVALID_INPUT",
      });
      expect(validateMindcoreExtensions({ mindcore: value })).toMatchObject({
        ok: false,
        code: "INVALID_INPUT",
      });
    }
    expect(validateMindcoreExtensions({ custom: "value" }).ok).toBe(true);
  });
});

describe("validateKnowledgeReserve", () => {
  it("accepts undefined, 0, -0 (normalized to +0), and positive integers for knowledgeReserve", () => {
    expect(validateKnowledgeReserve(undefined)).toEqual({ ok: true, value: undefined });
    expect(validateKnowledgeReserve(0)).toEqual({ ok: true, value: 0 });
    const negZero = validateKnowledgeReserve(-0);
    expect(negZero.ok).toBe(true);
    if (negZero.ok) {
      expect(Object.is(negZero.value, 0)).toBe(true);
    }
    expect(validateKnowledgeReserve(4096)).toEqual({ ok: true, value: 4096 });
    expect(validateKnowledgeReserve(Number.MAX_SAFE_INTEGER)).toEqual({
      ok: true,
      value: Number.MAX_SAFE_INTEGER,
    });
  });

  it("rejects negative, fractional, unsafe, non-finite, and non-numeric knowledgeReserve values", () => {
    for (const bad of [
      -1,
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      "64",
      null,
    ]) {
      const result = validateKnowledgeReserve(bad);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("INVALID_INPUT");
        expect(result.message).toBe(
          "Mindcore recallContext knowledgeReserve must be a safe integer >= 0.",
        );
      }
    }
  });
});

describe("profileSubjectIdFor", () => {
  it("prefixes mindId with subj_", () => {
    expect(profileSubjectIdFor("hub")).toBe("subj_hub");
    expect(profileSubjectIdFor("factory-alpha")).toBe("subj_factory-alpha");
  });
});

describe("resolveMindDirectory", () => {
  it("resolves hub and valid factory scopes under dataDir with journal subdirectory", () => {
    const hub = resolveMindDirectory("/var/app/data/", { kind: "hub" });
    expect(hub).toEqual({
      ok: true,
      value: {
        mindDir: "/var/app/data/hub/mind",
        journalDir: "/var/app/data/hub/mind/journal",
      },
    });

    const factory = resolveMindDirectory("/var/app/data", {
      kind: "factory",
      factoryId: "repo_alpha-1.0",
    });
    expect(factory).toEqual({
      ok: true,
      value: {
        mindDir: "/var/app/data/factories/repo_alpha-1.0/mind",
        journalDir: "/var/app/data/factories/repo_alpha-1.0/mind/journal",
      },
    });
  });

  it("resolves Windows absolute dataDir paths", () => {
    const result = resolveMindDirectory("C:\\Users\\dev\\mstar\\", { kind: "hub" });
    expect(result).toEqual({
      ok: true,
      value: {
        mindDir: "C:\\Users\\dev\\mstar/hub/mind",
        journalDir: "C:\\Users\\dev\\mstar/hub/mind/journal",
      },
    });
  });

  it("rejects relative, empty, NUL, and traversal dataDir paths", () => {
    for (const badDir of ["", "   ", "relative/path", "/safe/../escape", "/safe/\0/data"]) {
      const result = resolveMindDirectory(badDir, { kind: "hub" });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("SCOPE_DENIED");
      }
    }
  });

  it("rejects factoryId escapes, slashes, NUL, double dots, and overlong ids", () => {
    for (const badId of [
      "",
      "..",
      "../hub",
      "a..b",
      "a/b",
      "a\\b",
      "a\0b",
      ".hidden",
      "-leading-dash",
      "x".repeat(65),
    ]) {
      const result = resolveMindDirectory("/var/app/data", {
        kind: "factory",
        factoryId: badId,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("SCOPE_DENIED");
      }
    }
  });
});

describe("isSupersededRecord and filterAndRankSuperseded", () => {
  it("detects superseded and tombstoned records across fields and extensions", () => {
    expect(isSupersededRecord({ status: "active" })).toBe(false);
    expect(isSupersededRecord({})).toBe(false);
    expect(isSupersededRecord({ status: "superseded" })).toBe(true);
    expect(isSupersededRecord({ status: "SUPERSEDED" })).toBe(true);
    expect(isSupersededRecord({ status: "tombstoned" })).toBe(true);
    expect(isSupersededRecord({ tombstone: false })).toBe(false);
    expect(isSupersededRecord({ tombstone: "" })).toBe(false);
    expect(isSupersededRecord({ tombstone: { at: "2026-12-25" } })).toBe(true);
    expect(isSupersededRecord({ extensions: { superseded: true } })).toBe(true);
    expect(isSupersededRecord({ extensions: { supersededBy: "rec-2" } })).toBe(true);
    expect(isSupersededRecord({ extensions: { status: "superseded" } })).toBe(true);
    expect(isSupersededRecord({ extensions: { tombstone: "deleted" } })).toBe(true);
  });

  it("filters superseded items by default and stably ranks them last when included", () => {
    const items = [
      { id: "old-1", status: "superseded" },
      { id: "active-1", status: "active" },
      { id: "tomb-1", tombstone: { reason: "retracted" } },
      { id: "active-2" },
      { id: "old-2", extensions: { superseded_by: "active-2" } },
    ];

    expect(filterAndRankSuperseded(items).map((x) => x.id)).toEqual(["active-1", "active-2"]);
    expect(
      filterAndRankSuperseded(items, { includeSuperseded: true }).map((x) => x.id),
    ).toEqual(["active-1", "active-2", "old-1", "tomb-1", "old-2"]);
  });
});

describe("driveIngestLoop", () => {
  const reviewerWithKindSchema = {
    type: "object",
    properties: {
      kind: { type: "string", enum: ["memory", "knowledge"] },
      verdict: { type: "string" },
    },
    required: ["kind", "verdict"],
    additionalProperties: false,
  };

  const reviewerWithoutKindSchema = {
    type: "object",
    properties: {
      verdict: { type: "string" },
      rationale: { type: "string" },
    },
    required: ["verdict"],
    additionalProperties: false,
  };

  function makeFakeHandle(
    steps: MindcoreIngestStep[],
  ): {
    handle: Pick<MindcoreHandlePort, "ingestStep" | "ingestAnswer">;
    answers: MindcoreRoleReply[];
  } {
    let idx = 0;
    const answers: MindcoreRoleReply[] = [];
    const handle: Pick<MindcoreHandlePort, "ingestStep" | "ingestAnswer"> = {
      async ingestStep() {
        const next = steps[idx++];
        if (!next) {
          return { ok: false, code: "INTERNAL_ERROR", message: "no more fake steps" };
        }
        return { ok: true, value: next };
      },
      async ingestAnswer(_runId, reply) {
        answers.push(reply);
        return { ok: true, value: { runId: "run-1", state: "running" } };
      },
    };
    return { handle, answers };
  }

  it("forwards both Reviewer outputSchema variants verbatim and enforces low reasoning budget", async () => {
    const seen: MindcoreRoleRequest[] = [];
    const { handle, answers } = makeFakeHandle([
      {
        kind: "request",
        request: {
          callId: "c1",
          documentId: "doc-1",
          role: "Reviewer",
          systemPrompt: "Review document",
          outputSchema: reviewerWithKindSchema,
          payload: { doc: "a" },
          reasoningBudget: "low",
          maxOutputBytes: 99_999,
        },
      },
      {
        kind: "request",
        request: {
          callId: "c2",
          role: "Reviewer",
          systemPrompt: "Review judgment",
          outputSchema: reviewerWithoutKindSchema,
          payload: { judgment: "b" },
          reasoningBudget: "low",
          maxOutputBytes: 99_999,
        },
      },
      {
        kind: "completed",
        status: {
          runId: "run-1",
          state: "completed",
          settledDocuments: 1,
          memoryRecords: 3,
          knowledgeEntries: 4,
          carrierRevision: 5,
        },
      },
    ]);

    const outcome = await driveIngestLoop(
      handle,
      "run-1",
      async (req) => {
        seen.push(req);
        return req.callId === "c1"
          ? { kind: "memory", verdict: "accept" }
          : { verdict: "accept", rationale: "grounded" };
      },
      { maxSteps: 5, maxOutputBytes: 4_096 },
    );

    expect(outcome).toEqual({
      ok: true,
      value: {
        status: {
          runId: "run-1",
          state: "completed",
          settledDocuments: 1,
          memoryRecords: 3,
          knowledgeEntries: 4,
          carrierRevision: 5,
        },
        stepsExecuted: 2,
      },
    });
    expect(seen[0]?.outputSchema).toBe(reviewerWithKindSchema);
    expect(seen[1]?.outputSchema).toBe(reviewerWithoutKindSchema);
    expect(seen.every((r) => r.reasoningBudget === "low" && r.maxOutputBytes === 4_096)).toBe(true);
    expect(answers).toHaveLength(2);
    expect(answers[0]?.documentId).toBe("doc-1");
    expect(answers[1]?.documentId).toBeUndefined();
  });

  it("rejects runner output that exceeds maxOutputBytes", async () => {
    const { handle, answers } = makeFakeHandle([
      {
        kind: "request",
        request: {
          callId: "c1",
          role: "Extractor",
          systemPrompt: "Extract",
          outputSchema: { type: "object" },
          payload: {},
          reasoningBudget: "low",
          maxOutputBytes: 64,
        },
      },
    ]);

    const result = await driveIngestLoop(
      handle,
      "run-1",
      async () => ({ text: "你".repeat(20) }), // 60 bytes + JSON wrapper > 64 bytes
      { maxSteps: 3, maxOutputBytes: 64 },
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("INVALID_INPUT");
    }
    expect(answers).toHaveLength(0);
  });

  it("returns failure cleanly when ingestStep reports failed", async () => {
    const { handle } = makeFakeHandle([
      {
        kind: "failed",
        status: { runId: "run-1", state: "failed", detail: "no journal publisher" },
        message: "no journal publisher",
      },
    ]);

    const result = await driveIngestLoop(
      handle,
      "run-1",
      async () => ({}),
      { maxSteps: 3, maxOutputBytes: 4_096 },
    );

    expect(result).toEqual({
      ok: false,
      code: "INTERNAL_ERROR",
      message: "no journal publisher",
    });
  });

  it("fails with INTERNAL_ERROR when maxSteps is exhausted", async () => {
    const { handle } = makeFakeHandle([
      {
        kind: "request",
        request: {
          callId: "c1",
          role: "Extractor",
          systemPrompt: "Extract",
          outputSchema: {},
          payload: {},
          reasoningBudget: "low",
          maxOutputBytes: 4_096,
        },
      },
      {
        kind: "request",
        request: {
          callId: "c2",
          role: "Extractor",
          systemPrompt: "Extract",
          outputSchema: {},
          payload: {},
          reasoningBudget: "low",
          maxOutputBytes: 4_096,
        },
      },
    ]);

    const result = await driveIngestLoop(
      handle,
      "run-1",
      async () => ({ ok: true }),
      { maxSteps: 1, maxOutputBytes: 4_096 },
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("INTERNAL_ERROR");
      expect(result.message).toContain("maxSteps");
    }
  });
});
