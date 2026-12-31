import { expect, test } from "nsh/test";
import {
  DEFAULT_HC_LABEL_SYNC_ENABLED,
  createDefaultV3Ports,
  readHcLabelSyncEnabled,
  type DefaultV3PortsOptions,
  type MindcoreNodeSnapshot,
  type SceneHubV08Extensions,
  type UpsertActorIdentityInput,
  type AdoptExternalActorInput,
} from "./console-state-ports";
import type { FactoryId } from "../../../packages/node/src/domain/ids.ts";

const hubOf = (hub: unknown): DefaultV3PortsOptions["hub"] => hub as DefaultV3PortsOptions["hub"];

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

const factoryMindSnapshot = (
  candidates: ReadonlyArray<readonly [id: string, text: string]>,
): MindcoreNodeSnapshot => ({
  id: "mind:factory-alpha",
  factoryId: "factory-alpha",
  label: "factory-alpha",
  rev: 1,
  cognitionCount: 0,
  cognitionNotes: [],
  candidates: candidates.map(([id, text]) => ({
    id,
    principal: "factory:alpha",
    source: "mindcore" as const,
    kind: "conversation" as const,
    text,
    status: "pending" as const,
  })),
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
  const fakeHub = hubOf({
    hubMind: () => hubHandle,
    factoryMind: () => null,
  });

  const ports = createDefaultV3Ports({ hub: fakeHub, initialMinds: { hub: hubMind() } });

  const promoted = await ports.mindcore.review("hub", "cand-hub-1", "promote");
  expect(reviews).toEqual([{ candidateId: "cand-hub-1", decision: "promote" }]);
  expect(promoted).toMatchObject({ ok: true, connected: true, persisted: true });
  expect(promoted.snapshot?.rev).toBe(2);
  expect(promoted.snapshot?.candidates.find((item) => item.id === "cand-hub-1")?.status).toBe(
    "promoted",
  );

  const absorbed = await ports.mindcore.absorbAll("hub");
  expect(absorbed).toMatchObject({ ok: true, persisted: true });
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
  const ports = createDefaultV3Ports({ hub: hubOf({ hubMind: () => hubHandle }) });
  const absorbed = await ports.mindcore.absorbAll("hub");
  expect(absorbs).toEqual([{ candidateIds: ["cand-live-1", "cand-live-2"] }]);
  expect(absorbed).toMatchObject({ ok: true, connected: true, persisted: true });
});

test("hub scope review and absorbAll prefer hub candidate methods when available", async () => {
  const reviews: unknown[] = [];
  let absorbCalls = 0;
  let failReview = false;
  const fakeHub = hubOf({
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
  });

  const ports = createDefaultV3Ports({ hub: fakeHub, initialMinds: { hub: hubMind() } });
  const promoted = await ports.mindcore.review("hub", "cand-hub-1", "promote");
  expect(reviews).toEqual([{ candidateId: "cand-hub-1", action: "promote" }]);
  expect(promoted).toMatchObject({ ok: true, connected: true, persisted: true });
  expect(promoted.snapshot?.rev).toBe(2);
  expect(promoted.snapshot?.candidates.find((item) => item.id === "cand-hub-1")?.status).toBe(
    "promoted",
  );

  const absorbed = await ports.mindcore.absorbAll("hub");
  expect(absorbCalls).toBe(1);
  expect(absorbed).toMatchObject({ ok: true, persisted: true });
  expect(absorbed.message).toContain("2");
  expect(absorbed.snapshot?.candidates.every((item) => item.status === "promoted")).toBe(true);

  failReview = true;
  const failed = await ports.mindcore.review("hub", "cand-hub-2", "drop");
  expect(failed).toMatchObject({ ok: false, persisted: false });
  expect(failed.message).toContain("UNAVAILABLE");
});

