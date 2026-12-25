import { expect, test } from "nsh/test";
import {
  createMindcoreBridge,
  type MindcoreBridgeIo,
  type MindcoreNativeBinding,
  type MindcoreNativeClient,
  type MindcoreNativeHandle,
} from "./mindcore-bridge";

interface FakeState {
  mkdirCalls: Array<{ path: string; recursive: boolean }>;
  openCalls: unknown[];
  recordsListCalls: unknown[];
  recallContextCalls: unknown[];
  ingestAnswers: unknown[];
  reviewOrder: string[];
  accessMode: "read_write" | "read_only";
}

function makeFakeDeps(overrides?: {
  refusal?: ReturnType<MindcoreNativeBinding["parseRefusal"]>;
  steps?: unknown[];
  handleOverrides?: Partial<MindcoreNativeHandle>;
  mkdirError?: Error;
}): {
  state: FakeState;
  io: MindcoreBridgeIo;
  native: MindcoreNativeBinding;
} {
  const state: FakeState = {
    mkdirCalls: [],
    openCalls: [],
    recordsListCalls: [],
    recallContextCalls: [],
    ingestAnswers: [],
    reviewOrder: [],
    accessMode: "read_write",
  };

  const io: MindcoreBridgeIo = {
    async mkdir(path, options) {
      if (overrides?.mkdirError) throw overrides.mkdirError;
      state.mkdirCalls.push({ path, recursive: options.recursive });
    },
  };

  let stepIdx = 0;
  const fakeHandle: MindcoreNativeHandle = {
    mindId: "factory-alpha",
    principalId: "hub-admin",
    async recallContext(input) {
      state.recallContextCalls.push(input);
      return {
        tokensUsed: 120,
        records: [
          {
            recordId: "r-old",
            spaceId: "factory-alpha",
            subjectId: "subj_factory-alpha",
            kind: "fact",
            revision: 1,
            scope: {},
            content: { text: "old draft" },
            provenance: {},
            tombstone: null,
            createdAt: "2026-12-25T00:00:00Z",
            updatedAt: "2026-12-25T00:00:00Z",
            extensions: { status: "superseded" },
          },
          {
            recordId: "r-live",
            spaceId: "factory-alpha",
            subjectId: "subj_factory-alpha",
            kind: "fact",
            revision: 2,
            scope: {},
            content: { text: "current rule" },
            provenance: {},
            tombstone: null,
            createdAt: "2026-12-25T00:01:00Z",
            updatedAt: "2026-12-25T00:01:00Z",
            extensions: {},
          },
        ],
        knowledge: [
          {
            entryId: "k-old",
            entryType: "note",
            canonicalName: "old",
            status: "superseded",
            body: { text: "obsolete" },
            modules: {},
            extensions: {},
          },
          {
            entryId: "k-live",
            entryType: "note",
            canonicalName: "live",
            status: "active",
            body: { text: "active" },
            modules: {},
            extensions: {},
          },
        ],
      };
    },
    async recordsList(input) {
      state.recordsListCalls.push(input);
      return {
        records: [
          {
            recordId: "r-1",
            spaceId: "factory-alpha",
            subjectId: "subj_factory-alpha",
            kind: "fact",
            revision: 1,
            scope: {},
            content: "profile fact",
            provenance: {},
            tombstone: null,
            createdAt: "2026-12-25T00:00:00Z",
            updatedAt: "2026-12-25T00:00:00Z",
            extensions: {},
          },
          {
            recordId: "r-sup",
            spaceId: "factory-alpha",
            subjectId: "subj_factory-alpha",
            kind: "fact",
            revision: 2,
            scope: {},
            content: "superseded fact",
            provenance: {},
            tombstone: { reason: "replaced" },
            createdAt: "2026-12-25T00:00:00Z",
            updatedAt: "2026-12-25T00:00:00Z",
            extensions: {},
          },
        ],
      };
    },
    async capture() {
      return {
        candidateIds: ["cand-1"],
        classified: 1,
        receipt: {
          receiptId: "rcpt-1",
          idempotencyKey: "k",
          state: "committed",
          replayed: false,
          provenance: {
            principalId: "hub-admin",
            mindId: "factory-alpha",
            operation: "memory.capture",
            artifactIds: ["cand-1"],
          },
          outcomes: [],
        },
      };
    },
    async review(input) {
      state.reviewOrder.push(`start:${input.candidateId}`);
      await new Promise<void>((resolve) => setTimeout(resolve, input.candidateId === "c1" ? 15 : 1));
      state.reviewOrder.push(`end:${input.candidateId}`);
      return {
        outcome: "accepted",
        recordIds: [input.candidateId],
        receipt: {
          receiptId: `rcpt-${input.candidateId}`,
          idempotencyKey: input.idempotencyKey,
          state: "committed",
          replayed: false,
          provenance: {
            principalId: "hub-admin",
            mindId: "factory-alpha",
            operation: "memory.candidates.review",
            artifactIds: [input.candidateId],
          },
          outcomes: [],
        },
      };
    },
    async absorb(input) {
      state.reviewOrder.push(`start:absorb:${input.idempotencyKey}`);
      state.reviewOrder.push(`end:absorb:${input.idempotencyKey}`);
      return {
        outcomes: [],
        receipt: {
          receiptId: "rcpt-absorb",
          idempotencyKey: input.idempotencyKey,
          state: "committed",
          replayed: false,
          provenance: {
            principalId: "hub-admin",
            mindId: "factory-alpha",
            operation: "memory.absorb",
            artifactIds: [],
          },
          outcomes: [],
        },
      };
    },
    async adopt(input) {
      state.reviewOrder.push(`start:adopt:${input.sourceEntryId}`);
      state.reviewOrder.push(`end:adopt:${input.sourceEntryId}`);
      return {
        outcome: "adopted",
        entry: {
          entryId: input.sourceEntryId,
          entryType: "note",
          canonicalName: input.sourceEntryId,
          status: "active",
          body: {},
          modules: {},
          extensions: {},
        },
        receipt: {
          receiptId: "rcpt-adopt",
          idempotencyKey: input.idempotencyKey,
          state: "committed",
          replayed: false,
          provenance: {
            principalId: "hub-admin",
            mindId: "factory-alpha",
            operation: "knowledge.adopt",
            artifactIds: [input.sourceEntryId],
          },
          outcomes: [],
        },
      };
    },
    async issueGrant() {
      return { grantId: "grant-1", revision: 1 };
    },
    async listGrants() {
      return {
        grants: [
          {
            grantId: "grant-1",
            principalId: "orche-1",
            capabilities: ["recall", "capture"],
            contextIds: [],
            sharedAccess: false,
            revision: 3,
            createdAt: "2026-12-25T00:00:00Z",
          },
        ],
      };
    },
    async revokeGrant(input) {
      return { grantId: input.grantId, revoked: true, revision: input.expectedRevision + 1 };
    },
    async importDocuments() {
      return {
        requestId: "req-1",
        requestDigest: "abc",
        receipt: {
          receiptId: "rcpt-imp",
          idempotencyKey: "imp-1",
          state: "committed",
          replayed: false,
          provenance: {
            principalId: "hub-admin",
            mindId: "factory-alpha",
            operation: "knowledge.document.write",
            artifactIds: [],
          },
          outcomes: [],
        },
        documents: [],
      };
    },
    async startIngest(input) {
      return {
        kind: "finished",
        status: {
          runId: input.runId,
          state: "running",
          documents: [],
          totalDocuments: 1,
          settledDocuments: 0,
        },
      };
    },
    async ingestStep() {
      const next = overrides?.steps?.[stepIdx++];
      return (next ?? {
        kind: "finished",
        status: {
          runId: "run-1",
          state: "completed",
          documents: [],
          totalDocuments: 1,
          settledDocuments: 1,
        },
      }) as ReturnType<MindcoreNativeHandle["ingestStep"]> extends Promise<infer R> ? R : never;
    },
    async ingestAnswer(input) {
      state.ingestAnswers.push(input);
      return {
        kind: "finished",
        status: {
          runId: input.runId,
          state: "completed",
          documents: [],
          totalDocuments: 1,
          settledDocuments: 1,
        },
      };
    },
    async ingestStatus(runId) {
      return {
        runId,
        state: "completed",
        documents: [],
        totalDocuments: 1,
        settledDocuments: 1,
      };
    },
    close() {},
    ...overrides?.handleOverrides,
  };

  const fakeClient: MindcoreNativeClient = {
    accessMode: () => state.accessMode,
    tryPromoteWriter: async () => {
      state.accessMode = "read_write";
      return state.accessMode;
    },
    createMind: async (opts) => ({
      id: opts?.mindId ?? "factory-alpha",
      displayName: opts?.displayName ?? null,
      status: "active",
      knowledgeCollection: "knowledge",
      carrierEntryId: "carrier-1",
      createdAt: "2026-12-25T00:00:00Z",
      production: { kind: "blank", documentCount: 0, run: null },
    }),
    getMind: async (mindId) => {
      if (mindId === "missing") {
        throw { code: "NOT_FOUND", message: "secret /Users/dev/path" };
      }
      return {
        id: mindId,
        status: "active",
        knowledgeCollection: "knowledge",
        carrierEntryId: "carrier-1",
        createdAt: "2026-12-25T00:00:00Z",
        production: { kind: "blank", documentCount: 0, run: null },
      };
    },
    listMinds: async () => [],
    openMind: async () => fakeHandle,
    openMindAs: async () => fakeHandle,
    close: async () => {},
  };

  const native: MindcoreNativeBinding = {
    async open(options) {
      state.openCalls.push(options);
      if (options.mode === "read_only") state.accessMode = "read_only";
      return fakeClient;
    },
    parseRefusal(error) {
      if (overrides?.refusal !== undefined) return overrides.refusal;
      if (typeof error === "object" && error !== null && "code" in error) {
        const rec = error as { code: string; message?: string; details?: unknown };
        return {
          code: rec.code as ReturnType<MindcoreNativeBinding["parseRefusal"]> extends { code: infer C } | null ? C : never,
          message: rec.message ?? "",
          ...(rec.details !== undefined ? { details: rec.details } : {}),
        };
      }
      return null;
    },
  };

  return { state, io, native };
}

