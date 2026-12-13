import { expect, test } from "nsh/test";
import { buildEnvironmentGuidance, EXTERNAL_REFERENCE, type ExternalGuidance } from "./external-guidance";
import {
  evaluateExternalNodeProof,
  normalizeNodeVersion,
  satisfiesExternalNodeRange,
  type ExternalNodePayload,
} from "./node-check";
import releaseLock from "../../../packages/hub/src/release-lock.json";
import { createHostProofTransport } from "./host-proof-adapter";
import type { HostProofEnvelope, HostProofReport } from "./host-proof";

const RUNTIME_ID = "0123456789abcdef0123456789abcdef";

function envelope(
  outcome: HostProofEnvelope<ExternalNodePayload>["outcome"],
  code: HostProofEnvelope<ExternalNodePayload>["code"],
  summary: string,
  payload?: unknown,
): HostProofEnvelope<ExternalNodePayload> {
  return {
    attemptId: 1,
    cycleId: "cycle-1",
    outcome,
    code,
    summary,
    observedAt: 0,
    ...(payload === undefined ? {} : { payload: payload as ExternalNodePayload }),
  };
}

function verified(version: string) {
  return envelope("verified", null, `node ${version}`, { nodeVersion: version, runtimeId: RUNTIME_ID });
}

function hasFunction(value: unknown): boolean {
  if (typeof value === "function") return true;
  if (Array.isArray(value)) return value.some(hasFunction);
  if (value !== null && typeof value === "object") return Object.values(value).some(hasFunction);
  return false;
}

test("holds the range the release lock carries", () => {
  expect(satisfiesExternalNodeRange(releaseLock.node)).toBe(true);
});

test("evaluates only the ^ and >= alternatives it supports", () => {
  const range = "^1.2.3 || >=2.0.0";
  for (const version of ["1.2.3", "1.9.0", "2.0.0", "3.1.0", "v1.2.3"]) {
    expect(satisfiesExternalNodeRange(version, range)).toBe(true);
  }
  for (const version of ["1.2.2", "0.9.9", "1.3", "not-a-version", ""]) {
    expect(satisfiesExternalNodeRange(version, range)).toBe(false);
  }
  expect(() => satisfiesExternalNodeRange("1.2.3", "~1.2.3")).toThrow("NODE_RANGE_UNSUPPORTED");
});

test("normalizes only a version-shaped string", () => {
  expect(normalizeNodeVersion("v24.23.0")).toBe("24.23.0");
  expect(normalizeNodeVersion("24.23.0")).toBe("24.23.0");
  expect(normalizeNodeVersion("26.13.1")).toBe("26.13.1");
  expect(normalizeNodeVersion("node v24.23.0")).toBeNull();
  expect(normalizeNodeVersion("/Users/owner/.nvm/versions/node/v24.23.0")).toBeNull();
});

test("reuses a compatible external Node unchanged", () => {
  for (const version of ["24.22.3", "24.23.0", "26.13.1"]) {
    const result = evaluateExternalNodeProof(verified(version), "24.23.0");
    expect(result.status).toBe("verified");
    expect(result.code).toBeNull();
    expect(result.observedVersion).toBe(version);
    expect(result.runtimeId).toBe(RUNTIME_ID);
    expect(result.summary).toContain(version);
  }
});

test("reports the selected incompatible version instead of looking for another one", () => {
  const selectedOld = evaluateExternalNodeProof(verified("22.14.0"), "24.23.0");
  expect(selectedOld.status).toBe("incompatible");
  expect(selectedOld.code).toBe("VERSION_MISMATCH");
  expect(selectedOld.observedVersion).toBe("22.14.0");
  expect(selectedOld.runtimeId).toBeNull();

  // The order of the candidates is the native pass's evidence: this verdict only names the one it
  // selected, even when a compatible runtime sits later in the same PATH.
  const selectedNextMajor = evaluateExternalNodeProof(verified("25.9.0"), "24.23.0");
  expect(selectedNextMajor.status).toBe("incompatible");
  expect(selectedNextMajor.observedVersion).toBe("25.9.0");

  const fromNative = evaluateExternalNodeProof(
    envelope("incompatible", "VERSION_MISMATCH", "selected node 24.22.2", {
      nodeVersion: "24.22.2",
      runtimeId: RUNTIME_ID,
    }),
    "24.23.0",
  );
  expect(fromNative.status).toBe("incompatible");
  expect(fromNative.observedVersion).toBe("24.22.2");
});

