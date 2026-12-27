import { expect, test } from "nsh/test";
import { createDefaultV3Ports, type MindcoreNodeSnapshot } from "./console-state-ports";

const hubMind = (): MindcoreNodeSnapshot => ({
  id: "mind:hub",
  factoryId: "hub",
  label: "mind:hub",
  rev: 1,
  cognitionCount: 1,
  cognitionNotes: ["先跑单测再提交"],
  candidates: [
    {
      id: "cand-hub-1",
      principal: "hub-chief",
      source: "mindcore",
      kind: "conversation",
      text: "user: 记住偏好\nassistant: 好的",
      status: "pending",
    },
    {
      id: "cand-hub-2",
      principal: "hub-chief",
      source: "mindcore",
      kind: "conversation",
      text: "user: 再记一条\nassistant: 好的",
      status: "pending",
    },
  ],
  liveConnected: true,
});

test("hub scope review and absorbAll resolve hub.hubMind with the factory mind contract", async () => {
  const reviews: unknown[] = [];
  const absorbs: unknown[] = [];
  const hubHandle = {
    mindId: "hub",
    principalId: "hub-chief",
    async review(request: unknown) {
      reviews.push(request);
      return { ok: true as const, value: {} };
    },
    async absorb(request: unknown) {
      absorbs.push(request);
      return { ok: true as const, value: {} };
    },
  };
  const fakeHub = {
    hubMind: () => hubHandle,
    factoryMind: () => null,
  } as unknown as Parameters<typeof createDefaultV3Ports>[0] extends { hub?: infer H } ? H : never;

  const ports = createDefaultV3Ports({
    hub: fakeHub,
    initialMinds: { hub: hubMind() },
  });

  const promoted = await ports.mindcore.review("hub", "cand-hub-1", "promote");
  expect(reviews).toEqual([{ candidateId: "cand-hub-1", decision: "promote" }]);
  expect(promoted.ok).toBe(true);
  expect(promoted.connected).toBe(true);
  expect(promoted.persisted).toBe(true);
  expect(promoted.snapshot?.rev).toBe(2);
  expect(promoted.snapshot?.candidates.find((item) => item.id === "cand-hub-1")?.status).toBe(
    "promoted",
  );

  const absorbed = await ports.mindcore.absorbAll("hub");
  expect(absorbed.ok).toBe(true);
  expect(absorbed.persisted).toBe(true);
  expect(absorbed.snapshot?.candidates.every((item) => item.status === "promoted")).toBe(true);
  expect(absorbed.snapshot?.rev).toBe(3);
  expect(absorbs).toEqual([{ candidateIds: ["cand-hub-2"] }]);
});

test("hub scope absorbAll reads pending candidate ids from the live handle when no snapshot is seeded", async () => {
  const absorbs: unknown[] = [];
  const hubHandle = {
    mindId: "hub",
    principalId: "hub-chief",
    async listProfileRecords() {
      return {
        ok: true as const,
        value: [
          { recordId: "cand-live-1", content: "待归并一", status: "pending" },
          { recordId: "cand-live-2", content: "待归并二", status: "pending" },
          { recordId: "rec-1", content: "已记住", status: "promoted" },
        ],
      };
    },
    async absorb(request: unknown) {
      absorbs.push(request);
      return { ok: true as const, value: {} };
    },
  };
  const fakeHub = {
    hubMind: () => hubHandle,
  } as unknown as Parameters<typeof createDefaultV3Ports>[0] extends { hub?: infer H } ? H : never;

  const ports = createDefaultV3Ports({ hub: fakeHub });
  const absorbed = await ports.mindcore.absorbAll("hub");
  expect(absorbs).toEqual([{ candidateIds: ["cand-live-1", "cand-live-2"] }]);
  expect(absorbed.ok).toBe(true);
  expect(absorbed.connected).toBe(true);
  expect(absorbed.persisted).toBe(true);
});