test("hub scope absorbAll updates only promotedIds and reports partial failure truthfully", async () => {
  const fakeHub = hubOf({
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
  });

  const ports = createDefaultV3Ports({ hub: fakeHub, initialMinds: { hub: hubMind() } });
  const result = await ports.mindcore.absorbAll("hub");
  expect(result).toMatchObject({ ok: false, persisted: true });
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
  const bindings: Readonly<Record<string, string | null>> = {
    repo_beta: "f-beta",
    repo_alpha: "f-alpha",
    repo_unbound: null,
  };
  const fakeHub = hubOf({
    listMountedRepos: (factoryId?: string) => {
      if (factoryId === undefined) return repos;
      if (factoryId === "f-beta") return [repos[1]];
      if (factoryId === "f-alpha") return [repos[0]];
      if (factoryId === "f-unbound") return [repos[2]];
      return [];
    },
    repoBindingFor: (handle: string) => bindings[handle] ?? null,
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
  });

  const ports = createDefaultV3Ports({ hub: fakeHub });
  expect((await ports.mstarView.open({ factoryId: "f-beta", nodeId: "n1" })).ok).toBe(true);
  expect(openCalls[0]).toEqual({ deeplinkPath: "/", repoHandle: "repo_beta" });
  const unbound = await ports.mstarView.open({ factoryId: "f-other", nodeId: "n2" });
  expect(unbound.ok).toBe(false);
  expect(unbound.message).toContain("目标工厂未绑定仓库");
  expect(openCalls).toHaveLength(1);
  expect((await ports.mstarView.open({ factoryId: "f-unbound", nodeId: "n3" })).ok).toBe(true);
  expect(openCalls[1]).toEqual({ deeplinkPath: "/", repoHandle: "repo_unbound" });
});

test("mstarView.open does not treat a partial hub without repoBindingFor as unbound", async () => {
  const openCalls: unknown[] = [];
  const fakeHub = hubOf({
    listMountedRepos: () => [],
    mstarViewBridge: {
      openNode: async (target: unknown) => {
        openCalls.push(target);
        return {
          ok: true as const,
          serverKey: "srv_1",
          origin: "http://127.0.0.1:45555",
          url: "http://127.0.0.1:45555/",
          reused: false,
        };
      },
    },
  });

  const ports = createDefaultV3Ports({ hub: fakeHub });
  expect((await ports.mstarView.open({ factoryId: "f1", nodeId: "n1" })).ok).toBe(true);
  expect(openCalls).toEqual([{ deeplinkPath: "/" }]);
});