test("keeps missing, incompatible and unverified distinct", () => {
  const missing = evaluateExternalNodeProof(envelope("missing", "MISSING_TOOL", "no node"), "24.23.0");
  expect(missing.status).toBe("missing");
  expect(missing.code).toBe("MISSING_TOOL");
  expect(missing.observedVersion).toBeNull();

  const unverified = evaluateExternalNodeProof(
    envelope("unverified", "HOST_PATH_UNAVAILABLE", "the host path did not answer"),
    "24.23.0",
  );
  expect(unverified.status).toBe("unverified");
  expect(unverified.code).toBe("HOST_PATH_UNAVAILABLE");
  expect(unverified.observedVersion).toBeNull();

  const stopped = evaluateExternalNodeProof(envelope("stopped", "STOPPED_BY_USER", "stopped by user"), "24.23.0");
  expect(stopped.status).toBe("stopped");
  expect(stopped.code).toBe("STOPPED_BY_USER");
  expect(stopped.runtimeId).toBeNull();
});

test("never downgrades an unreadable payload to missing", () => {
  for (const payload of [
    undefined,
    null,
    "24.23.0",
    {},
    { nodeVersion: "24.23.0" },
    { runtimeId: RUNTIME_ID },
    { nodeVersion: "24.23.0", runtimeId: "" },
    { nodeVersion: "24.23.0", runtimeId: "/Users/owner/.nvm/node" },
    { nodeVersion: 24.23, runtimeId: RUNTIME_ID },
  ]) {
    const result = evaluateExternalNodeProof(envelope("verified", null, "node", payload), "24.23.0");
    expect(result.status).toBe("unverified");
    expect(result.code).toBe("MALFORMED_RESPONSE");
    expect(result.observedVersion).toBeNull();
    expect(result.runtimeId).toBeNull();
  }
});

test("keeps a lone discovered node's own version as standalone evidence", () => {
  const missing = (payload: Record<string, unknown>) =>
    evaluateExternalNodeProof(envelope("missing", "MISSING_TOOL", "search finished", payload), "24.23.0");

  const matching = missing({ nodeFound: true, dshFound: false, nodeVersion: "v24.23.0" });
  expect(matching.status).toBe("missing");
  expect(matching.code).toBe("MISSING_TOOL");
  expect(matching.nodeFound).toBe(true);
  expect(matching.dshFound).toBe(false);
  expect(matching.observedVersion).toBe("24.23.0");
  expect(matching.runtimeId).toBeNull();

  const tooOld = missing({ nodeFound: true, dshFound: false, nodeVersion: "22.14.0" });
  expect(tooOld.status).toBe("missing");
  expect(tooOld.observedVersion).toBe("22.14.0");
  expect(satisfiesExternalNodeRange(tooOld.observedVersion ?? "")).toBe(false);

  const malformed = missing({ nodeFound: true, dshFound: false, nodeVersion: "node v24" });
  expect(malformed.observedVersion).toBeNull();

  // The search never said node was found, so a version beside it proves nothing.
  const unattributed = missing({ nodeFound: false, dshFound: true, nodeVersion: "v24.23.0" });
  expect(unattributed.observedVersion).toBeNull();
});