test("hub scope review and absorbAll prefer hub candidate methods when available", async () => {
  const reviews: unknown[] = [];
  let absorbCalls = 0;
  let failReview = false;
  const fakeHub = {
    hubMind: () => {
      throw new Error("handle fallback should not be used");
    },
    reviewChiefCandidate: async (candidateId: string, action: string) => {
      reviews.push({ candidateId, action });
      if (failReview) return { ok: false as const, code: "UNAVAILABLE" as const, message: "down" };
      return {
        ok: true as const,
        value: { candidateId, status: action === "promote" ? ("promoted" as const) : ("dropped" as const) },
      };
    },
    absorbChiefCandidates: async () => {
      absorbCalls += 1;
      return {
        ok: true as const,
        promoted: 2,
        promotedIds: ["cand-hub-1", "cand-hub-2"],
      };
    },
  } as unknown as Parameters<typeof createDefaultV3Ports>[0] extends { hub?: infer H } ? H : never;

  const ports = createDefaultV3Ports({
    hub: fakeHub,
    initialMinds: { hub: hubMind() },
  });
  const promoted = await ports.mindcore.review("hub", "cand-hub-1", "promote");
  expect(reviews).toEqual([{ candidateId: "cand-hub-1", action: "promote" }]);
  expect(promoted.ok).toBe(true);
  expect(promoted.connected).toBe(true);
  expect(promoted.persisted).toBe(true);
  expect(promoted.snapshot?.rev).toBe(2);
  expect(promoted.snapshot?.candidates.find((item) => item.id === "cand-hub-1")?.status).toBe(
    "promoted",
  );

  const absorbed = await ports.mindcore.absorbAll("hub");
  expect(absorbCalls).toBe(1);
  expect(absorbed.ok).toBe(true);
  expect(absorbed.persisted).toBe(true);
  expect(absorbed.message).toContain("2");
  expect(absorbed.snapshot?.candidates.every((item) => item.status === "promoted")).toBe(true);

  failReview = true;
  const failed = await ports.mindcore.review("hub", "cand-hub-2", "drop");
  expect(failed.ok).toBe(false);
  expect(failed.persisted).toBe(false);
  expect(failed.message).toContain("UNAVAILABLE");
});

test("hub scope absorbAll updates only promotedIds and reports partial failure truthfully", async () => {
  const fakeHub = {
    hubMind: () => {
      throw new Error("handle fallback should not be used");
    },
    absorbChiefCandidates: async () => ({
      ok: false as const,
      code: "UNAVAILABLE" as const,
      message: "second review failed",
      promoted: 1,
      promotedIds: ["cand-hub-1"],
    }),
  } as unknown as Parameters<typeof createDefaultV3Ports>[0] extends { hub?: infer H } ? H : never;

  const ports = createDefaultV3Ports({
    hub: fakeHub,
    initialMinds: { hub: hubMind() },
  });
  const result = await ports.mindcore.absorbAll("hub");
  expect(result.ok).toBe(false);
  expect(result.persisted).toBe(true);
  expect(result.message).toContain("已记住 1 条");
  expect(result.message).toContain("UNAVAILABLE");
  expect(result.snapshot?.rev).toBe(2);
  expect(result.snapshot?.candidates.find((item) => item.id === "cand-hub-1")?.status).toBe(
    "promoted",
  );
  expect(result.snapshot?.candidates.find((item) => item.id === "cand-hub-2")?.status).toBe(
    "pending",
  );
});

