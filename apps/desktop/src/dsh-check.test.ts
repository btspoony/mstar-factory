import { expect, test } from "nsh/test";
import {
  buildDshGuidance,
  evaluateExternalDshProof,
  type DshExpectation,
  type ExternalDshPayload,
} from "./dsh-check";
import { DSH_BRAIN_PROFILE } from "./dsh-brain";
import type { HostProofEnvelope } from "./host-proof";
import releaseLock from "../../../packages/hub/src/release-lock.json";

const LOCKED_DSH: string = releaseLock.dsh;
const LOCKED_NODE: string = releaseLock.node;
const RUNTIME = "0123456789abcdef0123456789abcdef";
const CYCLE = "cycle-1";
const EXPECTED: DshExpectation = {
  dshVersion: LOCKED_DSH,
  cycleId: CYCLE,
  runtimeId: RUNTIME,
  profileId: DSH_BRAIN_PROFILE,
};

const DEDICATED: ExternalDshPayload = {
  runtimeId: RUNTIME,
  version: LOCKED_DSH,
  profileId: DSH_BRAIN_PROFILE,
  dshHome: "0123456789abcdef",
  workspaceDir: "fedcba9876543210",
};

function proof(
  payload: ExternalDshPayload,
  overrides: Partial<HostProofEnvelope<ExternalDshPayload>> = {},
): HostProofEnvelope<ExternalDshPayload> {
  return {
    attemptId: 1,
    cycleId: CYCLE,
    outcome: "verified",
    code: null,
    summary: "the DSH runtime reports the locked version through the resolved node",
    observedAt: 1,
    payload,
    ...overrides,
  };
}

test("a locked version naming the proven profile and dedicated target is verified", () => {
  const result = evaluateExternalDshProof(proof(DEDICATED), EXPECTED);
  expect(result.status).toBe("verified");
  expect(result.code).toBeNull();
  expect(result.observedVersion).toBe(LOCKED_DSH);
  expect(result.verifiedTarget).toEqual({
    runtimeId: RUNTIME,
    version: LOCKED_DSH,
    profileId: DSH_BRAIN_PROFILE,
    dshHome: "0123456789abcdef",
    workspaceDir: "fedcba9876543210",
  });
});

test("a reply that omits the profile or a target identity is unverified", () => {
  const partial: ExternalDshPayload[] = [
    { runtimeId: RUNTIME, version: LOCKED_DSH, dshHome: "0123456789abcdef", workspaceDir: "fedcba9876543210" },
    { runtimeId: RUNTIME, version: LOCKED_DSH, profileId: "factory-brain", workspaceDir: "fedcba9876543210" },
    { runtimeId: RUNTIME, version: LOCKED_DSH, profileId: "factory-brain", dshHome: "0123456789abcdef" },
    { ...DEDICATED, profileId: "" },
    { ...DEDICATED, dshHome: "/home/me/.dsh" },
  ];
  for (const payload of partial) {
    const result = evaluateExternalDshProof(proof(payload), EXPECTED);
    expect(result.status).toBe("unverified");
    expect(result.code).toBe("MALFORMED_RESPONSE");
    expect(result.verifiedTarget).toBeUndefined();
  }
});

test("a personal profile that fits every other shape is unverified, not a pass", () => {
  for (const profileId of ["default", "personal", `${DSH_BRAIN_PROFILE}-copy`]) {
    const result = evaluateExternalDshProof(proof({ ...DEDICATED, profileId }), EXPECTED);
    expect(result.status).toBe("unverified");
    expect(result.code).toBe("MALFORMED_RESPONSE");
    expect(result.verifiedTarget).toBeUndefined();
  }
});

test("a lock-time version that differs from the locked pair is incompatible", () => {
  const result = evaluateExternalDshProof(proof({ ...DEDICATED, version: "0.3.0-rc.0" }), EXPECTED);
  expect(result.status).toBe("incompatible");
  expect(result.code).toBe("VERSION_MISMATCH");
  expect(result.observedVersion).toBe("0.3.0-rc.0");
  expect(result.verifiedTarget).toBeUndefined();
});

test("one identity for both target directories, or a path, is unverified", () => {
  for (const payload of [
    { ...DEDICATED, workspaceDir: "0123456789abcdef" },
    { ...DEDICATED, dshHome: "0123456789abcde" },
    { ...DEDICATED, workspaceDir: "FEDCBA9876543210" },
  ]) {
    const result = evaluateExternalDshProof(proof(payload), EXPECTED);
    expect(result.status).toBe("unverified");
    expect(result.code).toBe("MALFORMED_RESPONSE");
    expect(result.verifiedTarget).toBeUndefined();
  }
});

test("only a conclusive absence is missing, and it never carries a target", () => {
  const result = evaluateExternalDshProof(
    proof(DEDICATED, { outcome: "missing", code: "MISSING_TOOL", summary: "the external setup has no dsh" }),
    EXPECTED,
  );
  expect(result.status).toBe("missing");
  expect(result.code).toBe("MISSING_TOOL");
  expect(result.verifiedTarget).toBeUndefined();
});

test("a version-only or unreadable reply is unverified rather than ready or absent", () => {
  const versionOnly = evaluateExternalDshProof(proof({ version: LOCKED_DSH }), EXPECTED);
  expect(versionOnly.status).toBe("unverified");
  expect(versionOnly.code).toBe("MALFORMED_RESPONSE");

  const noPayload = evaluateExternalDshProof(
    { attemptId: 1, cycleId: CYCLE, outcome: "verified", code: null, summary: "ok", observedAt: 1 },
    EXPECTED,
  );
  expect(noPayload.status).toBe("unverified");
  expect(noPayload.code).toBe("MALFORMED_RESPONSE");
});

