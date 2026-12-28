import { describe, expect, expectTypeOf, it } from "vitest";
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
  type MindcoreDeleteRecordRequest,
  type MindcoreDeleteRecordResult,
  type MindcoreHandlePort,
  type MindcoreIngestStep,
  type MindcoreKnowledgeHistoryChain,
  type MindcoreKnowledgeRetiredPage,
  type MindcoreMindFrame,
  type MindcoreResult,
  type MindcoreRoleReply,
  type MindcoreRoleRequest,
  type MindcoreUpdateRecordRequest,
  type MindcoreUpdateRecordResult,
} from "./mindcore-port.ts";

describe("utf8ByteLength", () => {
  it("counts ASCII, multi-byte BMP, CJK, emoji astral characters, and unpaired surrogates", () => {
    for (const [text, bytes] of [
      ["", 0],
      ["hello", 5],
      ["café", 5], // c(1)+a(1)+f(1)+é(2)
      ["你好", 6], // 3 bytes per CJK char
      ["🚀", 4], // surrogate pair -> 4 UTF-8 bytes
      ["Aé中🚀", 10], // 1+2+3+4
      ["\ud800", 3],
      ["a\ud800b", 5],
    ] as const) {
      expect(utf8ByteLength(text)).toBe(bytes);
    }
  });
});