test("mstarView.open passes the target factory mounted repoHandle to bridge.openNode", async () => {
  const openCalls: unknown[] = [];
  const repos = [
    {
      repoHandle: "repo_alpha",
      displayName: "alpha",
      defaultBranch: "main",
      ignoresMstar: true,
      headCommit: "aaaaaaaaaaaa",
    },
    {
      repoHandle: "repo_beta",
      displayName: "beta",
      defaultBranch: "main",
      ignoresMstar: true,
      headCommit: "bbbbbbbbbbbb",
    },
    {
      repoHandle: "repo_unbound",
      displayName: "unbound",
      defaultBranch: "main",
      ignoresMstar: true,
      headCommit: "cccccccccccc",
    },
  ];
  const fakeHub = {
    listMountedRepos: (factoryId?: string) => {
      if (factoryId === undefined) return repos;
      if (factoryId === "f-beta") return [repos[1]];
      if (factoryId === "f-alpha") return [repos[0]];
      if (factoryId === "f-unbound") return [repos[2]];
      return [];
    },
    repoBindingFor: (handle: string) =>
      handle === "repo_beta"
        ? "f-beta"
        : handle === "repo_alpha"
          ? "f-alpha"
          : handle === "repo_unbound"
            ? null
            : null,
    mstarViewBridge: {
      openNode: async (target: unknown) => {
        openCalls.push(target);
        return {
          ok: true as const,
          serverKey: "srv_1",
          origin: "http://127.0.0.1:45555",
          url: "http://127.0.0.1:45555/p/f-beta/n1",
          reused: false,
        };
      },
    },
  } as unknown as Parameters<typeof createDefaultV3Ports>[0] extends { hub?: infer H } ? H : never;

  const ports = createDefaultV3Ports({ hub: fakeHub });
  expect((await ports.mstarView.open({ factoryId: "f-beta", nodeId: "n1" })).ok).toBe(true);
  expect(openCalls[0]).toEqual({ deeplinkPath: "/p/f-beta/n1", repoHandle: "repo_beta" });
  const unbound = await ports.mstarView.open({ factoryId: "f-other", nodeId: "n2" });
  expect(unbound.ok).toBe(false);
  expect(unbound.message).toContain("目标工厂未绑定仓库");
  expect(openCalls).toHaveLength(1);
  expect((await ports.mstarView.open({ factoryId: "f-unbound", nodeId: "n3" })).ok).toBe(true);
  expect(openCalls[1]).toEqual({ deeplinkPath: "/p/f-unbound/n3", repoHandle: "repo_unbound" });
});

test("mstarView.open does not treat a partial hub without repoBindingFor as unbound", async () => {
  const openCalls: unknown[] = [];
  const fakeHub = {
    listMountedRepos: () => [],
    mstarViewBridge: {
      openNode: async (target: unknown) => {
        openCalls.push(target);
        return {
          ok: true as const,
          serverKey: "srv_1",
          origin: "http://127.0.0.1:45555",
          url: "http://127.0.0.1:45555/p/f1/n1",
          reused: false,
        };
      },
    },
  } as unknown as Parameters<typeof createDefaultV3Ports>[0] extends { hub?: infer H } ? H : never;

  const ports = createDefaultV3Ports({ hub: fakeHub });
  const result = await ports.mstarView.open({ factoryId: "f1", nodeId: "n1" });
  expect(result.ok).toBe(true);
  expect(openCalls).toEqual([{ deeplinkPath: "/p/f1/n1" }]);
});

test("hub scope falls back to the in-memory snapshot when hub.hubMind is unavailable", async () => {
  const fakeHub = {
    hubMind: () => null,
  } as unknown as Parameters<typeof createDefaultV3Ports>[0] extends { hub?: infer H } ? H : never;
  const ports = createDefaultV3Ports({
    hub: fakeHub,
    initialMinds: { hub: hubMind() },
  });
  const dropped = await ports.mindcore.review("hub", "cand-hub-1", "drop");
  expect(dropped.ok).toBe(true);
  expect(dropped.connected).toBe(false);
  expect(dropped.persisted).toBe(false);
  expect(dropped.snapshot?.candidates.find((item) => item.id === "cand-hub-1")?.status).toBe(
    "dropped",
  );
});