test("keeps the executables the missing answer named", () => {
  const missing = (payload?: unknown) =>
    evaluateExternalNodeProof(envelope("missing", "MISSING_TOOL", "search finished", payload), "24.23.0");

  const nodeOnly = missing({ nodeFound: false, dshFound: true });
  expect(nodeOnly.status).toBe("missing");
  expect(nodeOnly.nodeFound).toBe(false);
  expect(nodeOnly.dshFound).toBe(true);
  expect(nodeOnly.summary).toContain("node");
  expect(nodeOnly.summary).not.toContain("dsh");

  const dshOnly = missing({ nodeFound: true, dshFound: false });
  expect(dshOnly.nodeFound).toBe(true);
  expect(dshOnly.dshFound).toBe(false);
  expect(dshOnly.summary).toContain("dsh");
  expect(dshOnly.summary).not.toContain("node");

  const both = missing({ nodeFound: false, dshFound: false });
  expect(both.nodeFound).toBe(false);
  expect(both.dshFound).toBe(false);
  expect(both.summary).toContain("node or dsh");

  // An older answer that named no tool must not be read as "both are absent".
  const unnamed = missing();
  expect(unnamed.nodeFound).toBeNull();
  expect(unnamed.dshFound).toBeNull();
  expect(unnamed.summary).not.toContain("node");
  expect(unnamed.summary).not.toContain("dsh");
});

test("scopes the missing guidance to the first blocker the search named", () => {
  const nodeOnly = buildEnvironmentGuidance("missing", undefined, { nodeFound: false, dshFound: true });
  expect(nodeOnly.heading).toBe("安装 Node.js");
  expect(nodeOnly.steps.some((step) => step.command?.includes("npm") ?? false)).toBe(false);
  expect(nodeOnly.steps.some((step) => step.command === `open "https://nodejs.org/dist/v${EXTERNAL_REFERENCE.node}/"`)).toBe(true);

  const dshOnly = buildEnvironmentGuidance("missing", undefined, { nodeFound: true, dshFound: false });
  expect(dshOnly.heading).toBe("安装 DSH");
  expect(dshOnly.steps.some((step) => step.command?.includes("nodejs.org") ?? false)).toBe(false);
  expect(dshOnly.steps.some((step) => step.command === `npm install -g @deepseek-ai/dsh@${EXTERNAL_REFERENCE.dsh}`)).toBe(true);

  // Both absent still names Node first; the DSH install waits for a proven Node.
  const both = buildEnvironmentGuidance("missing", undefined, { nodeFound: false, dshFound: false });
  expect(both.heading).toBe("安装 Node.js");
  expect(both.steps.some((step) => step.command?.includes("npm") ?? false)).toBe(false);

  // An answer that never named a tool claims no installation at all.
  const unnamed = buildEnvironmentGuidance("missing");
  expect(unnamed.heading).toBe("重新确认环境");
  expect(unnamed.steps.some((step) => step.command !== undefined)).toBe(false);
});

test("treats a non-version payload as an unreadable answer", () => {
  const result = evaluateExternalNodeProof(
    envelope("verified", null, "node", { nodeVersion: "node-24", runtimeId: RUNTIME_ID }),
    "24.23.0",
  );
  expect(result.status).toBe("unverified");
  expect(result.code).toBe("MALFORMED_RESPONSE");
  expect(result.summary).not.toContain("node-24");
});

test("redacts credential shapes from a diagnostic summary", () => {
  const result = evaluateExternalNodeProof(
    envelope("unverified", "HOST_PATH_UNAVAILABLE", "bridge refused: token=supersecretvalue"),
    "24.23.0",
  );
  expect(result.summary).not.toContain("supersecretvalue");
  expect(result.summary).toContain("token=[redacted]");
});

test("offers read-only guidance data with no callback, opener or secret", () => {
  for (const kind of ["missing", "incompatible", "unverified"] as const) {
    const guidance: ExternalGuidance = buildEnvironmentGuidance(kind, { node: "24.23.0", dsh: "0.2.0" });
    expect(guidance.kind).toBe(kind);
    expect(guidance.references).toEqual({ node: "24.23.0", dsh: "0.2.0" });
    expect(guidance.steps.length).toBeGreaterThan(0);
    expect(hasFunction(guidance)).toBe(false);
    for (const step of guidance.steps) {
      expect(Object.keys(step).every((key) => ["title", "detail", "command"].includes(key))).toBe(true);
      expect(typeof step.title).toBe("string");
      expect(typeof step.detail).toBe("string");
      expect(step.command === undefined || typeof step.command === "string").toBe(true);
    }
    const serialized = JSON.stringify(guidance);
    expect(serialized).not.toMatch(/sk-[A-Za-z0-9]{16,}/);
    expect(serialized).not.toMatch(/Bearer\s/);
    expect(serialized).not.toContain("不会");
    expect(serialized).not.toMatch(/command -v|--version|sudo/);
  }
  expect(buildEnvironmentGuidance("missing").references).toEqual(EXTERNAL_REFERENCE);
});