test("mstarView.open resolves real /p/ deeplinks by priority, uses isolated bridge, and never falls back to /p/<factoryId>/<nodeId>", async () => {
  const sharedCalls: unknown[] = [];
  const isolatedCalls: unknown[] = [];
  const bridgeLookups: unknown[] = [];
  let refreshCalls = 0;
  let snapshot: unknown = null;

  const isolatedBridge = {
    lastSnapshot: () => snapshot,
    refresh: async () => {
      refreshCalls += 1;
      snapshot = {
        review: {
          bundles: [
            {
              bundleId: "notes:iter-1/plan",
              pendingCount: 1,
              deeplinkPath: "/p/notes/iter-1/plan",
              primaryFile: "summary.md",
            },
          ],
        },
      };
      return { ok: true as const, snapshot };
    },
    openNode: async (target: unknown) => {
      isolatedCalls.push(target);
      return {
        ok: true as const,
        serverKey: "srv_iso",
        origin: "http://127.0.0.1:45556",
        url: "http://127.0.0.1:45556/p/notes/iter-1/plan",
        reused: true,
      };
    },
  };

  let resolverResult: { readonly deeplinkPath: string; readonly file?: string; readonly repoHandle?: string } | null = null;
  const fakeHub = hubOf({
    getMstarViewBridge: (factoryId: string, repoHandle?: string) => {
      bridgeLookups.push({ factoryId, repoHandle });
      return factoryId === "f-iso" ? isolatedBridge : null;
    },
    resolveMstarDeeplink: () => resolverResult,
    mstarViewBridge: {
      openNode: async (target: unknown) => {
        sharedCalls.push(target);
        return {
          ok: true as const,
          serverKey: "srv_shared",
          origin: "http://127.0.0.1:45557",
          url: "http://127.0.0.1:45557/",
          reused: false,
        };
      },
    },
  });

  const ports = createDefaultV3Ports({ hub: fakeHub });

  // 1) Explicit valid deeplinkPath wins directly.
  await ports.mstarView.open({
    factoryId: "f-iso",
    nodeId: "n1",
    deeplinkPath: "/p/evidence/run-1/report",
    repoHandle: "repo_iso",
  });
  expect(isolatedCalls.at(-1)).toEqual({
    deeplinkPath: "/p/evidence/run-1/report",
    repoHandle: "repo_iso",
  });

  // 2a) Invalid explicit deeplinkPath is rejected; hub.resolveMstarDeeplink supplies path/file/repoHandle.
  resolverResult = {
    deeplinkPath: "/p/iterations/001/direction",
    file: "direction.md",
    repoHandle: "repo_from_resolver",
  };
  await ports.mstarView.open({
    factoryId: "f-iso",
    nodeId: "n1",
    deeplinkPath: "/p/f-iso/n1",
  });
  expect(isolatedCalls.at(-1)).toEqual({
    deeplinkPath: "/p/iterations/001/direction",
    file: "direction.md",
    repoHandle: "repo_from_resolver",
  });

  // 2b) Resolver miss refreshes empty isolated snapshot once and matches review.bundles.
  resolverResult = null;
  await ports.mstarView.open({ factoryId: "f-iso", nodeId: "n1" });
  expect(refreshCalls).toBe(1);
  expect(isolatedCalls.at(-1)).toEqual({
    deeplinkPath: "/p/notes/iter-1/plan",
    file: "summary.md",
  });

  // 3) Empty snapshot derives /p/<root>/<relPath> from exact bundleId.
  snapshot = { review: { bundles: [] } };
  await ports.mstarView.open({
    factoryId: "f-iso",
    nodeId: "n1",
    bundleId: "evidence:check/pass",
  });
  expect(isolatedCalls.at(-1)).toEqual({ deeplinkPath: "/p/evidence/check/pass" });

  // 4) Unmatched bundleId & unsafe deeplinkPath safely fall back to "/".
  await ports.mstarView.open({
    factoryId: "f-iso",
    nodeId: "n1",
    deeplinkPath: "/p/notes/../secret?x=1",
    bundleId: "unknown:foo",
  });
  expect(isolatedCalls.at(-1)).toEqual({ deeplinkPath: "/" });

  // Shared bridge was never used for isolated factory.
  expect(sharedCalls).toHaveLength(0);
  expect(bridgeLookups[0]).toEqual({ factoryId: "f-iso", repoHandle: "repo_iso" });
  expect(bridgeLookups[1]).toEqual({ factoryId: "f-iso", repoHandle: "repo_from_resolver" });
});