test("an answer from another cycle or another runtime is not evidence", () => {
  const otherCycle = evaluateExternalDshProof(proof(DEDICATED, { cycleId: "cycle-0" }), EXPECTED);
  expect(otherCycle.status).toBe("unverified");
  expect(otherCycle.code).toBe("STALE_ATTEMPT");

  const otherRuntime = evaluateExternalDshProof(
    proof({ ...DEDICATED, runtimeId: "fedcba9876543210fedcba9876543210" }),
    EXPECTED,
  );
  expect(otherRuntime.status).toBe("unverified");
  expect(otherRuntime.code).toBe("MALFORMED_RESPONSE");
});

test("the host's own unverified and stopped verdicts pass through", () => {
  const timedOut = evaluateExternalDshProof(
    proof(DEDICATED, { outcome: "unverified", code: "TIMEOUT", summary: "no answer" }),
    EXPECTED,
  );
  expect(timedOut.status).toBe("unverified");
  expect(timedOut.code).toBe("TIMEOUT");
  expect(timedOut.verifiedTarget).toBeUndefined();

  const stopped = evaluateExternalDshProof(
    proof(DEDICATED, { outcome: "stopped", code: "STOPPED_BY_USER", summary: "stopped" }),
    EXPECTED,
  );
  expect(stopped.status).toBe("stopped");
  expect(stopped.code).toBe("STOPPED_BY_USER");
});

test("diagnostics leave redacted", () => {
  const result = evaluateExternalDshProof(
    proof(DEDICATED, { summary: "profile read failed: api_key=abcdefgh12345 for sk-abcdefghijklmnopqrst" }),
    EXPECTED,
  );
  expect(result.summary).not.toContain("abcdefgh12345");
  expect(result.summary).not.toContain("sk-abcdefghijklmnopqrst");
  expect(result.summary).toContain("[redacted]");
});

test("guidance is structured read-only text with no execution hook", () => {
  const reference = { node: LOCKED_NODE, dsh: LOCKED_DSH };
  for (const kind of ["missing", "incompatible", "unverified"] as const) {
    const guidance = buildDshGuidance(kind, reference);
    expect(guidance.kind).toBe(kind);
    expect(guidance.heading.length).toBeGreaterThan(0);
    expect(guidance.steps.length).toBeGreaterThan(0);
    expect(guidance.references).toEqual(reference);
    const nested = [...Object.values(guidance), ...guidance.steps.flatMap((step) => Object.values(step))];
    expect(nested.some((value) => typeof value === "function")).toBe(false);
    const serialized = JSON.stringify(guidance);
    expect(serialized).not.toContain("不会");
    expect(serialized).not.toMatch(/command -v|--version|sudo/);
  }

  // A version replacement names the exact pin; every profile gap has its own heading and no
  // command, and only a proven missing target mentions creating one.
  const version = buildDshGuidance("incompatible", reference, "VERSION_MISMATCH");
  expect(version.heading).toBe("更换 DSH 版本");
  expect(version.steps.some((step) => step.command === `npm install -g @deepseek-ai/dsh@${LOCKED_DSH}`)).toBe(true);

  const missing = buildDshGuidance("incompatible", reference, "PROFILE_MISSING");
  expect(missing.heading).toBe("创建 Foreman 专用配置");
  expect(missing.steps.some((step) => step.command !== undefined)).toBe(false);
  expect(JSON.stringify(missing)).toContain("创建 Foreman 配置");

  const unsafe = buildDshGuidance("incompatible", reference, "PROFILE_UNSAFE");
  expect(unsafe.heading).toBe("修复专用配置目录");
  expect(unsafe.heading).not.toBe(missing.heading);
  expect(unsafe.steps.some((step) => step.command !== undefined)).toBe(false);
  expect(JSON.stringify(unsafe)).not.toContain("创建 Foreman 配置");

  const composition = buildDshGuidance("incompatible", reference, "COMPOSITION_MISMATCH");
  expect(composition.heading).toBe("检查现有专用配置");
  expect(composition.heading).not.toBe(missing.heading);
  expect(composition.steps.some((step) => step.command !== undefined)).toBe(false);

  const genericProfile = buildDshGuidance("incompatible", reference, "PROFILE_MISMATCH");
  expect(genericProfile.heading).toBe("检查现有专用配置");
  expect(JSON.stringify(genericProfile)).not.toContain("创建 Foreman 配置");
});

test("a profile gap is typed and never shares the version code", () => {
  const cases = [
    { code: "VERSION_MISMATCH", gap: null },
    { code: "PROFILE_MISSING", gap: "missing" },
    { code: "PROFILE_UNSAFE", gap: "unsafe" },
    { code: "COMPOSITION_MISMATCH", gap: "composition" },
    { code: "PROFILE_MISMATCH", gap: null },
  ] as const;
  for (const candidate of cases) {
    const result = evaluateExternalDshProof(
      proof(DEDICATED, { outcome: "incompatible", code: candidate.code }),
      EXPECTED,
    );
    expect(result.status).toBe("incompatible");
    expect(result.code).toBe(candidate.code);
    expect(result.profile).toBe(candidate.gap);
    expect(result.verifiedTarget).toBeUndefined();
  }

  const verified = evaluateExternalDshProof(proof(DEDICATED), EXPECTED);
  expect(verified.profile).toBeNull();
  const missing = evaluateExternalDshProof(proof(DEDICATED, { outcome: "missing", code: "MISSING_TOOL" }), EXPECTED);
  expect(missing.profile).toBeNull();
  const timedOut = evaluateExternalDshProof(proof(DEDICATED, { outcome: "unverified", code: "TIMEOUT" }), EXPECTED);
  expect(timedOut.profile).toBeNull();
});