function shippedNodeTransport(environmentCheck: (attempt: string) => Promise<string>) {
  return createHostProofTransport({
    bridge: {
      environmentCheck,
      dshCheck: async () => "",
      accountCheck: async () => "",
      cancel: async () => "",
    },
    brain: {
      descriptor: {
        id: "dsh",
        label: "DSH",
        profile: "factory",
        plugin: { name: "@deepseek-ai/dsh-foreman-sdk", version: "0.0.0" },
      },
      checkAccount: async () => {
        throw new Error("the node check never asks the account route");
      },
    },
  });
}

async function nodeReportOf(environmentCheck: (attempt: string) => Promise<string>) {
  // The transport answers `unknown` on purpose; the runner is what validates it.
  const report = (await shippedNodeTransport(environmentCheck)(
    { check: "node", cycleId: "cycle-1", attemptId: 1 },
    new AbortController().signal,
  )) as HostProofReport<ExternalNodePayload> | null;
  if (report === null) throw new Error("the shipped transport refused the node check");
  return evaluateExternalNodeProof(
    envelope(report.outcome, report.code ?? null, report.summary, report.payload),
    "24.23.0",
  );
}

test("accepts the node payload the shipped transport reports", async () => {
  const result = await nodeReportOf(async (attempt) =>
    JSON.stringify({
      attempt,
      status: "found",
      runtimeId: RUNTIME_ID,
      nodeVersion: "v24.23.0",
      shell: "/bin/zsh",
      tools: ["node", "dsh"],
    }),
  );
  expect(result.status).toBe("verified");
  expect(result.observedVersion).toBe("24.23.0");
  expect(result.runtimeId).toBe(RUNTIME_ID);
});

test("keeps the native search's answer through the shipped transport", async () => {
  const nodeOnly = await nodeReportOf(async (attempt) =>
    JSON.stringify({ attempt, status: "missing", tools: { node: "missing", dsh: "found" } }),
  );
  expect(nodeOnly.status).toBe("missing");
  expect(nodeOnly.nodeFound).toBe(false);
  expect(nodeOnly.dshFound).toBe(true);

  const dshOnly = await nodeReportOf(async (attempt) =>
    JSON.stringify({
      attempt,
      status: "missing",
      tools: { node: "found", dsh: "missing" },
      nodeVersion: "v24.23.0",
    }),
  );
  expect(dshOnly.nodeFound).toBe(true);
  expect(dshOnly.dshFound).toBe(false);
  expect(dshOnly.observedVersion).toBe("24.23.0");
  expect(dshOnly.runtimeId).toBeNull();

  const unversionedLoneNode = await nodeReportOf(async (attempt) =>
    JSON.stringify({
      attempt,
      status: "missing",
      tools: { node: "found", dsh: "missing" },
      nodeVersion: "node v24.23.0",
    }),
  );
  expect(unversionedLoneNode.observedVersion).toBeNull();

  const unattributed = await nodeReportOf(async (attempt) =>
    JSON.stringify({
      attempt,
      status: "missing",
      tools: { node: "missing", dsh: "found" },
      nodeVersion: "v24.23.0",
    }),
  );
  expect(unattributed.observedVersion).toBeNull();

  const both = await nodeReportOf(async (attempt) =>
    JSON.stringify({ attempt, status: "missing", tools: { node: "missing", dsh: "missing" } }),
  );
  expect(both.nodeFound).toBe(false);
  expect(both.dshFound).toBe(false);

  const unnamed = await nodeReportOf(async (attempt) =>
    JSON.stringify({ attempt, status: "missing", tools: null }),
  );
  expect(unnamed.nodeFound).toBeNull();
  expect(unnamed.dshFound).toBeNull();
});