test("factory scope absorbAll promotes pending candidates from native listCandidates across pages", async () => {
  const listCalls: unknown[] = [];
  const reviewCalls: unknown[] = [];
  const absorbs: unknown[] = [];
  const factoryHandle = {
    mindId: "factory:alpha",
    principalId: "factory:alpha",
    async listCandidates(request: unknown) {
      listCalls.push(request);
      const cursor = (request as { readonly cursor?: string } | undefined)?.cursor;
      if (cursor === "page-2") {
        return {
          ok: true as const,
          value: {
            candidates: [{ candidateId: "ext-2", status: "pending" }],
          },
        };
      }
      return {
        ok: true as const,
        value: {
          candidates: [
            { candidateId: "ext-1", status: "pending" },
            { candidateId: "done-1", status: "consumed" },
          ],
          nextCursor: "page-2",
        },
      };
    },
    async review(request: unknown) {
      reviewCalls.push(request);
      return { ok: true as const, value: {} };
    },
    async absorb(request: unknown) {
      absorbs.push(request);
      return { ok: true as const, value: {} };
    },
    async listProfileRecords() {
      throw new Error("legacy listProfileRecords should not be used");
    },
  };
  const fakeHub = {
    factoryMind: () => factoryHandle,
  } as unknown as Parameters<typeof createDefaultV3Ports>[0] extends { hub?: infer H } ? H : never;

  const ports = createDefaultV3Ports({ hub: fakeHub });
  const absorbed = await ports.mindcore.absorbAll("factory-alpha");
  expect(listCalls).toEqual([
    { status: "pending", limit: 100 },
    { status: "pending", limit: 100, cursor: "page-2" },
  ]);
  expect(reviewCalls).toEqual([
    { candidateId: "ext-1", decision: "promote" },
    { candidateId: "ext-2", decision: "promote" },
  ]);
  expect(absorbs).toEqual([]);
  expect(absorbed.ok).toBe(true);
  expect(absorbed.connected).toBe(true);
  expect(absorbed.persisted).toBe(true);
  expect(absorbed.message).toContain("2");
});

test("factory scope absorbAll reports pagination exhaustion truthfully after promoting fetched pages", async () => {
  let listCalls = 0;
  const reviewCalls: unknown[] = [];
  const factoryHandle = {
    mindId: "factory:alpha",
    principalId: "factory:alpha",
    async listCandidates() {
      listCalls += 1;
      return {
        ok: true as const,
        value: {
          candidates: [{ candidateId: `ext-${listCalls}`, status: "pending" }],
          nextCursor: `page-${listCalls + 1}`,
        },
      };
    },
    async review(request: unknown) {
      reviewCalls.push(request);
      return { ok: true as const, value: {} };
    },
    async listProfileRecords() {
      throw new Error("legacy listProfileRecords should not be used");
    },
  };
  const fakeHub = {
    factoryMind: () => factoryHandle,
  } as unknown as Parameters<typeof createDefaultV3Ports>[0] extends { hub?: infer H } ? H : never;
  const initial: MindcoreNodeSnapshot = {
    id: "mind:factory-alpha",
    factoryId: "factory-alpha",
    label: "factory-alpha",
    rev: 1,
    cognitionCount: 0,
    cognitionNotes: [],
    candidates: ["ext-1", "ext-2", "ext-3", "ext-4", "ext-5", "ext-6"].map((id) => ({
      id,
      principal: "factory:alpha",
      source: "mindcore" as const,
      kind: "conversation" as const,
      text: id,
      status: "pending" as const,
    })),
    liveConnected: true,
  };

  const ports = createDefaultV3Ports({
    hub: fakeHub,
    initialMinds: { "factory-alpha": initial },
  });
  const result = await ports.mindcore.absorbAll("factory-alpha");
  expect(listCalls).toBe(5);
  expect(reviewCalls).toEqual(
    ["ext-1", "ext-2", "ext-3", "ext-4", "ext-5"].map((candidateId) => ({
      candidateId,
      decision: "promote",
    })),
  );
  expect(result.ok).toBe(false);
  expect(result.connected).toBe(true);
  expect(result.persisted).toBe(true);
  expect(result.message).toBe("已记住 5 条，仍有更多待归并候选未处理，请再次执行以继续归并。");
  expect(result.snapshot?.rev).toBe(6);
  expect(result.snapshot?.candidates.map((item) => item.status)).toEqual([
    "promoted",
    "promoted",
    "promoted",
    "promoted",
    "promoted",
    "pending",
  ]);
});

