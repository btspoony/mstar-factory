import { exists, readdir, rmdir, unlink } from "fs/promises";
import { expect, test } from "nsh/test";

function capturedCandidateIds(value: unknown): string[] {
  if (typeof value === "object" && value !== null && "candidateIds" in value) {
    const ids = value.candidateIds;
    if (Array.isArray(ids) && ids.every((id): id is string => typeof id === "string")) {
      return ids;
    }
  }
  return [];
}

async function removeTree(target: string): Promise<void> {
  if (!(await exists(target))) return;
  const entries = await readdir(target, { withFileTypes: true });
  for (const entry of entries) {
    const child = `${target}/${entry.name}`;
    if (entry.isDirectory()) {
      await removeTree(child);
    } else {
      await unlink(child);
    }
  }
  await rmdir(target);
}
import type { MindcoreHandlePort } from "../../../packages/hub/src/mindcore-port.ts";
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
  knowledgeListPageCalls: unknown[];
  captureCalls: unknown[];
  reviewCalls: unknown[];
  absorbCalls: unknown[];
  saveProfileCalls: unknown[];
  runContributionsCalls: unknown[];
  ingestAnswers: unknown[];
  listCandidatesCalls: unknown[];
  assembleMindFrameCalls: unknown[];
  supersedeKnowledgeCalls: unknown[];
  revokeKnowledgeCalls: unknown[];
  reviewOrder: string[];
  accessMode: "read_write" | "shared_sqlite" | "read_only";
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
    knowledgeListPageCalls: [],
    captureCalls: [],
    reviewCalls: [],
    absorbCalls: [],
    saveProfileCalls: [],
    runContributionsCalls: [],
    ingestAnswers: [],
    listCandidatesCalls: [],
    assembleMindFrameCalls: [],
    supersedeKnowledgeCalls: [],
    revokeKnowledgeCalls: [],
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
    async capture(input) {
      state.captureCalls.push(input);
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
      state.reviewCalls.push(input);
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
      state.absorbCalls.push(input);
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
    async runContributions(runId) {
      state.runContributionsCalls.push(runId);
      return {
        runId,
        memoryRecordIds: ["r-1"],
        knowledgeEntryIds: ["k-1"],
        cognitionAppendSeqs: [1],
        revisedCognitionAppendSeqs: [],
      };
    },
    async knowledgeListPage(options) {
      state.knowledgeListPageCalls.push(options);
      return {
        entries: [],
        nextCursor: null,
      };
    },
    async listCandidates(input) {
      state.listCandidatesCalls.push(input);
      return {
        candidates: [
          {
            candidateId: "cand-1",
            spaceId: "factory-alpha",
            subjectId: input.subjectId ?? "subj_factory-alpha",
            status: "pending",
            revision: 1,
            captureScope: { mode: "session" },
            classification: { kind: "fact" },
            provenance: { source: "capture" },
            proposed: { kind: "fact", content: { text: "candidate one" } },
            createdAt: "2026-12-25T00:00:00Z",
            extensions: { tag: "c1" },
          },
        ],
        nextCursor: "cursor-2",
      };
    },
    async assembleMindFrame(input) {
      state.assembleMindFrameCalls.push(input);
      return {
        m0: "mind:factory-alpha",
        m1: [
          {
            collection: "knowledge",
            entryId: "k-rule",
            sectionId: null,
            kind: "constraint",
            body: { text: "rule body" },
          },
        ],
        m1Proc: [
          {
            collection: "knowledge",
            entryId: "k-proc",
            sectionId: "proc-1",
            kind: "procedure",
            position: 1,
            byteSize: 10,
            oversized: false,
            body: { text: "step" },
            handle: {
              collection: "knowledge",
              entryId: "k-proc",
              version: 1,
              sectionId: "proc-1",
              byteStart: 0,
              byteEnd: 10,
              spanDigest: "digest",
            },
          },
        ],
        m2: [{ recordId: "r-1" }],
        mDelta: input.sceneCtx,
        modHints: ["hint-1"],
        completenessFlags: {
          ruleOverflow: false,
          overflowHalt: false,
          overflowedRuleIds: [],
          overflowNeededTokens: 0,
          overflowBudget: 0,
          conflictPending: false,
          conflictIds: [],
          suppressed: [],
          unanchored: [],
          truncated: [],
          tokenMeter: {
            total: input.budget,
            minReserve: input.minReserve ?? 0,
            m0: 1,
            m1Hard: 2,
            m1Proc: 3,
            m2: 4,
            mDelta: 5,
            m2Remain: 6,
          },
        },
        watermark: input.watermark ?? { v: 1 },
        hostExtKeys: ["correlation_id"],
      };
    },
    async supersedeKnowledge(input) {
      state.supersedeKnowledgeCalls.push(input);
      state.reviewOrder.push(`start:supersede:${input.entryId}`);
      await Promise.resolve();
      state.reviewOrder.push(`end:supersede:${input.entryId}`);
      return {
        entryId: input.entryId,
        revision: 2,
        supersededBy: input.supersedingEntryId,
        receipt: {
          receiptId: `rcpt-sup-${input.entryId}`,
          idempotencyKey: input.idempotencyKey,
          state: "committed",
          replayed: false,
          provenance: {
            principalId: "hub-admin",
            mindId: "factory-alpha",
            operation: "knowledge.supersede",
            artifactIds: [input.entryId],
          },
          outcomes: [],
        },
        replayed: false,
      };
    },
    async revokeKnowledge(input) {
      state.revokeKnowledgeCalls.push(input);
      state.reviewOrder.push(`start:revoke:${input.entryId}`);
      await Promise.resolve();
      state.reviewOrder.push(`end:revoke:${input.entryId}`);
      return {
        entryId: input.entryId,
        revision: 3,
        supersededBy: null,
        receipt: {
          receiptId: `rcpt-rev-${input.entryId}`,
          idempotencyKey: input.idempotencyKey,
          state: "committed",
          replayed: false,
          provenance: {
            principalId: "hub-admin",
            mindId: "factory-alpha",
            operation: "knowledge.revoke",
            artifactIds: [input.entryId],
          },
          outcomes: [],
        },
        replayed: false,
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
    saveProfile: async (mindId, input) => {
      state.saveProfileCalls.push({ mindId, input });
      return {
        name: input.name.trim(),
        tags: [...input.tags],
        ...(input.description !== undefined ? { description: input.description } : {}),
        aliases: [...input.aliases],
        profileDigest: "abc123",
        savedAt: "2026-12-25T00:00:00Z",
      };
    },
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

test("read_write and omitted modes pre-create journalDir and pass it to MindcoreClient.open", async () => {
  const readWrite = makeFakeDeps();
  const rwRes = await createMindcoreBridge({
    dataDir: "/safe/data",
    scope: { kind: "factory", factoryId: "alpha" },
    tenant: "mstar",
    principalId: "hub-admin",
    mode: "read_write",
    io: readWrite.io,
    native: readWrite.native,
  });

  expect(rwRes.ok).toBe(true);
  expect(readWrite.state.mkdirCalls).toEqual([
    { path: "/safe/data/factories/alpha/mind/journal", recursive: true },
  ]);
  expect(readWrite.state.openCalls).toEqual([
    {
      authorityRoot: "/safe/data/factories/alpha/mind",
      tenant: "mstar",
      principalId: "hub-admin",
      journalDir: "/safe/data/factories/alpha/mind/journal",
      mode: "read_write",
    },
  ]);

  const omitted = makeFakeDeps();
  const omittedRes = await createMindcoreBridge({
    dataDir: "/safe/data",
    scope: { kind: "factory", factoryId: "alpha" },
    tenant: "mstar",
    principalId: "hub-admin",
    io: omitted.io,
    native: omitted.native,
  });

  expect(omittedRes.ok).toBe(true);
  expect(omitted.state.mkdirCalls).toEqual([
    { path: "/safe/data/factories/alpha/mind/journal", recursive: true },
  ]);
  expect(omitted.state.openCalls).toEqual([
    {
      authorityRoot: "/safe/data/factories/alpha/mind",
      tenant: "mstar",
      principalId: "hub-admin",
      journalDir: "/safe/data/factories/alpha/mind/journal",
    },
  ]);
});

test("read_only and auto open without io.mkdir and omit journalDir", async () => {
  for (const mode of ["read_only", "auto"] as const) {
    const { state, io, native } = makeFakeDeps();
    const res = await createMindcoreBridge({
      dataDir: "/safe/data",
      scope: { kind: "factory", factoryId: "alpha" },
      tenant: "mstar",
      principalId: "hub-admin",
      mode,
      io,
      native,
    });

    expect(res.ok).toBe(true);
    expect(state.mkdirCalls).toEqual([]);
    expect(state.openCalls).toEqual([
      {
        authorityRoot: "/safe/data/factories/alpha/mind",
        tenant: "mstar",
        principalId: "hub-admin",
        mode,
      },
    ]);
  }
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

test("I-000491: rejects non-object extensions for capture and absorb with INVALID_INPUT", async () => {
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

  const badValues: unknown[] = [
    [],
    "extensions",
    42,
    true,
    { mindcore: "flat" },
    { mindcore: [] },
    { mindcore: 7 },
    { mindcore: false },
  ];
  for (const bad of badValues) {
    const cap = await handle.value.capture({ content: "bad", extensions: bad });
    expect(cap.ok).toBe(false);
    if (!cap.ok) {
      expect(cap.code).toBe("INVALID_INPUT");
      expect(cap.message.startsWith("Mindcore extensions")).toBe(true);
    }
    const abs = await handle.value.absorb({
      payload: { text: "bad" },
      extensions: bad,
    });
    expect(abs.ok).toBe(false);
    if (!abs.ok) expect(abs.code).toBe("INVALID_INPUT");
  }
  expect(state.captureCalls).toHaveLength(0);
  expect(state.absorbCalls).toHaveLength(0);

  const nullCap = await handle.value.capture({ content: "ok", extensions: null });
  expect(nullCap.ok).toBe(true);
  const absentAbsorb = await handle.value.absorb({ payload: { text: "ok" } });
  expect(absentAbsorb.ok).toBe(true);
});

test("listCandidates forwards filters, defaults subjectId to profileSubjectIdFor, and maps candidates", async () => {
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

  const defaulted = await handle.value.listCandidates?.();
  expect(defaulted?.ok).toBe(true);
  if (!defaulted?.ok) return;
  expect(state.listCandidatesCalls[0]).toEqual({ subjectId: "subj_factory-alpha" });
  expect(defaulted.value).toEqual({
    candidates: [
      {
        candidateId: "cand-1",
        spaceId: "factory-alpha",
        subjectId: "subj_factory-alpha",
        status: "pending",
        revision: 1,
        captureScope: { mode: "session" },
        classification: { kind: "fact" },
        provenance: { source: "capture" },
        proposed: { kind: "fact", content: { text: "candidate one" } },
        createdAt: "2026-12-25T00:00:00Z",
        extensions: { tag: "c1" },
      },
    ],
    nextCursor: "cursor-2",
  });

  const explicit = await handle.value.listCandidates?.({
    subjectId: "subj_custom",
    status: "pending",
    limit: 5,
    cursor: "cur-0",
  });
  expect(explicit?.ok).toBe(true);
  expect(state.listCandidatesCalls[1]).toEqual({
    subjectId: "subj_custom",
    status: "pending",
    limit: 5,
    cursor: "cur-0",
  });

  const byProfile = await handle.value.listCandidates?.({ profileSubject: true });
  expect(byProfile?.ok).toBe(true);
  expect(state.listCandidatesCalls[2]).toEqual({ profileSubject: true });
});

test("assembleMindFrame forwards fields verbatim and maps frame arrays and flags", async () => {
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

  const request = {
    recall: {
      subject: "subj_factory-alpha",
      selection: { mode: "subject_all" },
      maxItems: 12,
      maxBytes: 2048,
      query: "frame query",
      cursor: null,
    },
    counterpartyId: "foreman-1",
    sceneCtx: "scene body",
    retrieval: { text: "retrieval text", k: 4, perDocumentCap: 2 },
    budget: 4096,
    minReserve: 512,
    now: "2026-12-27T00:00:00Z",
    hostExt: { correlation_id: "corr-1" },
    watermark: { version: 3 },
  };
  const frame = await handle.value.assembleMindFrame?.(request);
  expect(frame?.ok).toBe(true);
  if (!frame?.ok) return;
  expect(state.assembleMindFrameCalls[0]).toEqual(request);
  expect(frame.value.m0).toBe("mind:factory-alpha");
  expect(frame.value.m1).toEqual([
    {
      collection: "knowledge",
      entryId: "k-rule",
      sectionId: null,
      kind: "constraint",
      body: { text: "rule body" },
    },
  ]);
  expect(frame.value.m1Proc[0]?.handle.spanDigest).toBe("digest");
  expect(frame.value.m2).toEqual([{ recordId: "r-1" }]);
  expect(frame.value.mDelta).toBe("scene body");
  expect(frame.value.modHints).toEqual(["hint-1"]);
  expect(frame.value.completenessFlags.tokenMeter).toEqual({
    total: 4096,
    minReserve: 512,
    m0: 1,
    m1Hard: 2,
    m1Proc: 3,
    m2: 4,
    mDelta: 5,
    m2Remain: 6,
  });
  expect(frame.value.watermark).toEqual({ version: 3 });
  expect(frame.value.hostExtKeys).toEqual(["correlation_id"]);
});

test("supersedeKnowledge and revokeKnowledge validate input, default keys, and map results", async () => {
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

  const badSupersedeInputs = [
    { entryId: " ", expectedBaseRevision: 1, supersedingEntryId: "e2" },
    { entryId: "e1", expectedBaseRevision: 1, supersedingEntryId: "" },
    { entryId: "e1", expectedBaseRevision: -1, supersedingEntryId: "e2" },
    { entryId: "e1", expectedBaseRevision: 1.5, supersedingEntryId: "e2" },
    { entryId: "e1", expectedBaseRevision: Number.NaN, supersedingEntryId: "e2" },
  ];
  for (const bad of badSupersedeInputs) {
    const res = await handle.value.supersedeKnowledge?.(bad);
    expect(res?.ok).toBe(false);
    if (res && !res.ok) expect(res.code).toBe("INVALID_INPUT");
  }
  const badRevokeInputs = [
    { entryId: "" },
    { entryId: "e1", expectedBaseRevision: -1 },
    { entryId: "e1", expectedBaseRevision: 1.5 },
    { entryId: "e1", expectedBaseRevision: Number.POSITIVE_INFINITY },
  ];
  for (const bad of badRevokeInputs) {
    const res = await handle.value.revokeKnowledge?.(bad);
    expect(res?.ok).toBe(false);
    if (res && !res.ok) expect(res.code).toBe("INVALID_INPUT");
  }
  expect(state.supersedeKnowledgeCalls).toHaveLength(0);
  expect(state.revokeKnowledgeCalls).toHaveLength(0);

  const superseded = await handle.value.supersedeKnowledge?.({
    entryId: "e1",
    expectedBaseRevision: 1,
    supersedingEntryId: "e2",
  });
  expect(superseded?.ok).toBe(true);
  if (!superseded?.ok) return;
  expect(state.supersedeKnowledgeCalls[0]).toEqual({
    idempotencyKey: "supersede-1",
    entryId: "e1",
    expectedBaseRevision: 1,
    supersedingEntryId: "e2",
  });
  expect(superseded.value).toMatchObject({
    entryId: "e1",
    revision: 2,
    supersededBy: "e2",
    replayed: false,
  });

  const revoked = await handle.value.revokeKnowledge?.({
    entryId: "e3",
    idempotencyKey: "rev-explicit",
  });
  expect(revoked?.ok).toBe(true);
  if (!revoked?.ok) return;
  expect(state.revokeKnowledgeCalls[0]).toEqual({
    idempotencyKey: "rev-explicit",
    entryId: "e3",
  });
  expect(revoked.value).toMatchObject({
    entryId: "e3",
    revision: 3,
    supersededBy: null,
    replayed: false,
  });
});

test("serializes concurrent supersedeKnowledge and revokeKnowledge writes per mindId", async () => {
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
    handle.value.supersedeKnowledge?.({
      entryId: "e1",
      expectedBaseRevision: 1,
      supersedingEntryId: "e2",
      idempotencyKey: "sup-1",
    }),
    handle.value.revokeKnowledge?.({
      entryId: "e3",
      expectedBaseRevision: 2,
      idempotencyKey: "rev-1",
    }),
    handle.value.supersedeKnowledge?.({
      entryId: "e4",
      expectedBaseRevision: 0,
      supersedingEntryId: "e5",
      idempotencyKey: "sup-2",
    }),
  ]);

  expect(state.reviewOrder).toEqual([
    "start:supersede:e1",
    "end:supersede:e1",
    "start:revoke:e3",
    "end:revoke:e3",
    "start:supersede:e4",
    "end:supersede:e4",
  ]);
});

test("maps 0.3.0 refusal reasons to INVALID_INPUT even when the base code maps elsewhere", async () => {
  const reasons = [
    "PROFILE_ABSENT",
    "SOURCE_PATH_INVALID",
    "PASSAGE_INVALID",
    "SUBJECT_SELECTION_INVALID",
    "SUBJECT_INVALID",
    "CANDIDATES_LIST_INVALID",
    "CANDIDATE_ID_INVALID",
    "NOW_INVALID",
    "VECTOR_QUERY_INVALID",
  ];
  for (const reason of reasons) {
    const refusal = {
      code: "NOT_AUTHORIZED" as const,
      message: "secret /Users/alice/path",
      details: { reason },
    };
    const { io, native } = makeFakeDeps({
      refusal,
      handleOverrides: {
        async listCandidates() {
          throw refusal;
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
    const res = await handle.value.listCandidates?.();
    expect(res?.ok).toBe(false);
    if (res && !res.ok) {
      expect(res.code).toBe("INVALID_INPUT");
      expect(res.message).toBe("The Mindcore request payload is invalid.");
    }
  }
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

test("sends selection.mode, review action enum, nested extensions.mindcore, and exposes new port methods", async () => {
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

  const saved = await opened.value.saveProfile("factory-alpha", {
    name: "Alpha",
    tags: ["kernel"],
    aliases: ["alpha-mind"],
  });
  expect(saved.ok).toBe(true);
  expect(state.saveProfileCalls).toEqual([
    {
      mindId: "factory-alpha",
      input: { name: "Alpha", tags: ["kernel"], aliases: ["alpha-mind"] },
    },
  ]);

  const handle = await opened.value.openMind("factory-alpha");
  expect(handle.ok).toBe(true);
  if (!handle.ok) return;

  // B1: default selection.mode and default maxBytes (16_384).
  const recalledDefault = await handle.value.recallContext({ query: "rule" });
  expect(recalledDefault.ok).toBe(true);
  expect(state.recallContextCalls[0]).toMatchObject({
    maxTokens: 16_384,
    recall: {
      selection: { mode: "subject_all" },
      maxBytes: 16_384,
    },
  });

  const recalledSelected = await handle.value.recallContext({
    query: "rule",
    selectionMode: "selected_contexts",
    contextIds: ["ctx-1", "ctx-2"],
  });
  expect(recalledSelected.ok).toBe(true);
  expect(state.recallContextCalls[1]).toMatchObject({
    recall: {
      selection: { mode: "selected_contexts", context_ids: ["ctx-1", "ctx-2"] },
    },
  });

  // B2: review maps caller decisions strictly to { action: "promote" | "drop" }
  // and requires explicit non-empty fragments for "fragment" (memo-003).
  await handle.value.review({ candidateId: "c1", decision: "accept", reason: "ignored" });
  const bareFragment = await handle.value.review({ candidateId: "c2", decision: "fragment" });
  expect(bareFragment.ok).toBe(false);
  if (!bareFragment.ok) expect(bareFragment.code).toBe("INVALID_INPUT");
  const emptyFragment = await handle.value.review({
    candidateId: "c2",
    decision: "fragment",
    payload: { decision: { action: "fragment", fragments: [] } },
  });
  expect(emptyFragment.ok).toBe(false);
  if (!emptyFragment.ok) expect(emptyFragment.code).toBe("INVALID_INPUT");
  await handle.value.review({
    candidateId: "c2",
    decision: "fragment",
    payload: { decision: { action: "fragment", fragments: [{ text: "part 1" }] } },
  });
  await handle.value.review({ candidateId: "c3", decision: "reject" });
  await handle.value.review({ candidateId: "c4", decision: "defer" });
  expect(state.reviewCalls.map((call) => (call as { decision: unknown }).decision)).toEqual([
    { action: "promote" },
    { action: "fragment", fragments: [{ text: "part 1" }] },
    { action: "drop" },
    { action: "drop" },
  ]);

  // B3: capture/absorb build nested extensions.mindcore and reject flat dotted keys.
  const badCapture = await handle.value.capture({
    content: "bad",
    extensions: { "mindcore.source_id": "doc-1" },
  });
  expect(badCapture.ok).toBe(false);
  if (!badCapture.ok) expect(badCapture.code).toBe("INVALID_INPUT");

  const okCapture = await handle.value.capture({
    content: "good",
    sourceAnchor: { sourceId: "doc-1", start: 0, end: 4 },
  });
  expect(okCapture.ok).toBe(true);
  expect((state.captureCalls[0] as { extensions: unknown }).extensions).toEqual({
    mindcore: {
      source_id: "doc-1",
      quote_span: { start: 0, end: 4 },
    },
  });

  const okAbsorb = await handle.value.absorb({
    sourceAnchor: { sourceId: "doc-2", start: 2, end: 10 },
    payload: { idempotencyKey: "abs-1", text: "note" },
  });
  expect(okAbsorb.ok).toBe(true);
  expect((state.absorbCalls[0] as { extensions: unknown }).extensions).toEqual({
    mindcore: {
      source_id: "doc-2",
      quote_span: { start: 2, end: 10 },
    },
  });

  // B3: runContributions and knowledgeListPage.
  const contrib = await handle.value.runContributions("run-1");
  expect(contrib.ok && contrib.value.knowledgeEntryIds).toEqual(["k-1"]);
  const badLimit = await handle.value.knowledgeListPage({ limit: 513 });
  expect(badLimit.ok).toBe(false);
  if (!badLimit.ok) expect(badLimit.code).toBe("INVALID_INPUT");
  const page = await handle.value.knowledgeListPage({ limit: 32, cursor: "cur-1" });
  expect(page.ok).toBe(true);
  expect(state.knowledgeListPageCalls).toEqual([{ limit: 32, cursor: "cur-1" }]);
});

test("recallContext falls back to knowledgeListPage when memory starves knowledge to 0", async () => {
  const verboseRecords = Array.from({ length: 4 }, (_, i) => ({
    recordId: `mem-${i}`,
    spaceId: "factory-alpha",
    subjectId: "subj_factory-alpha",
    kind: "fact",
    revision: 1,
    scope: {},
    content: { text: "m".repeat(2_000) },
    provenance: {},
    tombstone: null,
    createdAt: "2026-12-25T00:00:00Z",
    updatedAt: "2026-12-25T00:00:00Z",
    extensions: {},
  }));

  const { state, io, native } = makeFakeDeps({
    handleOverrides: {
      async recallContext(input) {
        state.recallContextCalls.push(input);
        return {
          tokensUsed: 8_192,
          records: verboseRecords,
          knowledge: [],
        };
      },
      async knowledgeListPage(options) {
        state.knowledgeListPageCalls.push(options);
        return {
          entries: [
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
              entryId: "k-c1",
              entryType: "note",
              canonicalName: "C1-exact",
              status: "active",
              body: { text: "Exact literal C1 rule" },
              modules: {},
              extensions: {},
            },
          ],
          nextCursor: null,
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

  const packed = await handle.value.recallContext({ query: "C1", maxBytes: 8_192 });
  expect(packed.ok).toBe(true);
  if (!packed.ok) return;

  expect(state.knowledgeListPageCalls).toEqual([{ limit: 64 }]);
  expect(packed.value.knowledge.map((k) => k.entryId)).toEqual(["k-c1"]);
  expect(packed.value.records.length).toBeGreaterThan(0);
  expect(packed.value.totalBytes ?? 0).toBeGreaterThan(0);
  expect(packed.value.totalBytes ?? 0).toBeLessThanOrEqual(8_192);
});

test("recallContext filters records by request.kinds and computes fallback truncated against active count", async () => {
  const { state, io, native } = makeFakeDeps({
    handleOverrides: {
      async recallContext(input) {
        state.recallContextCalls.push(input);
        return {
          tokensUsed: 1_500,
          records: [
            {
              recordId: "mem-keep",
              spaceId: "factory-alpha",
              subjectId: "subj_factory-alpha",
              kind: "constraint",
              revision: 1,
              scope: {},
              content: { text: "k".repeat(900) },
              provenance: {},
              tombstone: null,
              createdAt: "2026-12-25T00:00:00Z",
              updatedAt: "2026-12-25T00:00:00Z",
              extensions: {},
            },
            {
              recordId: "mem-drop-kind",
              spaceId: "factory-alpha",
              subjectId: "subj_factory-alpha",
              kind: "note",
              revision: 1,
              scope: {},
              content: { text: "n".repeat(900) },
              provenance: {},
              tombstone: null,
              createdAt: "2026-12-25T00:00:00Z",
              updatedAt: "2026-12-25T00:00:00Z",
              extensions: {},
            },
            {
              recordId: "mem-superseded",
              spaceId: "factory-alpha",
              subjectId: "subj_factory-alpha",
              kind: "constraint",
              revision: 1,
              scope: {},
              content: { text: "s".repeat(900) },
              provenance: {},
              tombstone: null,
              createdAt: "2026-12-25T00:00:00Z",
              updatedAt: "2026-12-25T00:00:00Z",
              extensions: { status: "superseded" },
            },
          ],
          knowledge: [],
        };
      },
      async knowledgeListPage(options) {
        state.knowledgeListPageCalls.push(options);
        return {
          entries: [
            {
              entryId: "k-1",
              entryType: "note",
              canonicalName: "k1",
              status: "active",
              body: { text: "x".repeat(600) },
              modules: {},
              extensions: {},
            },
          ],
          nextCursor: null,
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

  const packed = await handle.value.recallContext({
    query: "constraint",
    kinds: ["constraint"],
    maxBytes: 1_550,
  });
  expect(packed.ok).toBe(true);
  if (!packed.ok) return;
  expect(packed.value.records.map((r) => r.recordId)).toEqual(["mem-keep"]);
  expect(packed.value.knowledge.map((k) => k.entryId)).toEqual(["k-1"]);
  // Active record count after kind/superseded filtering is 1 and all 1 was kept; knowledge 1/1 kept.
  expect(packed.value.truncated).toBeUndefined();
});

test("forwards shared_sqlite accessMode and validates/forwards knowledgeReserve", async () => {
  const { state, io, native } = makeFakeDeps();
  const opened = await createMindcoreBridge({
    dataDir: "/safe/data",
    scope: { kind: "hub" },
    tenant: "mstar",
    principalId: "hub-admin",
    mode: "auto",
    io,
    native,
  });
  expect(opened.ok).toBe(true);
  if (!opened.ok) return;

  state.accessMode = "shared_sqlite";
  expect(opened.value.accessMode()).toBe("shared_sqlite");

  const handle = await opened.value.openMind("factory-alpha");
  expect(handle.ok).toBe(true);
  if (!handle.ok) return;

  for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    const res = await handle.value.recallContext({
      query: "rule",
      knowledgeReserve: bad,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe("INVALID_INPUT");
  }
  expect(state.recallContextCalls).toHaveLength(0);

  const omitted = await handle.value.recallContext({ query: "rule", maxBytes: 4_096 });
  expect(omitted.ok).toBe(true);
  expect("knowledgeReserve" in (state.recallContextCalls[0] as Record<string, unknown>)).toBe(false);

  const reserved = await handle.value.recallContext({
    query: "rule",
    maxBytes: 4_096,
    knowledgeReserve: 2_048,
  });
  expect(reserved.ok).toBe(true);
  expect((state.recallContextCalls[1] as { knowledgeReserve?: number }).knowledgeReserve).toBe(2_048);
});

test("recallContext fallback honors knowledgeReserve boundaries (0, > maxBytes, small positive)", async () => {
  const verboseRecords = [
    {
      recordId: "mem-1",
      spaceId: "factory-alpha",
      subjectId: "subj_factory-alpha",
      kind: "fact",
      revision: 1,
      scope: {},
      content: { text: "m".repeat(1_000) },
      provenance: {},
      tombstone: null,
      createdAt: "2026-12-25T00:00:00Z",
      updatedAt: "2026-12-25T00:00:00Z",
      extensions: {},
    },
    {
      recordId: "mem-2",
      spaceId: "factory-alpha",
      subjectId: "subj_factory-alpha",
      kind: "fact",
      revision: 1,
      scope: {},
      content: { text: "n".repeat(1_000) },
      provenance: {},
      tombstone: null,
      createdAt: "2026-12-25T00:00:00Z",
      updatedAt: "2026-12-25T00:00:00Z",
      extensions: {},
    },
  ];

  // Case 1: knowledgeReserve: 0 skips knowledgeListPage and preserves native records/totalBytes/truncated.
  const zeroDeps = makeFakeDeps({
    handleOverrides: {
      async recallContext(input) {
        zeroDeps.state.recallContextCalls.push(input);
        return {
          tokensUsed: 2_000,
          records: verboseRecords,
          knowledge: [],
        };
      },
      async knowledgeListPage(options) {
        zeroDeps.state.knowledgeListPageCalls.push(options);
        return {
          entries: [
            {
              entryId: "k-should-skip",
              entryType: "note",
              canonicalName: "k",
              status: "active",
              body: { text: "should not be fetched" },
              modules: {},
              extensions: {},
            },
          ],
          nextCursor: null,
        };
      },
    },
  });
  const zeroClient = await createMindcoreBridge({
    dataDir: "/safe/data",
    scope: { kind: "hub" },
    tenant: "mstar",
    principalId: "hub-admin",
    io: zeroDeps.io,
    native: zeroDeps.native,
  });
  expect(zeroClient.ok).toBe(true);
  if (!zeroClient.ok) return;
  const zeroHandle = await zeroClient.value.openMind("factory-alpha");
  expect(zeroHandle.ok).toBe(true);
  if (!zeroHandle.ok) return;

  const zeroPack = await zeroHandle.value.recallContext({
    query: "rule",
    maxBytes: 2_000,
    knowledgeReserve: 0,
  });
  expect(zeroPack.ok).toBe(true);
  if (!zeroPack.ok) return;
  expect(zeroDeps.state.knowledgeListPageCalls).toHaveLength(0);
  expect(zeroPack.value.records.map((r) => r.recordId)).toEqual(["mem-1", "mem-2"]);
  expect(zeroPack.value.knowledge).toEqual([]);
  expect(zeroPack.value.totalBytes).toBe(2_000);
  expect(zeroPack.value.truncated).toBeUndefined();

  // Case 2: knowledgeReserve > maxBytes clamps knowledgeShare to maxTokens.
  const overDeps = makeFakeDeps({
    handleOverrides: {
      async recallContext(input) {
        overDeps.state.recallContextCalls.push(input);
        return {
          tokensUsed: 2_000,
          records: verboseRecords,
          knowledge: [],
        };
      },
      async knowledgeListPage(options) {
        overDeps.state.knowledgeListPageCalls.push(options);
        return {
          entries: [
            {
              entryId: "k-too-big",
              entryType: "note",
              canonicalName: "big",
              status: "active",
              body: { text: "b".repeat(1_500) },
              modules: {},
              extensions: {},
            },
            {
              entryId: "k-fits",
              entryType: "note",
              canonicalName: "fit",
              status: "active",
              body: { text: "f".repeat(900) },
              modules: {},
              extensions: {},
            },
          ],
          nextCursor: null,
        };
      },
    },
  });
  const overClient = await createMindcoreBridge({
    dataDir: "/safe/data",
    scope: { kind: "hub" },
    tenant: "mstar",
    principalId: "hub-admin",
    io: overDeps.io,
    native: overDeps.native,
  });
  expect(overClient.ok).toBe(true);
  if (!overClient.ok) return;
  const overHandle = await overClient.value.openMind("factory-alpha");
  expect(overHandle.ok).toBe(true);
  if (!overHandle.ok) return;

  const overPack = await overHandle.value.recallContext({
    query: "rule",
    maxBytes: 1_200,
    knowledgeReserve: 5_000,
  });
  expect(overPack.ok).toBe(true);
  if (!overPack.ok) return;
  expect((overDeps.state.recallContextCalls[0] as { knowledgeReserve?: number }).knowledgeReserve).toBe(
    5_000,
  );
  expect(overPack.value.knowledge.map((k) => k.entryId)).toEqual(["k-fits"]);
  expect(overPack.value.totalBytes ?? 0).toBeLessThanOrEqual(1_200);

  // Case 3: small positive knowledgeReserve forbids firstFit from exceeding knowledgeShare.
  const smallDeps = makeFakeDeps({
    handleOverrides: {
      async recallContext(input) {
        smallDeps.state.recallContextCalls.push(input);
        return {
          tokensUsed: 2_000,
          records: verboseRecords,
          knowledge: [],
        };
      },
      async knowledgeListPage(options) {
        smallDeps.state.knowledgeListPageCalls.push(options);
        return {
          entries: [
            {
              entryId: "k-exceeds-reserve",
              entryType: "note",
              canonicalName: "k",
              status: "active",
              body: { text: "x".repeat(400) },
              modules: {},
              extensions: {},
            },
          ],
          nextCursor: null,
        };
      },
    },
  });
  const smallClient = await createMindcoreBridge({
    dataDir: "/safe/data",
    scope: { kind: "hub" },
    tenant: "mstar",
    principalId: "hub-admin",
    io: smallDeps.io,
    native: smallDeps.native,
  });
  expect(smallClient.ok).toBe(true);
  if (!smallClient.ok) return;
  const smallHandle = await smallClient.value.openMind("factory-alpha");
  expect(smallHandle.ok).toBe(true);
  if (!smallHandle.ok) return;

  const smallPack = await smallHandle.value.recallContext({
    query: "rule",
    maxBytes: 2_000,
    knowledgeReserve: 100,
  });
  expect(smallPack.ok).toBe(true);
  if (!smallPack.ok) return;
  expect(smallDeps.state.knowledgeListPageCalls).toEqual([{ limit: 64 }]);
  expect(smallPack.value.knowledge).toEqual([]);
  expect(smallPack.value.records.map((r) => r.recordId)).toEqual(["mem-1", "mem-2"]);
  expect(smallPack.value.totalBytes).toBe(2_000);
});

test("recallContext fallback honors explicit knowledgeReserve when remaining > 0 but < knowledgeReserve", async () => {
  const records = Array.from({ length: 3 }, (_, i) => ({
    recordId: `mem-${i + 1}`,
    spaceId: "factory-alpha",
    subjectId: "subj_factory-alpha",
    kind: "fact",
    revision: 1,
    scope: {},
    content: { text: "r".repeat(1_000) },
    provenance: {},
    tombstone: null,
    createdAt: "2026-12-25T00:00:00Z",
    updatedAt: "2026-12-25T00:00:00Z",
    extensions: {},
  }));

  const { state, io, native } = makeFakeDeps({
    handleOverrides: {
      async recallContext(input) {
        state.recallContextCalls.push(input);
        return {
          tokensUsed: 3_000,
          records,
          knowledge: [],
        };
      },
      async knowledgeListPage(options) {
        state.knowledgeListPageCalls.push(options);
        return {
          entries: [
            {
              entryId: "k-1",
              entryType: "note",
              canonicalName: "k1",
              status: "active",
              body: { text: "a".repeat(898) },
              modules: {},
              extensions: {},
            },
            {
              entryId: "k-2",
              entryType: "note",
              canonicalName: "k2",
              status: "active",
              body: { text: "b".repeat(898) },
              modules: {},
              extensions: {},
            },
          ],
          nextCursor: null,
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

  const packed = await handle.value.recallContext({
    query: "rule",
    maxBytes: 4_096,
    knowledgeReserve: 2_048,
  });
  expect(packed.ok).toBe(true);
  if (!packed.ok) return;
  expect(state.knowledgeListPageCalls).toEqual([{ limit: 64 }]);
  // Knowledge fills to 1,800B (> remaining 1,096B and <= reserve 2,048B) instead of stopping at 900B.
  expect(packed.value.knowledge.map((k) => k.entryId)).toEqual(["k-1", "k-2"]);
  // Records are trimmed from 3 (3,000B) to 2 (2,000B) so totalBytes stays within maxBytes.
  expect(packed.value.records.map((r) => r.recordId)).toEqual(["mem-1", "mem-2"]);
  expect(packed.value.totalBytes).toBe(3_800);
  expect(packed.value.totalBytes ?? 0).toBeLessThanOrEqual(4_096);
  expect(packed.value.truncated).toBe(true);
});

async function seedKnowledgeFacts(
  handle: MindcoreHandlePort,
  runId: string,
  facts: readonly string[],
): Promise<void> {
  const doc = `Policy (2026-12-27).\n${facts.join("\n")}\nEnd policy.`;
  const started = await handle.startIngest({
    runId,
    content: doc,
    source: `docs/${runId}.md`,
    title: runId,
  });
  expect(started.ok).toBe(true);
  if (!started.ok) return;
  for (let i = 0; i < 16; i += 1) {
    const step = await handle.ingestStep(runId);
    expect(step.ok).toBe(true);
    if (!step.ok) return;
    if (step.value.kind === "completed") return;
    if (step.value.kind !== "request") return;
    const req = step.value.request;
    let output: unknown;
    if (req.role === "access") {
      output = { access: "learned", anchors: ["Policy (2026-12-27)."], date_quote: "2026-12-27" };
    } else if (req.role === "extractor") {
      output = {
        claims: facts.map((fact) => ({
          family: "knowledge",
          kind: "note",
          text: fact,
          as_of: "2026-12-27",
          facts: [fact],
          prior: [],
        })),
      };
    } else if (req.role === "reviewer") {
      const payload = JSON.parse(String(req.payload)) as { claims?: unknown[] };
      const count = payload.claims?.length ?? 0;
      output = {
        decisions: Array.from({ length: count }, (_, index) => ({
          index,
          action: "accept",
          reason: "grounded",
          kind: null,
          content: null,
        })),
      };
    } else if (req.role === "synthesis") {
      output = { judgments: [] };
    } else {
      throw new Error(`Unexpected ingest role: ${req.role}`);
    }
    const ans = await handle.ingestAnswer(runId, {
      callId: req.callId,
      role: req.role,
      output,
    });
    expect(ans.ok).toBe(true);
    if (!ans.ok) return;
  }
  throw new Error(`Ingest ${runId} did not complete within 16 steps`);
}

test("live mindcore-nshm wire contract round-trip (skipped when process.dataDir is null)", async () => {
  if (process.dataDir === null) {
    console.log("SKIP live mindcore-nshm wire-contract test: process.dataDir is null");
    return;
  }

  const testRoot = `${process.dataDir}/hub/mind/.wire-contract-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
  let clientClosed = false;
  try {
    const opened = await createMindcoreBridge({
      dataDir: testRoot,
      scope: { kind: "hub" },
      tenant: "wire-test",
      principalId: "hub-admin",
      mode: "read_write",
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    try {
      const created = await opened.value.createMind({
        mindId: "wire-mind",
        label: "Wire Contract Mind",
      });
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      const profile = await opened.value.saveProfile("wire-mind", {
        name: "Wire Contract Mind",
        tags: ["wire-test"],
        description: "Live wire-contract verification",
        aliases: ["wire"],
      });
      expect(profile.ok).toBe(true);
      if (!profile.ok) return;

      const handleRes = await opened.value.openMind("wire-mind");
      expect(handleRes.ok).toBe(true);
      if (!handleRes.ok) return;

      const captureRes = await handleRes.value.capture({
        idempotencyKey: "wire-cap-1",
        content: "Live wire contract literal C1-TOKEN-99",
        sourceAnchor: { sourceId: "src-wire-1", start: 0, end: 18 },
      });
      expect(captureRes.ok).toBe(true);
      if (!captureRes.ok) return;

      const candidateIds = (captureRes.value as { candidateIds?: string[] }).candidateIds ?? [];
      if (candidateIds.length > 0) {
        const reviewRes = await handleRes.value.review({
          candidateId: candidateIds[0]!,
          decision: "promote",
          payload: { idempotencyKey: "wire-rev-1" },
        });
        expect(reviewRes.ok).toBe(true);
      }

      const recordsRes = await handleRes.value.listProfileRecords({ limit: 20 });
      expect(recordsRes.ok).toBe(true);

      const recalled = await handleRes.value.recallContext({
        query: "C1-TOKEN-99",
        selectionMode: "subject_all",
      });
      expect(recalled.ok).toBe(true);

      const page = await handleRes.value.knowledgeListPage({ limit: 16 });
      expect(page.ok).toBe(true);

      const handleClose = await handleRes.value.close();
      expect(handleClose.ok).toBe(true);
    } finally {
      const closed = await opened.value.close();
      clientClosed = closed.ok;
      expect(closed.ok).toBe(true);
    }
    expect(clientClosed).toBe(true);
  } finally {
    await removeTree(testRoot);
  }
});

test("live mindcore-nshm 0.3.0 regression: extensions persistence round-trip (skipped when process.dataDir is null)", async () => {
  if (process.dataDir === null) {
    console.log("SKIP live mindcore-nshm extensions regression: process.dataDir is null");
    return;
  }

  const testRoot = `${process.dataDir}/hub/mind/.rc2-ext-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
  try {
    const opened = await createMindcoreBridge({
      dataDir: testRoot,
      scope: { kind: "hub" },
      tenant: "wire-test",
      principalId: "hub-admin",
      mode: "read_write",
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    try {
      const created = await opened.value.createMind({
        mindId: "ext-mind",
        label: "Extensions Regression Mind",
      });
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      const profile = await opened.value.saveProfile("ext-mind", {
        name: "Extensions Regression Mind",
        tags: ["rc2"],
        description: "Verify nested extensions.mindcore round-trip",
        aliases: ["ext"],
      });
      expect(profile.ok).toBe(true);
      if (!profile.ok) return;

      const handleRes = await opened.value.openMind("ext-mind");
      expect(handleRes.ok).toBe(true);
      if (!handleRes.ok) return;

      const capText = "Extensions round-trip payload EXT-MARKER-42";
      const captureRes = await handleRes.value.capture({
        idempotencyKey: "rc2-ext-cap-1",
        content: capText,
        sourceAnchor: { sourceId: "docs/ext-src-1", start: 0, end: 20 },
        extensions: {
          viewer: { pinned: true, color: "amber" },
          mindcore: { tag: "ext-roundtrip" },
        },
      });
      expect(captureRes.ok).toBe(true);
      if (!captureRes.ok) return;

      const candidateIds = (captureRes.value as { candidateIds?: string[] }).candidateIds ?? [];
      expect(candidateIds.length).toBeGreaterThan(0);

      const reviewRes = await handleRes.value.review({
        candidateId: candidateIds[0]!,
        decision: "promote",
        payload: { idempotencyKey: "rc2-ext-rev-1" },
      });
      expect(reviewRes.ok).toBe(true);

      const listed = await handleRes.value.listProfileRecords({ limit: 20 });
      expect(listed.ok).toBe(true);
      if (!listed.ok) return;
      expect(listed.value.length).toBeGreaterThan(0);
      const expectedMindcoreExt = {
        tag: "ext-roundtrip",
        source_id: "docs/ext-src-1",
        quote_span: { start: 0, end: 20 },
      };
      const listedExt = listed.value[0]!.extensions as {
        viewer?: { pinned?: boolean; color?: string };
        mindcore?: Record<string, unknown>;
      };
      expect(listedExt.viewer).toEqual({ pinned: true, color: "amber" });
      expect(listedExt.mindcore).toEqual(expectedMindcoreExt);

      const recalled = await handleRes.value.recallContext({
        query: "EXT-MARKER-42",
        selectionMode: "subject_all",
        includeKnowledgeFallback: false,
      });
      expect(recalled.ok).toBe(true);
      if (!recalled.ok) return;
      expect(recalled.value.records.length).toBeGreaterThan(0);
      const recalledExt = recalled.value.records[0]!.extensions as {
        viewer?: { pinned?: boolean; color?: string };
        mindcore?: Record<string, unknown>;
      };
      expect(recalledExt.viewer).toEqual({ pinned: true, color: "amber" });
      expect(recalledExt.mindcore).toEqual(expectedMindcoreExt);

      const handleClose = await handleRes.value.close();
      expect(handleClose.ok).toBe(true);
    } finally {
      const closed = await opened.value.close();
      expect(closed.ok).toBe(true);
    }
  } finally {
    await removeTree(testRoot);
  }
});

test("live mindcore-nshm 0.3.0 regression: recallContext 50/50 split and explicit knowledgeReserve (skipped when process.dataDir is null)", async () => {
  if (process.dataDir === null) {
    console.log("SKIP live mindcore-nshm knowledgeReserve regression: process.dataDir is null");
    return;
  }

  const testRoot = `${process.dataDir}/hub/mind/.rc2-reserve-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
  try {
    const opened = await createMindcoreBridge({
      dataDir: testRoot,
      scope: { kind: "hub" },
      tenant: "wire-test",
      principalId: "hub-admin",
      mode: "read_write",
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    try {
      const created = await opened.value.createMind({
        mindId: "reserve-mind",
        label: "Budget Reserve Mind",
      });
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      const profile = await opened.value.saveProfile("reserve-mind", {
        name: "Budget Reserve Mind",
        tags: ["rc2"],
        description: "Verify native 50/50 split and knowledgeReserve",
        aliases: ["reserve"],
      });
      expect(profile.ok).toBe(true);
      if (!profile.ok) return;

      const handleRes = await opened.value.openMind("reserve-mind");
      expect(handleRes.ok).toBe(true);
      if (!handleRes.ok) return;

      // Seed 4 active Knowledge entries via startIngest so Knowledge and Memory genuinely contend.
      const kFacts = Array.from(
        { length: 4 },
        (_, i) => `reserve-knowledge-${i} ${"k".repeat(900)}`,
      );
      const doc = `Alpha reserve policy (2026-12-26).\n${kFacts.join("\n")}\nEnd policy.`;
      const started = await handleRes.value.startIngest({
        runId: "rc2-kr-ing-1",
        content: doc,
        source: "docs/reserve-policy.md",
        title: "reserve-policy",
      });
      expect(started.ok).toBe(true);
      if (!started.ok) return;

      let ingestCompleted = false;
      for (let i = 0; i < 16; i += 1) {
        const step = await handleRes.value.ingestStep("rc2-kr-ing-1");
        expect(step.ok).toBe(true);
        if (!step.ok) return;
        if (step.value.kind === "completed") {
          ingestCompleted = true;
          break;
        }
        expect(step.value.kind).toBe("request");
        if (step.value.kind !== "request") return;

        const req = step.value.request;
        let output: unknown;
        if (req.role === "access") {
          output = {
            access: "learned",
            anchors: ["Alpha reserve policy (2026-12-26)."],
            date_quote: "2026-12-26",
          };
        } else if (req.role === "extractor") {
          output = {
            claims: kFacts.map((fact) => ({
              family: "knowledge",
              kind: "note",
              text: fact,
              as_of: "2026-12-26",
              facts: [fact],
              prior: [],
            })),
          };
        } else if (req.role === "reviewer") {
          const payload = JSON.parse(String(req.payload)) as { claims?: unknown[] };
          const count = payload.claims?.length ?? 0;
          output = {
            decisions: Array.from({ length: count }, (_, index) => ({
              index,
              action: "accept",
              reason: "grounded",
              kind: null,
              content: null,
            })),
          };
        } else if (req.role === "synthesis") {
          output = { judgments: [] };
        } else {
          throw new Error(`Unexpected ingest role: ${req.role}`);
        }
        const ans = await handleRes.value.ingestAnswer("rc2-kr-ing-1", {
          callId: req.callId,
          role: req.role,
          output,
        });
        expect(ans.ok).toBe(true);
        if (!ans.ok) return;
      }
      expect(ingestCompleted).toBe(true);

      const seededKnowledge = await handleRes.value.knowledgeListPage({ limit: 16 });
      expect(seededKnowledge.ok).toBe(true);
      if (!seededKnowledge.ok) return;
      expect(seededKnowledge.value.entries.length).toBeGreaterThanOrEqual(5);

      // Seed verbose memory records exceeding the 4,096B tight recall budget.
      for (let i = 0; i < 6; i += 1) {
        const cap = await handleRes.value.capture({
          idempotencyKey: `rc2-kr-cap-${i}`,
          content: `reserve-record-${i} ${"m".repeat(950)}`,
          sourceAnchor: { sourceId: `docs/kr-${i}`, start: 0, end: 16 },
        });
        expect(cap.ok).toBe(true);
        if (!cap.ok) return;
        const ids = (cap.value as { candidateIds?: string[] }).candidateIds ?? [];
        expect(ids.length).toBeGreaterThan(0);
        const rev = await handleRes.value.review({
          candidateId: ids[0]!,
          decision: "promote",
          payload: { idempotencyKey: `rc2-kr-rev-${i}` },
        });
        expect(rev.ok).toBe(true);
      }

      const maxBytes = 4_096;

      // Default 50/50 split (no JS fallback): neither knowledge nor memory starves.
      const defaultPack = await handleRes.value.recallContext({
        query: "reserve",
        maxBytes,
        includeKnowledgeFallback: false,
      });
      expect(defaultPack.ok).toBe(true);
      if (!defaultPack.ok) return;
      expect(defaultPack.value.knowledge.length).toBeGreaterThan(0);
      expect(defaultPack.value.records.length).toBeGreaterThan(0);
      expect(defaultPack.value.totalBytes ?? 0).toBeLessThanOrEqual(maxBytes);

      // Explicit knowledgeReserve = maxBytes guarantees Knowledge priority first.
      const knowledgeFirst = await handleRes.value.recallContext({
        query: "reserve",
        maxBytes,
        knowledgeReserve: maxBytes,
        includeKnowledgeFallback: false,
      });
      expect(knowledgeFirst.ok).toBe(true);
      if (!knowledgeFirst.ok) return;
      expect(knowledgeFirst.value.knowledge.length).toBeGreaterThan(0);
      expect(knowledgeFirst.value.totalBytes ?? 0).toBeLessThanOrEqual(maxBytes);

      // Explicit knowledgeReserve = 0 gives Memory priority first.
      const memoryFirst = await handleRes.value.recallContext({
        query: "reserve",
        maxBytes,
        knowledgeReserve: 0,
        includeKnowledgeFallback: false,
      });
      expect(memoryFirst.ok).toBe(true);
      if (!memoryFirst.ok) return;
      expect(memoryFirst.value.totalBytes ?? 0).toBeLessThanOrEqual(maxBytes);

      // Strict, non-tautological separation proving reserve shifts budget between slots.
      expect(knowledgeFirst.value.knowledge.length).toBeGreaterThan(
        memoryFirst.value.knowledge.length,
      );
      expect(memoryFirst.value.records.length).toBeGreaterThan(
        knowledgeFirst.value.records.length,
      );
      expect(knowledgeFirst.value.knowledge.length).toBeGreaterThan(
        defaultPack.value.knowledge.length,
      );
      expect(memoryFirst.value.records.length).toBeGreaterThan(
        defaultPack.value.records.length,
      );

      const handleClose = await handleRes.value.close();
      expect(handleClose.ok).toBe(true);
    } finally {
      const closed = await opened.value.close();
      expect(closed.ok).toBe(true);
    }
  } finally {
    await removeTree(testRoot);
  }
});

test("live mindcore-nshm 0.3.0 regression: recallContext ranks knowledge by CJK+ASCII relevance (skipped when process.dataDir is null)", async () => {
  if (process.dataDir === null) {
    console.log("SKIP live mindcore-nshm CJK relevance regression: process.dataDir is null");
    return;
  }

  const testRoot = `${process.dataDir}/hub/mind/.rc3-cjk-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
  try {
    const opened = await createMindcoreBridge({
      dataDir: testRoot,
      scope: { kind: "hub" },
      tenant: "wire-test",
      principalId: "hub-admin",
      mode: "read_write",
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    try {
      const created = await opened.value.createMind({
        mindId: "cjk-mind",
        label: "CJK Relevance Mind",
      });
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      const profile = await opened.value.saveProfile("cjk-mind", {
        name: "CJK Relevance Mind",
        tags: ["rc3"],
        description: "Verify CJK+ASCII relevance ordering",
        aliases: ["cjk"],
      });
      expect(profile.ok).toBe(true);
      if (!profile.ok) return;

      const handleRes = await opened.value.openMind("cjk-mind");
      expect(handleRes.ok).toBe(true);
      if (!handleRes.ok) return;

      // The matching fact is not first in document order so ranking is proven.
      await seedKnowledgeFacts(handleRes.value, "rc3-cjk-ing-1", [
        "部署流程 deploy-beta 仅需灰度检查",
        "回滚策略 rollback-alpha 必须保留审计日志",
        "预算审批 budget-gamma 需要财务确认",
      ]);

      const recalled = await handleRes.value.recallContext({
        query: "回滚 rollback-alpha",
        maxBytes: 4_096,
        includeKnowledgeFallback: false,
      });
      expect(recalled.ok).toBe(true);
      if (!recalled.ok) return;
      expect(recalled.value.knowledge.length).toBeGreaterThanOrEqual(3);
      expect(recalled.value.knowledge[0]?.content).toContain("rollback-alpha");
      expect(recalled.value.knowledge[0]?.content).toContain("回滚");

      const handleClose = await handleRes.value.close();
      expect(handleClose.ok).toBe(true);
    } finally {
      const closed = await opened.value.close();
      expect(closed.ok).toBe(true);
    }
  } finally {
    await removeTree(testRoot);
  }
});

test("live mindcore-nshm 0.3.0 regression: listCandidates, assembleMindFrame, supersedeKnowledge, revokeKnowledge (skipped when process.dataDir is null)", async () => {
  if (process.dataDir === null) {
    console.log("SKIP live mindcore-nshm 0.3.0 API regression: process.dataDir is null");
    return;
  }

  const testRoot = `${process.dataDir}/hub/mind/.rc3-api-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
  try {
    const opened = await createMindcoreBridge({
      dataDir: testRoot,
      scope: { kind: "hub" },
      tenant: "wire-test",
      principalId: "hub-admin",
      mode: "read_write",
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    try {
      const created = await opened.value.createMind({
        mindId: "api-mind",
        label: "API 0.3.0 Mind",
      });
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      const profile = await opened.value.saveProfile("api-mind", {
        name: "API 0.3.0 Mind",
        tags: ["rc3"],
        description: "Verify 0.3.0 methods end to end",
        aliases: ["api"],
      });
      expect(profile.ok).toBe(true);
      if (!profile.ok) return;

      const handleRes = await opened.value.openMind("api-mind");
      expect(handleRes.ok).toBe(true);
      if (!handleRes.ok) return;
      const handle = handleRes.value;

      // listCandidates: capture defaults to subj_${mindId}; default listing finds it pending.
      const captured = await handle.capture({
        idempotencyKey: "rc3-api-cap-1",
        content: "Candidate payload MIND-API-MARKER-1",
      });
      expect(captured.ok).toBe(true);
      if (!captured.ok) return;
      const capturedIds = capturedCandidateIds(captured.value);
      expect(capturedIds.length).toBeGreaterThan(0);

      const pending = await handle.listCandidates?.({ status: "pending", limit: 10 });
      expect(pending?.ok).toBe(true);
      if (!pending?.ok) return;
      expect(pending.value.candidates.map((c) => c.candidateId)).toContain(capturedIds[0]!);
      const pendingView = pending.value.candidates.find((c) => c.candidateId === capturedIds[0]!);
      expect(pendingView?.status).toBe("pending");
      expect(pendingView?.subjectId).toBe("subj_api-mind");

      const promoted = await handle.review({
        candidateId: capturedIds[0]!,
        decision: "promote",
        payload: { idempotencyKey: "rc3-api-rev-1" },
      });
      expect(promoted.ok).toBe(true);
      const consumed = await handle.listCandidates?.({ status: "consumed", limit: 10 });
      expect(consumed?.ok).toBe(true);
      if (!consumed?.ok) return;
      expect(consumed.value.candidates.map((c) => c.candidateId)).toContain(capturedIds[0]!);

      // assembleMindFrame returns a deterministic frame with token meter accounting.
      const frame = await handle.assembleMindFrame?.({
        recall: {
          subject: "subj_api-mind",
          selection: { mode: "subject_all" },
          maxItems: 10,
        },
        counterpartyId: "foreman-1",
        sceneCtx: "scene context for frame",
        retrieval: { text: "frame", k: 5, perDocumentCap: 2 },
        budget: 2048,
        now: new Date().toISOString(),
      });
      expect(frame?.ok).toBe(true);
      if (!frame?.ok) return;
      expect(frame.value.m0.length).toBeGreaterThan(0);
      expect(Array.isArray(frame.value.m2)).toBe(true);
      expect(frame.value.completenessFlags.tokenMeter.total).toBe(2048);

      // supersedeKnowledge / revokeKnowledge over seeded knowledge entries.
      await seedKnowledgeFacts(handle, "rc3-api-ing-1", [
        "知识保留 policy-one 内容",
        "知识退役 policy-two 内容",
      ]);
      const page = await handle.knowledgeListPage({ limit: 16 });
      expect(page.ok).toBe(true);
      if (!page.ok) return;
      const entries = page.value.entries.filter(
        (entry) => entry.content.includes("policy-one") || entry.content.includes("policy-two"),
      );
      expect(entries.length).toBe(2);
      const first = entries.find((entry) => entry.content.includes("policy-one"));
      const second = entries.find((entry) => entry.content.includes("policy-two"));
      if (!first || !second) return;
      expect(typeof first.revision).toBe("number");
      if (typeof first.revision !== "number") return;

      const superseded = await handle.supersedeKnowledge?.({
        entryId: first.entryId,
        expectedBaseRevision: first.revision,
        supersedingEntryId: second.entryId,
      });
      expect(superseded?.ok).toBe(true);
      if (!superseded?.ok) return;
      expect(superseded.value.entryId).toBe(first.entryId);
      expect(superseded.value.supersededBy).toBe(second.entryId);
      expect(superseded.value.replayed).toBe(false);

      const revoked = await handle.revokeKnowledge?.({ entryId: second.entryId });
      expect(revoked?.ok).toBe(true);
      if (!revoked?.ok) return;
      expect(revoked.value.entryId).toBe(second.entryId);
      expect(revoked.value.supersededBy).toBeNull();

      const handleClose = await handle.close();
      expect(handleClose.ok).toBe(true);
    } finally {
      const closed = await opened.value.close();
      expect(closed.ok).toBe(true);
    }
  } finally {
    await removeTree(testRoot);
  }
});

test("live mindcore-nshm 0.3.0 regression: auto shared_sqlite Option 2a pure-SQLite review and fail-closed startIngest (skipped when process.dataDir is null)", async () => {
  if (process.dataDir === null) {
    console.log("SKIP live mindcore-nshm shared_sqlite regression: process.dataDir is null");
    return;
  }

  const testRoot = `${process.dataDir}/hub/mind/.rc2-shared-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
  try {
    const primary = await createMindcoreBridge({
      dataDir: testRoot,
      scope: { kind: "hub" },
      tenant: "wire-test",
      principalId: "hub-admin",
      mode: "read_write",
    });
    expect(primary.ok).toBe(true);
    if (!primary.ok) return;

    try {
      expect(primary.value.accessMode()).toBe("read_write");
      const created = await primary.value.createMind({
        mindId: "shared-mind",
        label: "Shared SQLite Mind",
      });
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      const profile = await primary.value.saveProfile("shared-mind", {
        name: "Shared SQLite Mind",
        tags: ["rc2", "shared_sqlite"],
        description: "Verify Route A-lite shared_sqlite concurrent writes",
        aliases: ["shared"],
      });
      expect(profile.ok).toBe(true);
      if (!profile.ok) return;

      const secondary = await createMindcoreBridge({
        dataDir: testRoot,
        scope: { kind: "hub" },
        tenant: "wire-test",
        principalId: "hub-admin",
        mode: "auto",
      });
      expect(secondary.ok).toBe(true);
      if (!secondary.ok) return;

      try {
        expect(secondary.value.accessMode()).toBe("shared_sqlite");
        const primHandleRes = await primary.value.openMind("shared-mind");
        expect(primHandleRes.ok).toBe(true);
        if (!primHandleRes.ok) return;

        const secHandleRes = await secondary.value.openMind("shared-mind");
        expect(secHandleRes.ok).toBe(true);
        if (!secHandleRes.ok) {
          await primHandleRes.value.close();
          return;
        }

        try {
          // Concurrent pure SQLite atomic writes (`capture`) succeed on both primary and secondary.
          const [primCapRes, secCapRes] = await Promise.all([
            primHandleRes.value.capture({
              idempotencyKey: "rc2-shared-prim-cap-1",
              content: "Primary concurrent capture marker PRIMARY-CONCURRENT-1",
              sourceAnchor: { sourceId: "docs/shared-prim-1", start: 0, end: 20 },
            }),
            secHandleRes.value.capture({
              idempotencyKey: "rc2-shared-sec-cap-1",
              content: "Secondary concurrent capture marker SECONDARY-CONCURRENT-2",
              sourceAnchor: { sourceId: "docs/shared-sec-1", start: 0, end: 20 },
            }),
          ]);
          expect(primCapRes.ok).toBe(true);
          expect(secCapRes.ok).toBe(true);
          if (!primCapRes.ok || !secCapRes.ok) return;

          const primCandidateIds = capturedCandidateIds(primCapRes.value);
          const secCandidateIds = capturedCandidateIds(secCapRes.value);
          expect(primCandidateIds.length).toBeGreaterThan(0);
          expect(secCandidateIds.length).toBeGreaterThan(0);

          // Option 2a: auto omits journalDir, so shared_sqlite executes pure-SQLite
          // review atomically on the secondary handle.
          const secRevRes = await secHandleRes.value.review({
            candidateId: secCandidateIds[0]!,
            decision: "promote",
            payload: { idempotencyKey: "rc2-shared-sec-rev-1" },
          });
          expect(secRevRes.ok).toBe(true);

          // Journaled multi-step ingest writes still fail closed on secondary.
          const ingRes = await secHandleRes.value.startIngest({
            runId: "rc2-shared-ing-1",
            content: "Blocked ingest under shared_sqlite",
          });
          expect(ingRes.ok).toBe(false);
          if (!ingRes.ok) {
            expect(ingRes.code).toBe("READ_ONLY_SECONDARY");
          }

          // Primary promotes its candidate and reads both back to prove shared visibility.
          const primRevPrim = await primHandleRes.value.review({
            candidateId: primCandidateIds[0]!,
            decision: "promote",
            payload: { idempotencyKey: "rc2-shared-prim-rev-1" },
          });
          expect(primRevPrim.ok).toBe(true);

          const visible = await primHandleRes.value.listProfileRecords({ limit: 50 });
          expect(visible.ok).toBe(true);
          if (!visible.ok) return;
          const contents = visible.value.map((r) => r.content);
          expect(contents.some((c) => c.includes("PRIMARY-CONCURRENT-1"))).toBe(true);
          expect(contents.some((c) => c.includes("SECONDARY-CONCURRENT-2"))).toBe(true);
        } finally {
          const secHandleClose = await secHandleRes.value.close();
          const primHandleClose = await primHandleRes.value.close();
          expect(secHandleClose.ok).toBe(true);
          expect(primHandleClose.ok).toBe(true);
        }
      } finally {
        const secClosed = await secondary.value.close();
        expect(secClosed.ok).toBe(true);
      }
    } finally {
      const primClosed = await primary.value.close();
      expect(primClosed.ok).toBe(true);
    }
  } finally {
    await removeTree(testRoot);
  }
});