describe("buildCaptureExtensions and validateMindcoreExtensions", () => {
  it("builds nested extensions.mindcore.{source_id, quote_span} and preserves extra fields", () => {
    expect(DEFAULT_RECALL_CONTEXT_MAX_BYTES).toBe(16_384);
    expect(
      buildCaptureExtensions(
        { sourceId: "doc-1", start: 4, end: 18 },
        { custom: "value", mindcore: { tag: "c1" } },
      ),
    ).toEqual({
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
    const refusedBuilds: unknown[][] = [
      [{ sourceId: "   ", start: 0, end: 1 }],
      [{ sourceId: "doc-1", start: -1, end: 1 }],
      [{ sourceId: "doc-1", start: 5, end: 4 }],
      [{ sourceId: "doc-1", start: 0.5, end: 4 }],
      [{ sourceId: "doc-1", start: 0, end: 4 }, "bad"],
      [{ sourceId: "doc-1", start: 0, end: 4 }, { "mindcore.source_id": "x" }],
    ];
    for (const args of refusedBuilds) {
      expect((buildCaptureExtensions as (...input: unknown[]) => { ok: boolean })(...args).ok).toBe(false);
    }

    const refusedExtensions: unknown[] = [
      { "mindcore.quote_span": { start: 0, end: 1 } },
      ["not-an-object"],
      "not-an-object",
      42,
      true,
      { mindcore: "not-an-object" },
      { mindcore: [] },
      { mindcore: 7 },
    ];
    for (const value of refusedExtensions) expect(validateMindcoreExtensions(value).ok).toBe(false);
    expect(validateMindcoreExtensions(null)).toEqual({ ok: true, value: undefined });
    expect(validateMindcoreExtensions(undefined)).toEqual({ ok: true, value: undefined });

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
  it("accepts undefined, 0, -0 (normalized to +0), and positive safe integers and rejects invalid values", () => {
    expect(validateKnowledgeReserve(undefined)).toEqual({ ok: true, value: undefined });
    expect(validateKnowledgeReserve(0)).toEqual({ ok: true, value: 0 });
    const negZero = validateKnowledgeReserve(-0);
    expect(negZero.ok).toBe(true);
    if (negZero.ok) expect(Object.is(negZero.value, 0)).toBe(true);
    expect(validateKnowledgeReserve(4096)).toEqual({ ok: true, value: 4096 });
    expect(validateKnowledgeReserve(Number.MAX_SAFE_INTEGER)).toEqual({
      ok: true,
      value: Number.MAX_SAFE_INTEGER,
    });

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
  it("resolves hub, factory, and Windows paths and rejects unsafe dataDir paths and factoryId escapes", () => {
    expect(resolveMindDirectory("/var/app/data/", { kind: "hub" })).toEqual({
      ok: true,
      value: {
        mindDir: "/var/app/data/hub/mind",
        journalDir: "/var/app/data/hub/mind/journal",
      },
    });
    expect(resolveMindDirectory("/var/app/data", { kind: "factory", factoryId: "repo_alpha-1.0" })).toEqual({
      ok: true,
      value: {
        mindDir: "/var/app/data/factories/repo_alpha-1.0/mind",
        journalDir: "/var/app/data/factories/repo_alpha-1.0/mind/journal",
      },
    });
    expect(resolveMindDirectory("C:\\Users\\dev\\mstar\\", { kind: "hub" })).toEqual({
      ok: true,
      value: {
        mindDir: "C:\\Users\\dev\\mstar/hub/mind",
        journalDir: "C:\\Users\\dev\\mstar/hub/mind/journal",
      },
    });

    for (const badDir of ["", "   ", "relative/path", "/safe/../escape", "/safe/\0/data"]) {
      const result = resolveMindDirectory(badDir, { kind: "hub" });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("SCOPE_DENIED");
    }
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
      const result = resolveMindDirectory("/var/app/data", { kind: "factory", factoryId: badId });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("SCOPE_DENIED");
    }
  });
});

describe("isSupersededRecord and filterAndRankSuperseded", () => {
  it("detects superseded and tombstoned records across fields and extensions", () => {
    const cases: readonly [Parameters<typeof isSupersededRecord>[0], boolean][] = [
      [{ status: "active" }, false],
      [{}, false],
      [{ status: "superseded" }, true],
      [{ status: "SUPERSEDED" }, true],
      [{ status: "tombstoned" }, true],
      [{ tombstone: false }, false],
      [{ tombstone: "" }, false],
      [{ tombstone: { at: "2026-12-25" } }, true],
      [{ extensions: { superseded: true } }, true],
      [{ extensions: { supersededBy: "rec-2" } }, true],
      [{ extensions: { status: "superseded" } }, true],
      [{ extensions: { tombstone: "deleted" } }, true],
    ];
    for (const [record, expected] of cases) expect(isSupersededRecord(record)).toBe(expected);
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
    expect(filterAndRankSuperseded(items, { includeSuperseded: true }).map((x) => x.id)).toEqual([
      "active-1",
      "active-2",
      "old-1",
      "tomb-1",
      "old-2",
    ]);
  });
});

describe("mindcore-nshm@0.4.0 contract additions", () => {
  it("keeps the 0.4.0 frame fields backward compatible and exposes the new port methods", () => {
    expectTypeOf<MindcoreMindFrame["facts"]>().toEqualTypeOf<readonly unknown[]>();
    expectTypeOf<MindcoreMindFrame["cognition"]>().toEqualTypeOf<unknown | null | undefined>();
    expectTypeOf<
      NonNullable<MindcoreMindFrame["completenessFlags"]["retrievalReadiness"]>
    >().toEqualTypeOf<{
      readonly lexical: "served" | "unavailable";
      readonly vector: "served" | "unavailable";
      readonly truncated: number;
    }>();

    expectTypeOf<NonNullable<MindcoreHandlePort["listRetiredKnowledge"]>>().toEqualTypeOf<
      (options?: {
        readonly limit?: number;
        readonly cursor?: string | null;
      }) => Promise<MindcoreResult<MindcoreKnowledgeRetiredPage>>
    >();
    expectTypeOf<NonNullable<MindcoreHandlePort["knowledgeHistory"]>>().toEqualTypeOf<
      (entryId: string) => Promise<MindcoreResult<MindcoreKnowledgeHistoryChain>>
    >();
    expectTypeOf<NonNullable<MindcoreHandlePort["updateRecord"]>>().toEqualTypeOf<
      (request: MindcoreUpdateRecordRequest) => Promise<MindcoreResult<MindcoreUpdateRecordResult>>
    >();
    expectTypeOf<NonNullable<MindcoreHandlePort["deleteRecord"]>>().toEqualTypeOf<
      (request: MindcoreDeleteRecordRequest) => Promise<MindcoreResult<MindcoreDeleteRecordResult>>
    >();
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

  function request(callId: string, overrides: Partial<MindcoreRoleRequest> = {}): MindcoreRoleRequest {
    return {
      callId,
      role: "Extractor",
      systemPrompt: "Extract",
      outputSchema: {},
      payload: {},
      reasoningBudget: "low",
      maxOutputBytes: 4_096,
      ...overrides,
    };
  }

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
        request: request("c1", {
          documentId: "doc-1",
          role: "Reviewer",
          systemPrompt: "Review document",
          outputSchema: reviewerWithKindSchema,
          payload: { doc: "a" },
          maxOutputBytes: 99_999,
        }),
      },
      {
        kind: "request",
        request: request("c2", {
          role: "Reviewer",
          systemPrompt: "Review judgment",
          outputSchema: reviewerWithoutKindSchema,
          payload: { judgment: "b" },
          maxOutputBytes: 99_999,
        }),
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

  it("rejects oversized runner output and fails cleanly on failed step or exhausted maxSteps", async () => {
    const oversized = makeFakeHandle([
      { kind: "request", request: request("c1", { maxOutputBytes: 64 }) },
    ]);
    const oversizedResult = await driveIngestLoop(
      oversized.handle,
      "run-1",
      async () => ({ text: "你".repeat(20) }), // 60 bytes + JSON wrapper > 64 bytes
      { maxSteps: 3, maxOutputBytes: 64 },
    );
    expect(oversizedResult.ok).toBe(false);
    if (!oversizedResult.ok) expect(oversizedResult.code).toBe("INVALID_INPUT");
    expect(oversized.answers).toHaveLength(0);

    const failed = makeFakeHandle([
      {
        kind: "failed",
        status: { runId: "run-1", state: "failed", detail: "no journal publisher" },
        message: "no journal publisher",
      },
    ]);
    expect(
      await driveIngestLoop(failed.handle, "run-1", async () => ({}), {
        maxSteps: 3,
        maxOutputBytes: 4_096,
      }),
    ).toEqual({ ok: false, code: "INTERNAL_ERROR", message: "no journal publisher" });

    const exhausted = makeFakeHandle([
      { kind: "request", request: request("c1") },
      { kind: "request", request: request("c2") },
    ]);
    const result = await driveIngestLoop(exhausted.handle, "run-1", async () => ({ ok: true }), {
      maxSteps: 1,
      maxOutputBytes: 4_096,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("INTERNAL_ERROR");
      expect(result.message).toContain("maxSteps");
    }
  });
});