test("rejects scope escapes before calling mkdir or MindcoreClient.open", async () => {
  const { state, io, native } = makeFakeDeps();
  const res = await createMindcoreBridge({
    dataDir: "/safe/data",
    scope: { kind: "factory", factoryId: "../escape" },
    tenant: "t1",
    principalId: "hub-admin",
    io,
    native,
  });

  expect(res.ok).toBe(false);
  if (!res.ok) expect(res.code).toBe("SCOPE_DENIED");
  expect(state.mkdirCalls.length).toBe(0);
  expect(state.openCalls.length).toBe(0);
});

test("pre-creates journalDir and passes journalDir + mode to MindcoreClient.open", async () => {
  const { state, io, native } = makeFakeDeps();
  const res = await createMindcoreBridge({
    dataDir: "/safe/data",
    scope: { kind: "factory", factoryId: "alpha" },
    tenant: "mstar",
    principalId: "hub-admin",
    mode: "auto",
    io,
    native,
  });

  expect(res.ok).toBe(true);
  expect(state.mkdirCalls).toEqual([
    { path: "/safe/data/factories/alpha/mind/journal", recursive: true },
  ]);
  expect(state.openCalls).toEqual([
    {
      authorityRoot: "/safe/data/factories/alpha/mind",
      tenant: "mstar",
      principalId: "hub-admin",
      journalDir: "/safe/data/factories/alpha/mind/journal",
      mode: "auto",
    },
  ]);
});