test("mstarView.recordDecision omits option for lock actions, forwards supersedes, and selects isolated bridge", async () => {
  const sharedCalls: unknown[] = [];
  const isolatedCalls: Record<string, unknown>[] = [];
  const fakeHub = hubOf({
    listMountedRepos: () => [
      { repoHandle: "repo_iso", displayName: "iso", defaultBranch: "main", ignoresMstar: true, headCommit: "111" },
    ],
    repoBindingFor: (handle: string) => (handle === "repo_iso" ? "f-iso" : null),
    getMstarViewBridge: (factoryId: string, repoHandle?: string) =>
      factoryId === "f-iso" && repoHandle === "repo_iso"
        ? {
            decide: async (input: Record<string, unknown>) => {
              isolatedCalls.push(input);
              return { ok: true as const, data: {} };
            },
          }
        : null,
    mstarViewBridge: {
      decide: async (input: unknown) => {
        sharedCalls.push(input);
        return { ok: true as const, data: {} };
      },
    },
  });

  const ports = createDefaultV3Ports({ hub: fakeHub });

  // kind: "lock" omits option and forwards supersedes.
  const lockRes = await ports.mstarView.recordDecision({
    factoryId: "f-iso",
    nodeId: "n1",
    decisionId: "dec-lock",
    optionId: "lock-direction",
    bundle: "notes:iter-1/dir",
    key: "direction",
    revision: 2,
    action: "lock-direction",
    kind: "lock",
    supersedes: "dec-old-1",
    humanConfirmed: true,
    source: "owner_click",
  });
  expect(lockRes.ok).toBe(true);
  expect("option" in isolatedCalls[0]!).toBe(false);
  expect(isolatedCalls[0]).toMatchObject({
    bundle: "notes:iter-1/dir",
    key: "direction",
    revision: 2,
    action: "lock-direction",
    supersedes: "dec-old-1",
    humanConfirmed: true,
    source: "owner_click",
  });

  // request-revision also omits option even without kind: "lock".
  await ports.mstarView.recordDecision({
    factoryId: "f-iso",
    nodeId: "n1",
    decisionId: "dec-rev",
    optionId: "request-revision",
    bundle: "notes:iter-1/dir",
    action: "request-revision",
    supersedes: "   ",
    humanConfirmed: true,
    source: "owner_click",
  });
  expect("option" in isolatedCalls[1]!).toBe(false);
  expect("supersedes" in isolatedCalls[1]!).toBe(false);

  // Regular decision preserves option.
  await ports.mstarView.recordDecision({
    factoryId: "f-iso",
    nodeId: "n1",
    decisionId: "dec-opt",
    optionId: "opt-a",
    bundle: "notes:iter-1/q1",
    humanConfirmed: true,
    source: "owner_click",
  });
  expect(isolatedCalls[2]).toMatchObject({
    action: "opt-a",
    option: "opt-a",
  });
  expect(sharedCalls).toHaveLength(0);
});

