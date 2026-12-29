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
import type { MindcoreClientPort, MindcoreHandlePort } from "../../../packages/hub/src/mindcore-port.ts";
import {
  borrowMindcoreWrite,
  createMindcoreBridge,
  type MindcoreBridgeIo,
  type MindcoreBridgeOptions,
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
  listRetiredKnowledgeCalls: unknown[];
  knowledgeHistoryCalls: unknown[];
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
  updateRecordCalls: unknown[];
  deleteRecordCalls: unknown[];
  reviewOrder: string[];
  accessMode: "read_write" | "shared_sqlite" | "read_only";
}

interface FakeDeps {
  readonly state: FakeState;
  readonly io: MindcoreBridgeIo;
  readonly native: MindcoreNativeBinding;
}

function makeFakeDeps(overrides?: {
  refusal?: ReturnType<MindcoreNativeBinding["parseRefusal"]>;
  steps?: unknown[];
  handleOverrides?: Partial<MindcoreNativeHandle>;
  mkdirError?: Error;
}): FakeDeps {
  const state: FakeState = {
    mkdirCalls: [],
    openCalls: [],
    recordsListCalls: [],
    recallContextCalls: [],
    knowledgeListPageCalls: [],
    listRetiredKnowledgeCalls: [],
    knowledgeHistoryCalls: [],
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
    updateRecordCalls: [],
    deleteRecordCalls: [],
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
          retrievalReadiness: { lexical: "served", vector: "unavailable", truncated: 2 },
        },
        watermark: input.watermark ?? { v: 1 },
        hostExtKeys: ["correlation_id"],
        cognition: { carrierEntryId: "carrier-1", version: 4 },
        facts: [{ entryId: "k-fact", canonicalName: "fact one", body: { text: "fact body" } }],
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
    async listRetiredKnowledge(limit, cursor) {
      state.listRetiredKnowledgeCalls.push(
        cursor === undefined ? { limit } : { limit, cursor },
      );
      return {
        entries: [
          {
            entryId: "k-retired",
            revision: 4,
            supersededBy: "k-successor",
            revokedAt: null,
            entry: {
              entryId: "k-retired",
              entryType: "note",
              canonicalName: "retired note",
              status: "superseded",
              revision: 4,
              body: { text: "retired body" },
              modules: {},
              extensions: {},
            },
          },
        ],
        nextCursor: "retired-cursor-2",
      };
    },
    async knowledgeHistory(entryId) {
      state.knowledgeHistoryCalls.push(entryId);
      return {
        entryId,
        nodes: [
          {
            entryId,
            revision: 2,
            supersededBy: "k-successor",
            revokedAt: null,
            entry: {
              entryId,
              entryType: "note",
              canonicalName: "history node",
              status: "superseded",
              revision: 2,
              body: { text: "history body" },
              modules: {},
              extensions: {},
            },
            revisions: [1, 2],
          },
        ],
        cycle: false,
        truncated: true,
      };
    },
    async updateRecord(input) {
      state.updateRecordCalls.push(input);
      return {
        recordId: input.recordId,
        revision: input.expectedRevision + 1,
        receipt: {
          receiptId: `rcpt-upd-${input.recordId}`,
          idempotencyKey: input.idempotencyKey,
          requestDigest: "digest-upd",
          operation: "memory.records.update",
          state: "committed",
          principalId: "hub-admin",
          mindId: "factory-alpha",
          createdAt: "2026-12-28T00:00:00Z",
          completedAt: "2026-12-28T00:00:01Z",
        },
      };
    },
    async deleteRecord(input) {
      state.deleteRecordCalls.push(input);
      return {
        recordId: input.recordId,
        tombstoned: true,
        receipt: {
          receiptId: `rcpt-del-${input.recordId}`,
          idempotencyKey: input.idempotencyKey,
          requestDigest: "digest-del",
          operation: "memory.records.delete",
          state: "committed",
          principalId: "hub-admin",
          mindId: "factory-alpha",
          createdAt: "2026-12-28T00:00:00Z",
          completedAt: "2026-12-28T00:00:01Z",
        },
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

type BridgeOptions = Pick<Partial<MindcoreBridgeOptions>, "scope" | "mode" | "maxIngestOutputBytes">;

async function openResult(deps: FakeDeps, options: BridgeOptions = {}) {
  const opened = await createMindcoreBridge({
    dataDir: "/safe/data",
    scope: { kind: "hub" },
    tenant: "mstar",
    principalId: "hub-admin",
    io: deps.io,
    native: deps.native,
    ...options,
  });
  return { state: deps.state, opened };
}

async function openFromDeps(deps: FakeDeps, options: BridgeOptions = {}) {
  const { state, opened } = await openResult(deps, options);
  expect(opened.ok).toBe(true);
  if (!opened.ok) throw new Error("bridge open failed");
  const handle = await opened.value.openMind("factory-alpha");
  expect(handle.ok).toBe(true);
  if (!handle.ok) throw new Error("openMind failed");
  return { state, client: opened.value, handle: handle.value };
}

async function openHandle(
  overrides: Parameters<typeof makeFakeDeps>[0] = {},
  options: BridgeOptions = {},
) {
  return openFromDeps(makeFakeDeps(overrides), options);
}

test("borrowMindcoreWrite opens read_write, runs the write, and closes even on throw", async () => {
  const deps = makeFakeDeps();
  let closed = 0;
  const native: MindcoreNativeBinding = {
    async open(options) {
      const client = await deps.native.open(options);
      return {
        ...client,
        async close() {
          closed += 1;
        },
      };
    },
    parseRefusal: (error) => deps.native.parseRefusal(error),
  };
  const ok = await borrowMindcoreWrite(
    {
      dataDir: "/safe/data",
      scope: { kind: "hub" },
      tenant: "mstar",
      principalId: "hub-admin",
      io: deps.io,
      native,
    },
    async (client) => client.accessMode(),
  );
  expect(ok).toEqual({ ok: true, value: "read_write" });
  expect(closed).toBe(1);
  const threw = await borrowMindcoreWrite(
    {
      dataDir: "/safe/data",
      scope: { kind: "hub" },
      tenant: "mstar",
      principalId: "hub-admin",
      io: deps.io,
      native,
    },
    async () => {
      throw new Error("write failed");
    },
  );
  expect(threw.ok).toBe(false);
  if (!threw.ok) expect(threw.code).toBe("INTERNAL_ERROR");
  expect(closed).toBe(2);
  const modes = deps.state.openCalls.map((call) => {
    if (typeof call !== "object" || call === null || !("mode" in call)) return undefined;
    return call.mode;
  });
  expect(modes.every((mode) => mode === "read_write")).toBe(true);
});

test("rejects scope escapes before calling mkdir or MindcoreClient.open", async () => {
  const { state, opened } = await openResult(makeFakeDeps(), { scope: { kind: "factory", factoryId: "../escape" } });
  expect(opened.ok).toBe(false);
  if (!opened.ok) expect(opened.code).toBe("SCOPE_DENIED");
  expect(state.mkdirCalls.length).toBe(0);
  expect(state.openCalls.length).toBe(0);
});

test("read_write and omitted modes pre-create journalDir and pass it to MindcoreClient.open", async () => {
  for (const mode of ["read_write", undefined] as const) {
    const { state, opened } = await openResult(makeFakeDeps(), {
      scope: { kind: "factory", factoryId: "alpha" },
      ...(mode === undefined ? {} : { mode }),
    });
    expect(opened.ok).toBe(true);
    expect(state.mkdirCalls).toEqual([
      { path: "/safe/data/factories/alpha/mind/journal", recursive: true },
    ]);
    expect(state.openCalls).toEqual([
      {
        authorityRoot: "/safe/data/factories/alpha/mind",
        tenant: "mstar",
        principalId: "hub-admin",
        journalDir: "/safe/data/factories/alpha/mind/journal",
        ...(mode === undefined ? {} : { mode }),
      },
    ]);
  }
});

test("read_only and auto open without io.mkdir and omit journalDir", async () => {
  for (const mode of ["read_only", "auto"] as const) {
    const { state, opened } = await openResult(makeFakeDeps(), {
      scope: { kind: "factory", factoryId: "alpha" },
      mode,
    });
    expect(opened.ok).toBe(true);
    expect(state.mkdirCalls).toEqual([]);
    expect(state.openCalls).toEqual([
      { authorityRoot: "/safe/data/factories/alpha/mind", tenant: "mstar", principalId: "hub-admin", mode },
    ]);
  }
});

test("returns JOURNAL_DIR_REQUIRED when mkdir fails without calling open", async () => {
  const { state, opened } = await openResult(makeFakeDeps({ mkdirError: new Error("EACCES /secret") }));
  expect(opened.ok).toBe(false);
  if (!opened.ok) {
    expect(opened.code).toBe("JOURNAL_DIR_REQUIRED");
    expect(opened.message.includes("/secret")).toBe(false);
  }
  expect(state.openCalls.length).toBe(0);
});

test("listProfileRecords uses profileSubject: true without subjectId and filters superseded records", async () => {
  const { state, handle } = await openHandle();
  const records = await handle.listProfileRecords({ limit: 25 });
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
  const { state, handle } = await openHandle({}, { scope: { kind: "factory", factoryId: "alpha" } });
  const filtered = await handle.recallContext({ query: "rule", maxBytes: 4096 });
  expect(filtered.ok).toBe(true);
  if (!filtered.ok) return;
  expect((state.recallContextCalls[0] as { maxTokens: number }).maxTokens).toBe(4096);
  expect((state.recallContextCalls[0] as { recall: { subject: string } }).recall.subject).toBe(
    "subj_factory-alpha",
  );
  expect(filtered.value.records.map((r) => r.recordId)).toEqual(["r-live"]);
  expect(filtered.value.knowledge.map((k) => k.entryId)).toEqual(["k-live"]);

  const ranked = await handle.recallContext({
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
  const { state, handle } = await openHandle();
  await Promise.all([
    handle.review({ candidateId: "c1", decision: "accept" }),
    handle.review({ candidateId: "c2", decision: "accept" }),
    handle.absorb({ payload: { idempotencyKey: "a1", text: "note" } }),
    handle.adopt({ sourceMindId: "hub", entryId: "e1" }),
  ]);
  expect(state.reviewOrder).toEqual([
    "start:c1", "end:c1", "start:c2", "end:c2",
    "start:absorb:a1", "end:absorb:a1", "start:adopt:e1", "end:adopt:e1",
  ]);
});

test("I-000491: rejects non-object extensions for capture and absorb with INVALID_INPUT", async () => {
  const { state, handle } = await openHandle();
  const badValues: unknown[] = [
    [], "extensions", 42, true,
    { mindcore: "flat" }, { mindcore: [] }, { mindcore: 7 }, { mindcore: false },
  ];
  for (const bad of badValues) {
    const cap = await handle.capture({ content: "bad", extensions: bad });
    expect(cap.ok).toBe(false);
    if (!cap.ok) {
      expect(cap.code).toBe("INVALID_INPUT");
      expect(cap.message.startsWith("Mindcore extensions")).toBe(true);
    }
    const abs = await handle.absorb({ payload: { text: "bad" }, extensions: bad });
    expect(abs.ok).toBe(false);
    if (!abs.ok) expect(abs.code).toBe("INVALID_INPUT");
  }
  expect(state.captureCalls).toHaveLength(0);
  expect(state.absorbCalls).toHaveLength(0);

  const nullCap = await handle.capture({ content: "ok", extensions: null });
  expect(nullCap.ok).toBe(true);
  const absentAbsorb = await handle.absorb({ payload: { text: "ok" } });
  expect(absentAbsorb.ok).toBe(true);
});

test("listCandidates forwards filters, defaults subjectId to profileSubjectIdFor, and maps candidates", async () => {
  const { state, handle } = await openHandle();
  const defaulted = await handle.listCandidates?.();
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

  const explicit = await handle.listCandidates?.({
    subjectId: "subj_custom", status: "pending", limit: 5, cursor: "cur-0",
  });
  expect(explicit?.ok).toBe(true);
  expect(state.listCandidatesCalls[1]).toEqual({
    subjectId: "subj_custom", status: "pending", limit: 5, cursor: "cur-0",
  });

  const byProfile = await handle.listCandidates?.({ profileSubject: true });
  expect(byProfile?.ok).toBe(true);
  expect(state.listCandidatesCalls[2]).toEqual({ profileSubject: true });
});

test("assembleMindFrame forwards fields verbatim and maps frame arrays and flags", async () => {
  const { state, handle } = await openHandle();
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
  const frame = await handle.assembleMindFrame?.(request);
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
    total: 4096, minReserve: 512, m0: 1, m1Hard: 2, m1Proc: 3, m2: 4, mDelta: 5, m2Remain: 6,
  });
  expect(frame.value.watermark).toEqual({ version: 3 });
  expect(frame.value.hostExtKeys).toEqual(["correlation_id"]);
  expect(frame.value.cognition).toEqual({ carrierEntryId: "carrier-1", version: 4 });
  expect(frame.value.facts).toEqual([
    { entryId: "k-fact", canonicalName: "fact one", body: { text: "fact body" } },
  ]);
  expect(frame.value.completenessFlags.retrievalReadiness).toEqual({
    lexical: "served",
    vector: "unavailable",
    truncated: 2,
  });
});

test("0.4.0: listRetiredKnowledge and knowledgeHistory validate input and map retired/history shapes", async () => {
  const { state, handle } = await openHandle();
  for (const badLimit of [0, 513, 1.5, Number.NaN]) {
    const res = await handle.listRetiredKnowledge?.({ limit: badLimit });
    expect(res?.ok).toBe(false);
    if (res && !res.ok) expect(res.code).toBe("INVALID_INPUT");
  }
  expect(state.listRetiredKnowledgeCalls).toHaveLength(0);

  const defaulted = await handle.listRetiredKnowledge?.();
  expect(defaulted?.ok).toBe(true);
  if (!defaulted?.ok) return;
  expect(state.listRetiredKnowledgeCalls[0]).toEqual({ limit: 64 });
  expect(defaulted.value).toEqual({
    entries: [
      {
        entryId: "k-retired",
        revision: 4,
        supersededBy: "k-successor",
        revokedAt: null,
        entry: {
          entryId: "k-retired",
          key: "retired note",
          title: "retired note",
          content: "retired body",
          status: "superseded",
          revision: 4,
          provenance: undefined,
          extensions: {},
        },
      },
    ],
    nextCursor: "retired-cursor-2",
  });

  const paged = await handle.listRetiredKnowledge?.({ limit: 16, cursor: "cur-r" });
  expect(paged?.ok).toBe(true);
  expect(state.listRetiredKnowledgeCalls[1]).toEqual({ limit: 16, cursor: "cur-r" });

  for (const bad of ["", "  "]) {
    const res = await handle.knowledgeHistory?.(bad);
    expect(res?.ok).toBe(false);
    if (res && !res.ok) expect(res.code).toBe("INVALID_INPUT");
  }
  expect(state.knowledgeHistoryCalls).toHaveLength(0);

  const history = await handle.knowledgeHistory?.("k-retired");
  expect(history?.ok).toBe(true);
  if (!history?.ok) return;
  expect(state.knowledgeHistoryCalls).toEqual(["k-retired"]);
  expect(history.value).toEqual({
    entryId: "k-retired",
    nodes: [
      {
        entryId: "k-retired",
        revision: 2,
        supersededBy: "k-successor",
        revokedAt: null,
        entry: {
          entryId: "k-retired",
          key: "history node",
          title: "history node",
          content: "history body",
          status: "superseded",
          revision: 2,
          provenance: undefined,
          extensions: {},
        },
        revisions: [1, 2],
      },
    ],
    cycle: false,
    truncated: true,
  });
});

test("0.4.0: updateRecord and deleteRecord validate input, default keys, forward revision, and map results", async () => {
  const { state, handle } = await openHandle();
  const badUpdates = [
    { recordId: " ", expectedRevision: 1, content: "x" },
    { recordId: "r-1", expectedRevision: -1, content: "x" },
    { recordId: "r-1", expectedRevision: 1.5, content: "x" },
    { recordId: "r-1", expectedRevision: Number.NaN, content: "x" },
    { recordId: "r-1", expectedRevision: 1, content: undefined },
  ];
  for (const bad of badUpdates) {
    const res = await handle.updateRecord?.(bad);
    expect(res?.ok).toBe(false);
    if (res && !res.ok) expect(res.code).toBe("INVALID_INPUT");
  }
  const badDeletes = [
    { recordId: "", expectedRevision: 1 },
    { recordId: "r-1", expectedRevision: -1 },
    { recordId: "r-1", expectedRevision: Number.POSITIVE_INFINITY },
    { recordId: "r-1", expectedRevision: 1, reason: 7 as unknown as string },
  ];
  for (const bad of badDeletes) {
    const res = await handle.deleteRecord?.(bad);
    expect(res?.ok).toBe(false);
    if (res && !res.ok) expect(res.code).toBe("INVALID_INPUT");
  }
  expect(state.updateRecordCalls).toHaveLength(0);
  expect(state.deleteRecordCalls).toHaveLength(0);

  const updated = await handle.updateRecord?.({
    recordId: "r-1",
    expectedRevision: 3,
    content: { text: "new content" },
  });
  expect(updated?.ok).toBe(true);
  if (!updated?.ok) return;
  expect(state.updateRecordCalls[0]).toEqual({
    idempotencyKey: "update-1",
    recordId: "r-1",
    expectedRevision: 3,
    content: { text: "new content" },
  });
  expect(updated.value).toMatchObject({ recordId: "r-1", revision: 4 });

  const updatedExplicit = await handle.updateRecord?.({
    idempotencyKey: "upd-explicit",
    recordId: "r-2",
    expectedRevision: 0,
    content: "plain",
  });
  expect(updatedExplicit?.ok).toBe(true);
  expect(state.updateRecordCalls[1]).toEqual({
    idempotencyKey: "upd-explicit",
    recordId: "r-2",
    expectedRevision: 0,
    content: "plain",
  });

  const deleted = await handle.deleteRecord?.({ recordId: "r-1", expectedRevision: 4 });
  expect(deleted?.ok).toBe(true);
  if (!deleted?.ok) return;
  expect(state.deleteRecordCalls[0]).toEqual({
    idempotencyKey: "delete-2",
    recordId: "r-1",
    expectedRevision: 4,
  });
  expect(deleted.value).toMatchObject({ recordId: "r-1", tombstoned: true });

  const deletedWithReason = await handle.deleteRecord?.({
    idempotencyKey: "del-explicit",
    recordId: "r-2",
    expectedRevision: 1,
    reason: "duplicate",
  });
  expect(deletedWithReason?.ok).toBe(true);
  expect(state.deleteRecordCalls[1]).toEqual({
    idempotencyKey: "del-explicit",
    recordId: "r-2",
    expectedRevision: 1,
    reason: "duplicate",
  });
});

test("0.4.0: maps READ_ONLY_SECONDARY and REVISION_CONFLICT refusals from record writes", async () => {
  const readOnly = {
    code: "NOT_AUTHORIZED" as const,
    message: "secret /Users/alice/store",
    details: { reason: "READ_ONLY_SECONDARY" },
  };
  const { handle: readOnlyHandle } = await openHandle({
    refusal: readOnly,
    handleOverrides: {
      async updateRecord() {
        throw readOnly;
      },
    },
  });
  const readOnlyRes = await readOnlyHandle.updateRecord?.({
    recordId: "r-1",
    expectedRevision: 1,
    content: "x",
  });
  expect(readOnlyRes?.ok).toBe(false);
  if (readOnlyRes && !readOnlyRes.ok) {
    expect(readOnlyRes.code).toBe("READ_ONLY_SECONDARY");
    expect(readOnlyRes.message).not.toContain("/Users/alice");
  }

  const conflict = {
    code: "REVISION_CONFLICT" as const,
    message: "stale revision",
  };
  const { handle: conflictHandle } = await openHandle({
    refusal: conflict,
    handleOverrides: {
      async deleteRecord() {
        throw conflict;
      },
    },
  });
  const conflictRes = await conflictHandle.deleteRecord?.({
    recordId: "r-1",
    expectedRevision: 1,
  });
  expect(conflictRes?.ok).toBe(false);
  if (conflictRes && !conflictRes.ok) expect(conflictRes.code).toBe("CONFLICT");
});

test("0.4.0: legacy 0.3.0 native handle without the new methods reports UNAVAILABLE", async () => {
  const { state, handle } = await openHandle({
    handleOverrides: {
      listRetiredKnowledge: undefined,
      knowledgeHistory: undefined,
      updateRecord: undefined,
      deleteRecord: undefined,
    } as unknown as Partial<MindcoreNativeHandle>,
  });
  const retired = await handle.listRetiredKnowledge?.();
  const history = await handle.knowledgeHistory?.("k-1");
  const updated = await handle.updateRecord?.({
    recordId: "r-1",
    expectedRevision: 1,
    content: "x",
  });
  const deleted = await handle.deleteRecord?.({ recordId: "r-1", expectedRevision: 1 });
  for (const res of [retired, history, updated, deleted]) {
    expect(res?.ok).toBe(false);
    if (res && !res.ok) expect(res.code).toBe("UNAVAILABLE");
  }
  expect(state.listRetiredKnowledgeCalls).toHaveLength(0);
  expect(state.knowledgeHistoryCalls).toHaveLength(0);
  expect(state.updateRecordCalls).toHaveLength(0);
  expect(state.deleteRecordCalls).toHaveLength(0);
});

test("supersedeKnowledge and revokeKnowledge validate input, default keys, and map results", async () => {
  const { state, handle } = await openHandle();
  const badSupersedeInputs = [
    { entryId: " ", expectedBaseRevision: 1, supersedingEntryId: "e2" },
    { entryId: "e1", expectedBaseRevision: 1, supersedingEntryId: "" },
    { entryId: "e1", expectedBaseRevision: -1, supersedingEntryId: "e2" },
    { entryId: "e1", expectedBaseRevision: 1.5, supersedingEntryId: "e2" },
    { entryId: "e1", expectedBaseRevision: Number.NaN, supersedingEntryId: "e2" },
  ];
  for (const bad of badSupersedeInputs) {
    const res = await handle.supersedeKnowledge?.(bad);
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
    const res = await handle.revokeKnowledge?.(bad);
    expect(res?.ok).toBe(false);
    if (res && !res.ok) expect(res.code).toBe("INVALID_INPUT");
  }
  expect(state.supersedeKnowledgeCalls).toHaveLength(0);
  expect(state.revokeKnowledgeCalls).toHaveLength(0);

  const superseded = await handle.supersedeKnowledge?.({
    entryId: "e1", expectedBaseRevision: 1, supersedingEntryId: "e2",
  });
  expect(superseded?.ok).toBe(true);
  if (!superseded?.ok) return;
  expect(state.supersedeKnowledgeCalls[0]).toEqual({
    idempotencyKey: "supersede-1", entryId: "e1", expectedBaseRevision: 1, supersedingEntryId: "e2",
  });
  expect(superseded.value).toMatchObject({
    entryId: "e1", revision: 2, supersededBy: "e2", replayed: false,
  });

  const revoked = await handle.revokeKnowledge?.({ entryId: "e3", idempotencyKey: "rev-explicit" });
  expect(revoked?.ok).toBe(true);
  if (!revoked?.ok) return;
  expect(state.revokeKnowledgeCalls[0]).toEqual({ idempotencyKey: "rev-explicit", entryId: "e3" });
  expect(revoked.value).toMatchObject({
    entryId: "e3", revision: 3, supersededBy: null, replayed: false,
  });
});

test("serializes concurrent supersedeKnowledge and revokeKnowledge writes per mindId", async () => {
  const { state, handle } = await openHandle();
  await Promise.all([
    handle.supersedeKnowledge?.({ entryId: "e1", expectedBaseRevision: 1, supersedingEntryId: "e2", idempotencyKey: "sup-1" }),
    handle.revokeKnowledge?.({ entryId: "e3", expectedBaseRevision: 2, idempotencyKey: "rev-1" }),
    handle.supersedeKnowledge?.({ entryId: "e4", expectedBaseRevision: 0, supersedingEntryId: "e5", idempotencyKey: "sup-2" }),
  ]);
  expect(state.reviewOrder).toEqual([
    "start:supersede:e1", "end:supersede:e1",
    "start:revoke:e3", "end:revoke:e3",
    "start:supersede:e4", "end:supersede:e4",
  ]);
});

test("maps 0.3.0 refusal reasons to INVALID_INPUT even when the base code maps elsewhere", async () => {
  const reasons = [
    "PROFILE_ABSENT", "SOURCE_PATH_INVALID", "PASSAGE_INVALID", "SUBJECT_SELECTION_INVALID",
    "SUBJECT_INVALID", "CANDIDATES_LIST_INVALID", "CANDIDATE_ID_INVALID", "NOW_INVALID",
    "VECTOR_QUERY_INVALID",
  ];
  for (const reason of reasons) {
    const refusal = { code: "NOT_AUTHORIZED" as const, message: "secret /Users/alice/path", details: { reason } };
    const { handle } = await openHandle({
      refusal,
      handleOverrides: {
        async listCandidates() {
          throw refusal;
        },
      },
    });
    const res = await handle.listCandidates?.();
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
  const { handle } = await openHandle(
    {
      steps: [
        {
          kind: "needs",
          request: {
            callId: "call-1", documentId: "doc-1", role: "reviewer", systemPrompt: "doc review",
            outputSchema: schemaWithKind, payload: "{}",
          },
        },
        {
          kind: "needs",
          request: {
            callId: "call-2", documentId: null, role: "reviewer", systemPrompt: "judgment review",
            outputSchema: schemaWithoutKind, payload: "{}",
          },
        },
      ],
    },
    { maxIngestOutputBytes: 4096 },
  );
  const s1 = await handle.ingestStep("run-1");
  expect(s1.ok).toBe(true);
  if (s1.ok && s1.value.kind === "request") {
    expect(s1.value.request.outputSchema).toBe(schemaWithKind);
    expect(s1.value.request.reasoningBudget).toBe("low");
    expect(s1.value.request.maxOutputBytes).toBe(4096);
  }
  const s2 = await handle.ingestStep("run-1");
  expect(s2.ok).toBe(true);
  if (s2.ok && s2.value.kind === "request") {
    expect(s2.value.request.outputSchema).toBe(schemaWithoutKind);
    expect(s2.value.request.documentId).toBeUndefined();
    expect(s2.value.request.reasoningBudget).toBe("low");
    expect(s2.value.request.maxOutputBytes).toBe(4096);
  }
});

test("maps MindcoreClient.parseRefusal to closed error codes without leaking raw paths", async () => {
  const { client, handle } = await openHandle({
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
  const captureRes = await handle.capture({ content: "hello" });
  expect(captureRes.ok).toBe(false);
  if (!captureRes.ok) {
    expect(captureRes.code).toBe("READ_ONLY_SECONDARY");
    expect(captureRes.message.includes("/Users/alice")).toBe(false);
  }
  expect(await client.getMind("missing")).toEqual({ ok: true, value: null });
});

test("sends selection.mode, review action enum, nested extensions.mindcore, and exposes new port methods", async () => {
  const { state, client, handle } = await openHandle();
  const saved = await client.saveProfile("factory-alpha", {
    name: "Alpha", tags: ["kernel"], aliases: ["alpha-mind"],
  });
  expect(saved.ok).toBe(true);
  expect(state.saveProfileCalls).toEqual([
    {
      mindId: "factory-alpha",
      input: { name: "Alpha", tags: ["kernel"], aliases: ["alpha-mind"] },
    },
  ]);

  // B1: default selection.mode and default maxBytes (16_384).
  const recalledDefault = await handle.recallContext({ query: "rule" });
  expect(recalledDefault.ok).toBe(true);
  expect(state.recallContextCalls[0]).toMatchObject({
    maxTokens: 16_384,
    recall: { selection: { mode: "subject_all" }, maxBytes: 16_384 },
  });

  const recalledSelected = await handle.recallContext({
    query: "rule",
    selectionMode: "selected_contexts",
    contextIds: ["ctx-1", "ctx-2"],
  });
  expect(recalledSelected.ok).toBe(true);
  expect(state.recallContextCalls[1]).toMatchObject({
    recall: { selection: { mode: "selected_contexts", context_ids: ["ctx-1", "ctx-2"] } },
  });

  // B2: review maps caller decisions strictly to { action: "promote" | "drop" }
  // and requires explicit non-empty fragments for "fragment" (memo-003).
  await handle.review({ candidateId: "c1", decision: "accept", reason: "ignored" });
  const bareFragment = await handle.review({ candidateId: "c2", decision: "fragment" });
  expect(bareFragment.ok).toBe(false);
  if (!bareFragment.ok) expect(bareFragment.code).toBe("INVALID_INPUT");
  const emptyFragment = await handle.review({
    candidateId: "c2",
    decision: "fragment",
    payload: { decision: { action: "fragment", fragments: [] } },
  });
  expect(emptyFragment.ok).toBe(false);
  if (!emptyFragment.ok) expect(emptyFragment.code).toBe("INVALID_INPUT");
  await handle.review({
    candidateId: "c2",
    decision: "fragment",
    payload: { decision: { action: "fragment", fragments: [{ text: "part 1" }] } },
  });
  await handle.review({ candidateId: "c3", decision: "reject" });
  await handle.review({ candidateId: "c4", decision: "defer" });
  expect(state.reviewCalls.map((call) => (call as { decision: unknown }).decision)).toEqual([
    { action: "promote" },
    { action: "fragment", fragments: [{ text: "part 1" }] },
    { action: "drop" },
    { action: "drop" },
  ]);

  // B3: capture/absorb build nested extensions.mindcore and reject flat dotted keys.
  const badCapture = await handle.capture({
    content: "bad",
    extensions: { "mindcore.source_id": "doc-1" },
  });
  expect(badCapture.ok).toBe(false);
  if (!badCapture.ok) expect(badCapture.code).toBe("INVALID_INPUT");

  const okCapture = await handle.capture({
    content: "good",
    sourceAnchor: { sourceId: "doc-1", start: 0, end: 4 },
  });
  expect(okCapture.ok).toBe(true);
  expect((state.captureCalls[0] as { extensions: unknown }).extensions).toEqual({
    mindcore: { source_id: "doc-1", quote_span: { start: 0, end: 4 } },
  });

  const okAbsorb = await handle.absorb({
    sourceAnchor: { sourceId: "doc-2", start: 2, end: 10 },
    payload: { idempotencyKey: "abs-1", text: "note" },
  });
  expect(okAbsorb.ok).toBe(true);
  expect((state.absorbCalls[0] as { extensions: unknown }).extensions).toEqual({
    mindcore: { source_id: "doc-2", quote_span: { start: 2, end: 10 } },
  });

  // B3: runContributions and knowledgeListPage.
  const contrib = await handle.runContributions("run-1");
  expect(contrib.ok && contrib.value.knowledgeEntryIds).toEqual(["k-1"]);
  const badLimit = await handle.knowledgeListPage({ limit: 513 });
  expect(badLimit.ok).toBe(false);
  if (!badLimit.ok) expect(badLimit.code).toBe("INVALID_INPUT");
  const page = await handle.knowledgeListPage({ limit: 32, cursor: "cur-1" });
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
  const deps = makeFakeDeps({
    handleOverrides: {
      async recallContext(input) {
        deps.state.recallContextCalls.push(input);
        return { tokensUsed: 8_192, records: verboseRecords, knowledge: [] };
      },
      async knowledgeListPage(options) {
        deps.state.knowledgeListPageCalls.push(options);
        return {
          entries: [
            {
              entryId: "k-old", entryType: "note", canonicalName: "old", status: "superseded",
              body: { text: "obsolete" }, modules: {}, extensions: {},
            },
            {
              entryId: "k-c1", entryType: "note", canonicalName: "C1-exact", status: "active",
              body: { text: "Exact literal C1 rule" }, modules: {}, extensions: {},
            },
          ],
          nextCursor: null,
        };
      },
    },
  });
  const { state, handle } = await openFromDeps(deps);
  const packed = await handle.recallContext({ query: "C1", maxBytes: 8_192 });
  expect(packed.ok).toBe(true);
  if (!packed.ok) return;
  expect(state.knowledgeListPageCalls).toEqual([{ limit: 64 }]);
  expect(packed.value.knowledge.map((k) => k.entryId)).toEqual(["k-c1"]);
  expect(packed.value.records.length).toBeGreaterThan(0);
  expect(packed.value.totalBytes ?? 0).toBeGreaterThan(0);
  expect(packed.value.totalBytes ?? 0).toBeLessThanOrEqual(8_192);
});

test("recallContext filters records by request.kinds and computes fallback truncated against active count", async () => {
  const record = (recordId: string, kind: string, text: string, extensions: Record<string, unknown> = {}) => ({
    recordId, spaceId: "factory-alpha", subjectId: "subj_factory-alpha", kind, revision: 1, scope: {},
    content: { text }, provenance: {}, tombstone: null,
    createdAt: "2026-12-25T00:00:00Z", updatedAt: "2026-12-25T00:00:00Z", extensions,
  });
  const deps = makeFakeDeps({
    handleOverrides: {
      async recallContext(input) {
        deps.state.recallContextCalls.push(input);
        return {
          tokensUsed: 1_500,
          records: [
            record("mem-keep", "constraint", "k".repeat(900)),
            record("mem-drop-kind", "note", "n".repeat(900)),
            record("mem-superseded", "constraint", "s".repeat(900), { status: "superseded" }),
          ],
          knowledge: [],
        };
      },
      async knowledgeListPage(options) {
        deps.state.knowledgeListPageCalls.push(options);
        return {
          entries: [
            {
              entryId: "k-1", entryType: "note", canonicalName: "k1", status: "active",
              body: { text: "x".repeat(600) }, modules: {}, extensions: {},
            },
          ],
          nextCursor: null,
        };
      },
    },
  });
  const { handle } = await openFromDeps(deps);
  const packed = await handle.recallContext({ query: "constraint", kinds: ["constraint"], maxBytes: 1_550 });
  expect(packed.ok).toBe(true);
  if (!packed.ok) return;
  expect(packed.value.records.map((r) => r.recordId)).toEqual(["mem-keep"]);
  expect(packed.value.knowledge.map((k) => k.entryId)).toEqual(["k-1"]);
  // Active record count after kind/superseded filtering is 1 and all 1 was kept; knowledge 1/1 kept.
  expect(packed.value.truncated).toBeUndefined();
});

test("forwards shared_sqlite accessMode and validates/forwards knowledgeReserve", async () => {
  const { state, client, handle } = await openHandle({}, { mode: "auto" });
  state.accessMode = "shared_sqlite";
  expect(client.accessMode()).toBe("shared_sqlite");

  for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    const res = await handle.recallContext({ query: "rule", knowledgeReserve: bad });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe("INVALID_INPUT");
  }
  expect(state.recallContextCalls).toHaveLength(0);

  const omitted = await handle.recallContext({ query: "rule", maxBytes: 4_096 });
  expect(omitted.ok).toBe(true);
  expect("knowledgeReserve" in (state.recallContextCalls[0] as Record<string, unknown>)).toBe(false);

  const reserved = await handle.recallContext({ query: "rule", maxBytes: 4_096, knowledgeReserve: 2_048 });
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
  type KnowledgeEntry = {
    readonly entryId: string;
    readonly entryType: "note";
    readonly canonicalName: string;
    readonly status: "active";
    readonly body: { readonly text: string };
    readonly modules: Record<string, never>;
    readonly extensions: Record<string, never>;
  };
  const entry = (entryId: string, canonicalName: string, text: string): KnowledgeEntry => ({
    entryId, entryType: "note", canonicalName, status: "active",
    body: { text }, modules: {}, extensions: {},
  });
  const openFallback = async (entries: KnowledgeEntry[]) => {
    const deps = makeFakeDeps({
      handleOverrides: {
        async recallContext(input) {
          deps.state.recallContextCalls.push(input);
          return { tokensUsed: 2_000, records: verboseRecords, knowledge: [] };
        },
        async knowledgeListPage(options) {
          deps.state.knowledgeListPageCalls.push(options);
          return { entries, nextCursor: null };
        },
      },
    });
    return openFromDeps(deps);
  };

  // Case 1: knowledgeReserve: 0 skips knowledgeListPage and preserves native records/totalBytes/truncated.
  const zero = await openFallback([entry("k-should-skip", "k", "should not be fetched")]);
  const zeroPack = await zero.handle.recallContext({
    query: "rule",
    maxBytes: 2_000,
    knowledgeReserve: 0,
  });
  expect(zeroPack.ok).toBe(true);
  if (!zeroPack.ok) return;
  expect(zero.state.knowledgeListPageCalls).toHaveLength(0);
  expect(zeroPack.value.records.map((r) => r.recordId)).toEqual(["mem-1", "mem-2"]);
  expect(zeroPack.value.knowledge).toEqual([]);
  expect(zeroPack.value.totalBytes).toBe(2_000);
  expect(zeroPack.value.truncated).toBeUndefined();

  // Case 2: knowledgeReserve > maxBytes clamps knowledgeShare to maxTokens.
  const over = await openFallback([
    entry("k-too-big", "big", "b".repeat(1_500)),
    entry("k-fits", "fit", "f".repeat(900)),
  ]);
  const overPack = await over.handle.recallContext({
    query: "rule",
    maxBytes: 1_200,
    knowledgeReserve: 5_000,
  });
  expect(overPack.ok).toBe(true);
  if (!overPack.ok) return;
  expect((over.state.recallContextCalls[0] as { knowledgeReserve?: number }).knowledgeReserve).toBe(
    5_000,
  );
  expect(overPack.value.knowledge.map((k) => k.entryId)).toEqual(["k-fits"]);
  expect(overPack.value.totalBytes ?? 0).toBeLessThanOrEqual(1_200);

  // Case 3: small positive knowledgeReserve forbids firstFit from exceeding knowledgeShare.
  const small = await openFallback([entry("k-exceeds-reserve", "k", "x".repeat(400))]);
  const smallPack = await small.handle.recallContext({
    query: "rule",
    maxBytes: 2_000,
    knowledgeReserve: 100,
  });
  expect(smallPack.ok).toBe(true);
  if (!smallPack.ok) return;
  expect(small.state.knowledgeListPageCalls).toEqual([{ limit: 64 }]);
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

  const deps = makeFakeDeps({
    handleOverrides: {
      async recallContext(input) {
        deps.state.recallContextCalls.push(input);
        return { tokensUsed: 3_000, records, knowledge: [] };
      },
      async knowledgeListPage(options) {
        deps.state.knowledgeListPageCalls.push(options);
        return {
          entries: [
            {
              entryId: "k-1", entryType: "note", canonicalName: "k1", status: "active",
              body: { text: "a".repeat(898) }, modules: {}, extensions: {},
            },
            {
              entryId: "k-2", entryType: "note", canonicalName: "k2", status: "active",
              body: { text: "b".repeat(898) }, modules: {}, extensions: {},
            },
          ],
          nextCursor: null,
        };
      },
    },
  });
  const { state, handle } = await openFromDeps(deps);
  const packed = await handle.recallContext({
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

function liveRoot(dataDir: string, prefix: string): string {
  return `${dataDir}/hub/mind/.${prefix}-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
}

async function liveBridge(root: string, mode: "read_write" | "auto" = "read_write"): Promise<MindcoreClientPort> {
  const opened = await createMindcoreBridge({
    dataDir: root,
    scope: { kind: "hub" },
    tenant: "wire-test",
    principalId: "hub-admin",
    mode,
  });
  expect(opened.ok).toBe(true);
  if (!opened.ok) throw new Error("live bridge open failed");
  return opened.value;
}

async function liveMind(
  client: MindcoreClientPort,
  mindId: string,
  profile: {
    readonly name: string;
    readonly tags: string[];
    readonly description: string;
    readonly aliases: string[];
  },
): Promise<MindcoreHandlePort> {
  expect((await client.createMind({ mindId, label: profile.name })).ok).toBe(true);
  expect((await client.saveProfile(mindId, profile)).ok).toBe(true);
  const opened = await client.openMind(mindId);
  expect(opened.ok).toBe(true);
  if (!opened.ok) throw new Error("live openMind failed");
  return opened.value;
}

async function seedKnowledgeFacts(
  handle: MindcoreHandlePort,
  runId: string,
  facts: readonly string[],
  options: { readonly anchor?: string; readonly date?: string; readonly source?: string; readonly title?: string } = {},
): Promise<void> {
  const anchor = options.anchor ?? "Policy (2026-12-27).";
  const date = options.date ?? "2026-12-27";
  const doc = `${anchor}\n${facts.join("\n")}\nEnd policy.`;
  const started = await handle.startIngest({
    runId,
    content: doc,
    source: options.source ?? `docs/${runId}.md`,
    title: options.title ?? runId,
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
      output = { access: "learned", anchors: [anchor], date_quote: date };
    } else if (req.role === "extractor") {
      output = {
        claims: facts.map((fact) => ({
          family: "knowledge",
          kind: "note",
          text: fact,
          as_of: date,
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

test("reached accessMode: default read_only reader stays non-exclusive under a writer, short write borrow releases the writer lock, and concurrent auto clients are not starved", async () => {
  const base = makeFakeDeps();
  const baseClient = await base.native.open({
    authorityRoot: "/safe/data/hub/mind",
    tenant: "mstar",
    principalId: "seed",
    mode: "read_write",
  });
  let writerHeld = false;
  let writerCloses = 0;
  const clientFor = (mode: "read_write" | "shared_sqlite" | "read_only"): MindcoreNativeClient => ({
    ...baseClient,
    accessMode: () => mode,
    close: async () => {
      if (mode === "read_write") {
        writerHeld = false;
        writerCloses += 1;
      }
    },
  });
  const openModes: Array<string | null | undefined> = [];
  const native: MindcoreNativeBinding = {
    async open(options) {
      openModes.push(options.mode);
      const requested = options.mode ?? "read_write";
      if (requested === "read_only") return clientFor("read_only");
      if (requested === "auto") {
        if (writerHeld) return clientFor("shared_sqlite");
        writerHeld = true;
        return clientFor("read_write");
      }
      if (writerHeld) throw { code: "STORE_ALREADY_OPEN", message: "writer locked" };
      writerHeld = true;
      return clientFor("read_write");
    },
    parseRefusal: (error) => base.native.parseRefusal(error),
  };
  const options = {
    dataDir: "/safe/data",
    scope: { kind: "hub" as const },
    tenant: "mstar",
    principalId: "hub-chief",
    io: base.io,
    native,
  };

  // External writer holds the exclusive lock while the desktop default read_only opens.
  const writer = await createMindcoreBridge({ ...options, mode: "read_write" });
  expect(writer.ok).toBe(true);
  if (!writer.ok) return;
  expect(writer.value.accessMode()).toBe("read_write");

  const desktop = await createMindcoreBridge({ ...options, mode: "read_only" });
  expect(desktop.ok).toBe(true);
  if (!desktop.ok) return;
  expect(desktop.value.accessMode()).toBe("read_only");
  const readOpened = await desktop.value.openMind("factory-alpha");
  expect(readOpened.ok).toBe(true);
  if (!readOpened.ok) return;
  expect((await readOpened.value.recallContext({ query: "rule" })).ok).toBe(true);
  expect((await readOpened.value.listProfileRecords({ limit: 10 })).ok).toBe(true);
  expect((await writer.value.close()).ok).toBe(true);
  expect(writerCloses).toBe(1);
  expect(writerHeld).toBe(false);

  // Management write borrow reaches read_write and releases the writer lock on close.
  const borrowed = await borrowMindcoreWrite(options, async (client) => client.accessMode());
  expect(borrowed).toEqual({ ok: true, value: "read_write" });
  expect(writerHeld).toBe(false);

  // A fresh auto open after the borrow reaches read_write (lock released).
  const auto = await createMindcoreBridge({ ...options, mode: "auto" });
  expect(auto.ok).toBe(true);
  if (!auto.ok) return;
  expect(auto.value.accessMode()).toBe("read_write");

  // Two concurrent auto clients while the desktop default reader runs fall back to
  // shared_sqlite, never read_only, and allowed operations never report READ_ONLY_SECONDARY.
  const [autoA, autoB] = await Promise.all([
    createMindcoreBridge({ ...options, mode: "auto", principalId: "auto-a" }),
    createMindcoreBridge({ ...options, mode: "auto", principalId: "auto-b" }),
  ]);
  expect(autoA.ok).toBe(true);
  expect(autoB.ok).toBe(true);
  if (!autoA.ok || !autoB.ok) return;
  expect(autoA.value.accessMode()).toBe("shared_sqlite");
  expect(autoB.value.accessMode()).toBe("shared_sqlite");
  for (const client of [autoA.value, autoB.value]) {
    const opened = await client.openMind("factory-alpha");
    expect(opened.ok).toBe(true);
    if (!opened.ok) continue;
    const recalled = await opened.value.recallContext({ query: "rule" });
    expect(recalled.ok).toBe(true);
    if (!recalled.ok) expect(recalled.code).not.toBe("READ_ONLY_SECONDARY");
    const captured = await opened.value.capture({ content: "concurrent auto capture" });
    expect(captured.ok).toBe(true);
    if (!captured.ok) expect(captured.code).not.toBe("READ_ONLY_SECONDARY");
  }
  await autoB.value.close();
  await autoA.value.close();
  await auto.value.close();
  await desktop.value.close();
  expect(openModes).toContain("read_only");
  expect(openModes).toContain("read_write");
  expect(openModes).toContain("auto");
});

test("live reached accessMode: default read_only stays non-exclusive under a writer, short write borrow releases the lock, and concurrent auto opens avoid READ_ONLY_SECONDARY (skipped when process.dataDir is null)", async () => {
  if (process.dataDir === null) {
    console.log("SKIP live mindcore-nshm reached accessMode test: process.dataDir is null");
    return;
  }

  const testRoot = liveRoot(process.dataDir, "reached-mode");
  const openLive = (mode: "read_write" | "read_only" | "auto", principalId: string) =>
    createMindcoreBridge({
      dataDir: testRoot,
      scope: { kind: "hub" },
      tenant: "reached-test",
      principalId,
      mode,
    });
  try {
    const seeded = await borrowMindcoreWrite(
      {
        dataDir: testRoot,
        scope: { kind: "hub" },
        tenant: "reached-test",
        principalId: "seed-admin",
      },
      async (client) => {
        const created = await client.createMind({ mindId: "reach-mind", label: "Reached Mode Mind" });
        expect(created.ok).toBe(true);
        const saved = await client.saveProfile("reach-mind", {
          name: "Reached Mode Mind",
          tags: ["reached"],
          description: "reached-state access mode",
          aliases: [],
        });
        expect(saved.ok).toBe(true);
        return client.accessMode();
      },
    );
    expect(seeded).toEqual({ ok: true, value: "read_write" });

    const writer = await openLive("read_write", "external-writer");
    expect(writer.ok).toBe(true);
    if (!writer.ok) return;
    try {
      expect(writer.value.accessMode()).toBe("read_write");
      const desktop = await openLive("read_only", "hub-chief");
      expect(desktop.ok).toBe(true);
      if (!desktop.ok) return;
      try {
        expect(desktop.value.accessMode()).toBe("read_only");
        const readOpened = await desktop.value.openMind("reach-mind");
        expect(readOpened.ok).toBe(true);
        if (!readOpened.ok) return;
        const recalled = await readOpened.value.recallContext({ query: "reached" });
        expect(recalled.ok).toBe(true);
        if (!recalled.ok) expect(recalled.code).not.toBe("READ_ONLY_SECONDARY");
        const listed = await readOpened.value.listProfileRecords({ limit: 10 });
        expect(listed.ok).toBe(true);
        if (!listed.ok) expect(listed.code).not.toBe("READ_ONLY_SECONDARY");
        expect((await readOpened.value.close()).ok).toBe(true);
      } finally {
        expect((await desktop.value.close()).ok).toBe(true);
      }
    } finally {
      expect((await writer.value.close()).ok).toBe(true);
    }

    const borrowed = await borrowMindcoreWrite(
      {
        dataDir: testRoot,
        scope: { kind: "hub" },
        tenant: "reached-test",
        principalId: "hub-chief",
      },
      async (client) => client.accessMode(),
    );
    expect(borrowed).toEqual({ ok: true, value: "read_write" });

    const auto = await openLive("auto", "external-auto");
    expect(auto.ok).toBe(true);
    if (!auto.ok) return;
    try {
      expect(auto.value.accessMode()).toBe("read_write");
      const desktopReader = await openLive("read_only", "hub-chief");
      expect(desktopReader.ok).toBe(true);
      if (!desktopReader.ok) return;
      try {
        expect(desktopReader.value.accessMode()).toBe("read_only");
        const [autoA, autoB] = await Promise.all([
          openLive("auto", "external-auto-a"),
          openLive("auto", "external-auto-b"),
        ]);
        expect(autoA.ok).toBe(true);
        expect(autoB.ok).toBe(true);
        if (!autoA.ok || !autoB.ok) return;
        try {
          for (const client of [autoA.value, autoB.value]) {
            expect(client.accessMode()).not.toBe("read_only");
            const opened = await client.openMind("reach-mind");
            expect(opened.ok).toBe(true);
            if (!opened.ok) continue;
            const recalled = await opened.value.recallContext({ query: "reached" });
            expect(recalled.ok).toBe(true);
            if (!recalled.ok) expect(recalled.code).not.toBe("READ_ONLY_SECONDARY");
            expect((await opened.value.close()).ok).toBe(true);
          }
        } finally {
          expect((await autoB.value.close()).ok).toBe(true);
          expect((await autoA.value.close()).ok).toBe(true);
        }
      } finally {
        expect((await desktopReader.value.close()).ok).toBe(true);
      }
    } finally {
      expect((await auto.value.close()).ok).toBe(true);
    }
  } finally {
    await removeTree(testRoot);
  }
});

test("live mindcore-nshm wire contract round-trip (skipped when process.dataDir is null)", async () => {
  if (process.dataDir === null) {
    console.log("SKIP live mindcore-nshm wire-contract test: process.dataDir is null");
    return;
  }

  const testRoot = liveRoot(process.dataDir, "wire-contract");
  let clientClosed = false;
  try {
    const client = await liveBridge(testRoot);
    try {
      const handle = await liveMind(client, "wire-mind", {
        name: "Wire Contract Mind",
        tags: ["wire-test"],
        description: "Live wire-contract verification",
        aliases: ["wire"],
      });
      const captureRes = await handle.capture({
        idempotencyKey: "wire-cap-1",
        content: "Live wire contract literal C1-TOKEN-99",
        sourceAnchor: { sourceId: "src-wire-1", start: 0, end: 18 },
      });
      expect(captureRes.ok).toBe(true);
      if (!captureRes.ok) return;

      const candidateIds = capturedCandidateIds(captureRes.value);
      if (candidateIds.length > 0) {
        const reviewRes = await handle.review({
          candidateId: candidateIds[0]!,
          decision: "promote",
          payload: { idempotencyKey: "wire-rev-1" },
        });
        expect(reviewRes.ok).toBe(true);
      }

      expect((await handle.listProfileRecords({ limit: 20 })).ok).toBe(true);
      expect(
        (await handle.recallContext({ query: "C1-TOKEN-99", selectionMode: "subject_all" })).ok,
      ).toBe(true);
      expect((await handle.knowledgeListPage({ limit: 16 })).ok).toBe(true);
      expect((await handle.close()).ok).toBe(true);
    } finally {
      const closed = await client.close();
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

  const testRoot = liveRoot(process.dataDir, "rc2-ext");
  try {
    const client = await liveBridge(testRoot);
    try {
      const handle = await liveMind(client, "ext-mind", {
        name: "Extensions Regression Mind",
        tags: ["rc2"],
        description: "Verify nested extensions.mindcore round-trip",
        aliases: ["ext"],
      });
      const capText = "Extensions round-trip payload EXT-MARKER-42";
      const captureRes = await handle.capture({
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

      const candidateIds = capturedCandidateIds(captureRes.value);
      expect(candidateIds.length).toBeGreaterThan(0);

      const reviewRes = await handle.review({
        candidateId: candidateIds[0]!,
        decision: "promote",
        payload: { idempotencyKey: "rc2-ext-rev-1" },
      });
      expect(reviewRes.ok).toBe(true);

      const listed = await handle.listProfileRecords({ limit: 20 });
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

      const recalled = await handle.recallContext({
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

      expect((await handle.close()).ok).toBe(true);
    } finally {
      expect((await client.close()).ok).toBe(true);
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

  const testRoot = liveRoot(process.dataDir, "rc2-reserve");
  try {
    const client = await liveBridge(testRoot);
    try {
      const handle = await liveMind(client, "reserve-mind", {
        name: "Budget Reserve Mind",
        tags: ["rc2"],
        description: "Verify native 50/50 split and knowledgeReserve",
        aliases: ["reserve"],
      });
      // Seed 4 active Knowledge entries via startIngest so Knowledge and Memory genuinely contend.
      const kFacts = Array.from(
        { length: 4 },
        (_, i) => `reserve-knowledge-${i} ${"k".repeat(900)}`,
      );
      await seedKnowledgeFacts(handle, "rc2-kr-ing-1", kFacts, {
        anchor: "Alpha reserve policy (2026-12-26).",
        date: "2026-12-26",
        source: "docs/reserve-policy.md",
        title: "reserve-policy",
      });

      const seededKnowledge = await handle.knowledgeListPage({ limit: 16 });
      expect(seededKnowledge.ok).toBe(true);
      if (!seededKnowledge.ok) return;
      expect(seededKnowledge.value.entries.length).toBeGreaterThanOrEqual(5);

      // Seed verbose memory records exceeding the 4,096B tight recall budget.
      for (let i = 0; i < 6; i += 1) {
        const cap = await handle.capture({
          idempotencyKey: `rc2-kr-cap-${i}`,
          content: `reserve-record-${i} ${"m".repeat(950)}`,
          sourceAnchor: { sourceId: `docs/kr-${i}`, start: 0, end: 16 },
        });
        expect(cap.ok).toBe(true);
        if (!cap.ok) return;
        const ids = capturedCandidateIds(cap.value);
        expect(ids.length).toBeGreaterThan(0);
        const rev = await handle.review({
          candidateId: ids[0]!,
          decision: "promote",
          payload: { idempotencyKey: `rc2-kr-rev-${i}` },
        });
        expect(rev.ok).toBe(true);
      }

      const maxBytes = 4_096;

      // Default 50/50 split (no JS fallback): neither knowledge nor memory starves.
      const defaultPack = await handle.recallContext({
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
      const knowledgeFirst = await handle.recallContext({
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
      const memoryFirst = await handle.recallContext({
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

      expect((await handle.close()).ok).toBe(true);
    } finally {
      expect((await client.close()).ok).toBe(true);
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

  const testRoot = liveRoot(process.dataDir, "rc3-cjk");
  try {
    const client = await liveBridge(testRoot);
    try {
      const handle = await liveMind(client, "cjk-mind", {
        name: "CJK Relevance Mind",
        tags: ["rc3"],
        description: "Verify CJK+ASCII relevance ordering",
        aliases: ["cjk"],
      });

      // The matching fact is not first in document order so ranking is proven.
      await seedKnowledgeFacts(handle, "rc3-cjk-ing-1", [
        "部署流程 deploy-beta 仅需灰度检查",
        "回滚策略 rollback-alpha 必须保留审计日志",
        "预算审批 budget-gamma 需要财务确认",
      ]);

      const recalled = await handle.recallContext({
        query: "回滚 rollback-alpha",
        maxBytes: 4_096,
        includeKnowledgeFallback: false,
      });
      expect(recalled.ok).toBe(true);
      if (!recalled.ok) return;
      expect(recalled.value.knowledge.length).toBeGreaterThanOrEqual(3);
      expect(recalled.value.knowledge[0]?.content).toContain("rollback-alpha");
      expect(recalled.value.knowledge[0]?.content).toContain("回滚");

      expect((await handle.close()).ok).toBe(true);
    } finally {
      expect((await client.close()).ok).toBe(true);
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

  const testRoot = liveRoot(process.dataDir, "rc3-api");
  try {
    const client = await liveBridge(testRoot);
    try {
      const handle = await liveMind(client, "api-mind", {
        name: "API 0.3.0 Mind",
        tags: ["rc3"],
        description: "Verify 0.3.0 methods end to end",
        aliases: ["api"],
      });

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

      expect((await handle.close()).ok).toBe(true);
    } finally {
      expect((await client.close()).ok).toBe(true);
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

  const testRoot = liveRoot(process.dataDir, "rc2-shared");
  try {
    const primary = await liveBridge(testRoot, "read_write");
    try {
      expect(primary.accessMode()).toBe("read_write");
      const primHandle = await liveMind(primary, "shared-mind", {
        name: "Shared SQLite Mind",
        tags: ["rc2", "shared_sqlite"],
        description: "Verify Route A-lite shared_sqlite concurrent writes",
        aliases: ["shared"],
      });

      const secondary = await liveBridge(testRoot, "auto");
      try {
        expect(secondary.accessMode()).toBe("shared_sqlite");
        const secHandleRes = await secondary.openMind("shared-mind");
        expect(secHandleRes.ok).toBe(true);
        if (!secHandleRes.ok) {
          await primHandle.close();
          return;
        }
        const secHandle = secHandleRes.value;

        try {
          // Concurrent pure SQLite atomic writes (`capture`) succeed on both primary and secondary.
          const [primCapRes, secCapRes] = await Promise.all([
            primHandle.capture({
              idempotencyKey: "rc2-shared-prim-cap-1",
              content: "Primary concurrent capture marker PRIMARY-CONCURRENT-1",
              sourceAnchor: { sourceId: "docs/shared-prim-1", start: 0, end: 20 },
            }),
            secHandle.capture({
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
          const secRevRes = await secHandle.review({
            candidateId: secCandidateIds[0]!,
            decision: "promote",
            payload: { idempotencyKey: "rc2-shared-sec-rev-1" },
          });
          expect(secRevRes.ok).toBe(true);

          // Journaled multi-step ingest writes still fail closed on secondary.
          const ingRes = await secHandle.startIngest({
            runId: "rc2-shared-ing-1",
            content: "Blocked ingest under shared_sqlite",
          });
          expect(ingRes.ok).toBe(false);
          if (!ingRes.ok) {
            expect(ingRes.code).toBe("READ_ONLY_SECONDARY");
          }

          // Primary promotes its candidate and reads both back to prove shared visibility.
          const primRevPrim = await primHandle.review({
            candidateId: primCandidateIds[0]!,
            decision: "promote",
            payload: { idempotencyKey: "rc2-shared-prim-rev-1" },
          });
          expect(primRevPrim.ok).toBe(true);

          const visible = await primHandle.listProfileRecords({ limit: 50 });
          expect(visible.ok).toBe(true);
          if (!visible.ok) return;
          const contents = visible.value.map((r) => r.content);
          expect(contents.some((c) => c.includes("PRIMARY-CONCURRENT-1"))).toBe(true);
          expect(contents.some((c) => c.includes("SECONDARY-CONCURRENT-2"))).toBe(true);
        } finally {
          expect((await secHandle.close()).ok).toBe(true);
          expect((await primHandle.close()).ok).toBe(true);
        }
      } finally {
        expect((await secondary.close()).ok).toBe(true);
      }
    } finally {
      expect((await primary.close()).ok).toBe(true);
    }
  } finally {
    await removeTree(testRoot);
  }
});