test("returns JOURNAL_DIR_REQUIRED when mkdir fails without calling open", async () => {
  const { state, io, native } = makeFakeDeps({ mkdirError: new Error("EACCES /secret") });
  const res = await createMindcoreBridge({
    dataDir: "/safe/data",
    scope: { kind: "hub" },
    tenant: "mstar",
    principalId: "hub-admin",
    io,
    native,
  });

  expect(res.ok).toBe(false);
  if (!res.ok) {
    expect(res.code).toBe("JOURNAL_DIR_REQUIRED");
    expect(res.message.includes("/secret")).toBe(false);
  }
  expect(state.openCalls.length).toBe(0);
});

test("listProfileRecords uses profileSubject: true without subjectId and filters superseded records", async () => {
  const { state, io, native } = makeFakeDeps();
  const opened = await createMindcoreBridge({
    dataDir: "/safe/data",
    scope: { kind: "hub" },
    tenant: "mstar",
    principalId: "hub-admin",
    io,
    native,
  });
  expect(opened.ok).toBe(true);
  if (!opened.ok) return;

  const handle = await opened.value.openMind("factory-alpha");
  expect(handle.ok).toBe(true);
  if (!handle.ok) return;

  const records = await handle.value.listProfileRecords({ limit: 25 });
  expect(records.ok).toBe(true);
  if (!records.ok) return;

  expect(state.recordsListCalls[0]).toEqual({
    profileSubject: true,
    includeTombstoned: false,
    limit: 25,
  });
  expect(records.value.map((r) => r.recordId)).toEqual(["r-1"]);
});