test("hub scope falls back to the in-memory snapshot when hub.hubMind is unavailable", async () => {
  const ports = createDefaultV3Ports({
    hub: hubOf({ hubMind: () => null }),
    initialMinds: { hub: hubMind() },
  });
  const dropped = await ports.mindcore.review("hub", "cand-hub-1", "drop");
  expect(dropped).toMatchObject({ ok: true, connected: false, persisted: false });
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
          value: { candidates: [{ candidateId: "ext-2", status: "pending" }] },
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
  const ports = createDefaultV3Ports({ hub: hubOf({ factoryMind: () => factoryHandle }) });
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
  expect(absorbed).toMatchObject({ ok: true, connected: true, persisted: true });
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
  const initial = factoryMindSnapshot([
    ["ext-1", "ext-1"],
    ["ext-2", "ext-2"],
    ["ext-3", "ext-3"],
    ["ext-4", "ext-4"],
    ["ext-5", "ext-5"],
    ["ext-6", "ext-6"],
  ]);

  const ports = createDefaultV3Ports({
    hub: hubOf({ factoryMind: () => factoryHandle }),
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
  expect(result).toMatchObject({ ok: false, connected: true, persisted: true });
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

  const ports = createDefaultV3Ports({
    hub: hubOf({ factoryMind: () => factoryHandle }),
    initialMinds: {
      "factory-alpha": factoryMindSnapshot([
        ["ext-1", "一"],
        ["ext-2", "二"],
      ]),
    },
  });
  const result = await ports.mindcore.absorbAll("factory-alpha");
  expect(reviewCalls).toEqual([
    { candidateId: "ext-1", decision: "promote" },
    { candidateId: "ext-2", decision: "promote" },
  ]);
  expect(absorbs).toEqual([]);
  expect(result).toMatchObject({ ok: false, connected: true, persisted: true });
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
  const ports = createDefaultV3Ports({ hub: hubOf({ factoryMind: () => factoryHandle }) });
  const result = await ports.mindcore.absorbAll("factory-alpha");
  expect(result).toMatchObject({ ok: false, persisted: false });
  expect(result.message).toContain("UNAVAILABLE");
  expect(absorbCalls).toBe(0);
});

test("readHcLabelSyncEnabled defaults on and honors present, false and throwing accessors", () => {
  expect(DEFAULT_HC_LABEL_SYNC_ENABLED).toBe(true);
  expect(readHcLabelSyncEnabled(null)).toBe(true);
  expect(readHcLabelSyncEnabled({})).toBe(true);
  expect(readHcLabelSyncEnabled({ getHcLabelSyncEnabled: () => true })).toBe(true);
  expect(readHcLabelSyncEnabled({ getHcLabelSyncEnabled: () => false })).toBe(false);
  expect(
    readHcLabelSyncEnabled({
      getHcLabelSyncEnabled: () => {
        throw new Error("preference unreadable");
      },
    }),
  ).toBe(true);
});

test("v0.8 optional hub extensions and factoryId identity inputs work via structural typeof guards", async () => {
  const seenInputs: string[] = [];
  const hub: SceneHubV08Extensions = {
    async acknowledgeDecision(input) {
      seenInputs.push(`${input.decisionId}:${input.source}:${input.optionId}`);
      return {
        ok: true,
        acknowledged: true,
        deliveredToOrche: input.source !== "mstar_view",
        ...(input.source === "mstar_view" ? { deliveryCode: "NO_ORCHE" } : {}),
        message: "已记录拍板",
      };
    },
    async readActorTail(input) {
      return { ok: true, value: { address: input.address, text: `tail:${input.lines ?? 20}` } };
    },
    async launchFactoryOrche(input) {
      seenInputs.push(`launch:${input.factoryId}:${input.task}`);
      return { dispatched: true };
    },
    async refreshProjectHarnessState(factoryId) {
      seenInputs.push(`refresh:${factoryId ?? "all"}`);
    },
  };

  const emptyHub: SceneHubV08Extensions = {};
  expect(typeof emptyHub.acknowledgeDecision === "function").toBe(false);
  expect(typeof emptyHub.readActorTail === "function").toBe(false);

  if (typeof hub.acknowledgeDecision === "function") {
    const res = await hub.acknowledgeDecision({
      decisionId: "d-1",
      optionId: "approve",
      source: "outbox",
      targetActorId: "actor-1",
    });
    expect(res).toEqual({
      ok: true,
      acknowledged: true,
      deliveredToOrche: true,
      message: "已记录拍板",
    });
  }
  if (typeof hub.readActorTail === "function") {
    const tail = await hub.readActorTail({ address: "hc:session/1", lines: 30 });
    expect(tail).toEqual({ ok: true, value: { address: "hc:session/1", text: "tail:30" } });
  }
  if (typeof hub.launchFactoryOrche === "function") {
    await hub.launchFactoryOrche({ factoryId: "f-1" as FactoryId, task: "实现多仓归属", repoHandle: "repo-a" });
  }
  if (typeof hub.refreshProjectHarnessState === "function") {
    await hub.refreshProjectHarnessState("f-1" as FactoryId);
  }
  expect(seenInputs).toEqual(["d-1:outbox:approve", "launch:f-1:实现多仓归属", "refresh:f-1"]);

  const identityCalls: UpsertActorIdentityInput[] = [];
  const adoptCalls: AdoptExternalActorInput[] = [];
  const collabHub = {
    async upsertActorIdentity(input: UpsertActorIdentityInput) {
      identityCalls.push(input);
      return { ok: true };
    },
    async adoptExternalActor(input: AdoptExternalActorInput) {
      adoptCalls.push(input);
      return { ok: true };
    },
  };
  await collabHub.upsertActorIdentity({ actorId: "a-1", alias: "pm-a", factoryId: "f-1" });
  await collabHub.adoptExternalActor({ address: "hc:ext/1", alias: "ext-a", factoryId: "f-1" });
  expect(identityCalls[0]?.factoryId).toBe("f-1");
  expect(adoptCalls[0]?.factoryId).toBe("f-1");
});