test("factory scope absorbAll reports native review partial failure truthfully", async () => {
  const reviewCalls: unknown[] = [];
  const absorbs: unknown[] = [];
  const factoryHandle = {
    mindId: "factory:alpha",
    principalId: "factory:alpha",
    async listCandidates() {
      return {
        ok: true as const,
        value: {
          candidates: [
            { candidateId: "ext-1", status: "pending" },
            { candidateId: "ext-2", status: "pending" },
          ],
        },
      };
    },
    async review(request: unknown) {
      reviewCalls.push(request);
      const candidateId =
        typeof request === "object" && request !== null && "candidateId" in request
          ? request.candidateId
          : undefined;
      if (candidateId === "ext-2") {
        return { ok: false as const, code: "UNAVAILABLE" as const, message: "review down" };
      }
      return { ok: true as const, value: {} };
    },
    async absorb(request: unknown) {
      absorbs.push(request);
      return { ok: true as const, value: {} };
    },
  };
  const fakeHub = {
    factoryMind: () => factoryHandle,
  } as unknown as Parameters<typeof createDefaultV3Ports>[0] extends { hub?: infer H } ? H : never;
  const initial: MindcoreNodeSnapshot = {
    id: "mind:factory-alpha",
    factoryId: "factory-alpha",
    label: "factory-alpha",
    rev: 1,
    cognitionCount: 0,
    cognitionNotes: [],
    candidates: [
      {
        id: "ext-1",
        principal: "factory:alpha",
        source: "mindcore",
        kind: "conversation",
        text: "一",
        status: "pending",
      },
      {
        id: "ext-2",
        principal: "factory:alpha",
        source: "mindcore",
        kind: "conversation",
        text: "二",
        status: "pending",
      },
    ],
    liveConnected: true,
  };

  const ports = createDefaultV3Ports({
    hub: fakeHub,
    initialMinds: { "factory-alpha": initial },
  });
  const result = await ports.mindcore.absorbAll("factory-alpha");
  expect(reviewCalls).toEqual([
    { candidateId: "ext-1", decision: "promote" },
    { candidateId: "ext-2", decision: "promote" },
  ]);
  expect(absorbs).toEqual([]);
  expect(result.ok).toBe(false);
  expect(result.connected).toBe(true);
  expect(result.persisted).toBe(true);
  expect(result.message).toContain("已记住 1 条");
  expect(result.message).toContain("UNAVAILABLE");
  expect(result.snapshot?.rev).toBe(2);
  expect(result.snapshot?.candidates.find((item) => item.id === "ext-1")?.status).toBe(
    "promoted",
  );
  expect(result.snapshot?.candidates.find((item) => item.id === "ext-2")?.status).toBe(
    "pending",
  );
});

test("factory scope absorbAll reports native listCandidates failure truthfully", async () => {
  let absorbCalls = 0;
  const factoryHandle = {
    mindId: "factory:alpha",
    principalId: "factory:alpha",
    async listCandidates() {
      return { ok: false as const, code: "UNAVAILABLE" as const, message: "list down" };
    },
    async absorb() {
      absorbCalls += 1;
      return { ok: true as const, value: {} };
    },
  };
  const fakeHub = {
    factoryMind: () => factoryHandle,
  } as unknown as Parameters<typeof createDefaultV3Ports>[0] extends { hub?: infer H } ? H : never;

  const ports = createDefaultV3Ports({ hub: fakeHub });
  const result = await ports.mindcore.absorbAll("factory-alpha");
  expect(result.ok).toBe(false);
  expect(result.persisted).toBe(false);
  expect(result.message).toContain("UNAVAILABLE");
  expect(absorbCalls).toBe(0);
});