test("recallContext maps maxBytes to maxTokens and filters/ranks superseded records and knowledge", async () => {
  const { state, io, native } = makeFakeDeps();
  const opened = await createMindcoreBridge({
    dataDir: "/safe/data",
    scope: { kind: "factory", factoryId: "alpha" },
    tenant: "mstar",
    principalId: "hub-admin",
    io,
    native,
  });
  expect(opened.ok).toBe(true);
  if (!opened.ok) return;

  const handle = await opened.value.openMind("factory-alpha");
  expect(handle.ok).toBe(true);
  if (!handle.ok) return;

  const filtered = await handle.value.recallContext({ query: "rule", maxBytes: 4096 });
  expect(filtered.ok).toBe(true);
  if (!filtered.ok) return;
  expect((state.recallContextCalls[0] as { maxTokens: number }).maxTokens).toBe(4096);
  expect((state.recallContextCalls[0] as { recall: { subject: string } }).recall.subject).toBe(
    "subj_factory-alpha",
  );
  expect(filtered.value.records.map((r) => r.recordId)).toEqual(["r-live"]);
  expect(filtered.value.knowledge.map((k) => k.entryId)).toEqual(["k-live"]);

  const ranked = await handle.value.recallContext({
    query: "rule",
    maxBytes: 2048,
    includeSuperseded: true,
  });
  expect(ranked.ok).toBe(true);
  if (!ranked.ok) return;
  expect(ranked.value.records.map((r) => r.recordId)).toEqual(["r-live", "r-old"]);
  expect(ranked.value.knowledge.map((k) => k.entryId)).toEqual(["k-live", "k-old"]);
});

test("serializes concurrent review, absorb, and adopt writes per mindId", async () => {
  const { state, io, native } = makeFakeDeps();
  const opened = await createMindcoreBridge({
    dataDir: "/safe/data",
    scope: { kind: "hub" },
    tenant: "mstar",
    principalId: "hub-admin",
    io,
    native,
  });
  expect(opened.ok).toBe(true);
  if (!opened.ok) return;

  const handle = await opened.value.openMind("factory-alpha");
  expect(handle.ok).toBe(true);
  if (!handle.ok) return;

  await Promise.all([
    handle.value.review({ candidateId: "c1", decision: "accept" }),
    handle.value.review({ candidateId: "c2", decision: "accept" }),
    handle.value.absorb({ payload: { idempotencyKey: "a1", text: "note" } }),
    handle.value.adopt({ sourceMindId: "hub", entryId: "e1" }),
  ]);

  expect(state.reviewOrder).toEqual([
    "start:c1",
    "end:c1",
    "start:c2",
    "end:c2",
    "start:absorb:a1",
    "end:absorb:a1",
    "start:adopt:e1",
    "end:adopt:e1",
  ]);
});

test("ingestStep forwards both Reviewer outputSchema variants verbatim with low budget and byte cap", async () => {
  const schemaWithKind = {
    type: "object",
    properties: { kind: { type: "string" }, verdict: { type: "string" } },
    required: ["kind", "verdict"],
  };
  const schemaWithoutKind = {
    type: "object",
    properties: { verdict: { type: "string" } },
    required: ["verdict"],
  };

  const { io, native } = makeFakeDeps({
    steps: [
      {
        kind: "needs",
        request: {
          callId: "call-1",
          documentId: "doc-1",
          role: "reviewer",
          systemPrompt: "doc review",
          outputSchema: schemaWithKind,
          payload: "{}",
        },
      },
      {
        kind: "needs",
        request: {
          callId: "call-2",
          documentId: null,
          role: "reviewer",
          systemPrompt: "judgment review",
          outputSchema: schemaWithoutKind,
          payload: "{}",
        },
      },
    ],
  });

  const opened = await createMindcoreBridge({
    dataDir: "/safe/data",
    scope: { kind: "hub" },
    tenant: "mstar",
    principalId: "hub-admin",
    maxIngestOutputBytes: 4096,
    io,
    native,
  });
  expect(opened.ok).toBe(true);
  if (!opened.ok) return;

  const handle = await opened.value.openMind("factory-alpha");
  expect(handle.ok).toBe(true);
  if (!handle.ok) return;

  const s1 = await handle.value.ingestStep("run-1");
  expect(s1.ok).toBe(true);
  if (s1.ok && s1.value.kind === "request") {
    expect(s1.value.request.outputSchema).toBe(schemaWithKind);
    expect(s1.value.request.reasoningBudget).toBe("low");
    expect(s1.value.request.maxOutputBytes).toBe(4096);
  }

  const s2 = await handle.value.ingestStep("run-1");
  expect(s2.ok).toBe(true);
  if (s2.ok && s2.value.kind === "request") {
    expect(s2.value.request.outputSchema).toBe(schemaWithoutKind);
    expect(s2.value.request.documentId).toBeUndefined();
    expect(s2.value.request.reasoningBudget).toBe("low");
    expect(s2.value.request.maxOutputBytes).toBe(4096);
  }
});

test("maps MindcoreClient.parseRefusal to closed error codes without leaking raw paths", async () => {
  const { io, native } = makeFakeDeps({
    handleOverrides: {
      async capture() {
        throw {
          code: "INTERNAL_ERROR",
          message: "raw path /Users/alice/.secret",
          details: { reason: "READ_ONLY_SECONDARY" },
        };
      },
    },
  });

  const opened = await createMindcoreBridge({
    dataDir: "/safe/data",
    scope: { kind: "hub" },
    tenant: "mstar",
    principalId: "hub-admin",
    io,
    native,
  });
  expect(opened.ok).toBe(true);
  if (!opened.ok) return;

  const handle = await opened.value.openMind("factory-alpha");
  expect(handle.ok).toBe(true);
  if (!handle.ok) return;

  const captureRes = await handle.value.capture({ content: "hello" });
  expect(captureRes.ok).toBe(false);
  if (!captureRes.ok) {
    expect(captureRes.code).toBe("READ_ONLY_SECONDARY");
    expect(captureRes.message.includes("/Users/alice")).toBe(false);
  }

  const missing = await opened.value.getMind("missing");
  expect(missing).toEqual({ ok: true, value: null });
});
