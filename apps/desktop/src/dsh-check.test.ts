import { expect, test } from "nsh/test";
import {
  buildDshGuidance,
  evaluateExternalDshProof,
  type DshExpectation,
  type ExternalDshPayload,
} from "./dsh-check";
import type { HostProofEnvelope } from "./host-proof";

const LOCKED_DSH = "0.2.3-alpha.3";
const RUNTIME = "0123456789abcdef0123456789abcdef";
const CYCLE = "cycle-1";
const EXPECTED: DshExpectation = { dshVersion: LOCKED_DSH, cycleId: CYCLE, runtimeId: RUNTIME };

/** The query-only four-row tree the dedicated profile carries. */
const QUERY_ONLY_ROWS = [
  { id: "credentials" },
  { id: "authorization" },
  { id: "deepseek-account" },
  { id: "factory-brain-check" },
];

const DEDICATED: ExternalDshPayload = {
  runtimeId: RUNTIME,
  version: LOCKED_DSH,
  profileId: "factory-brain",
  dshHome: "foreman-home-1",
  workspaceDir: "foreman-workspace-1",
  isDedicatedHome: true,
  isDedicatedWorkspace: true,
  effectiveRows: QUERY_ONLY_ROWS,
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

test("a locked version in the query-only composition on a dedicated home and workspace is verified", () => {
  const result = evaluateExternalDshProof(proof(DEDICATED), EXPECTED);
  expect(result.status).toBe("verified");
  expect(result.code).toBeNull();
  expect(result.observedVersion).toBe(LOCKED_DSH);
  expect(result.verifiedTarget).toEqual({
    runtimeId: RUNTIME,
    version: LOCKED_DSH,
    profileId: "factory-brain",
    dshHome: "foreman-home-1",
    workspaceDir: "foreman-workspace-1",
  });
});

test("a reply that omits the profile, a target identity or the composition is unverified", () => {
  const partial: ExternalDshPayload[] = [
    { runtimeId: RUNTIME, version: LOCKED_DSH, dshHome: "foreman-home-1", workspaceDir: "foreman-workspace-1", effectiveRows: QUERY_ONLY_ROWS },
    { runtimeId: RUNTIME, version: LOCKED_DSH, profileId: "factory-brain", workspaceDir: "foreman-workspace-1", effectiveRows: QUERY_ONLY_ROWS },
    { runtimeId: RUNTIME, version: LOCKED_DSH, profileId: "factory-brain", dshHome: "foreman-home-1", effectiveRows: QUERY_ONLY_ROWS },
    { ...DEDICATED, effectiveRows: undefined },
    { ...DEDICATED, profileId: "" },
  ];
  for (const payload of partial) {
    const result = evaluateExternalDshProof(proof(payload), EXPECTED);
    expect(result.status).toBe("unverified");
    expect(result.code).toBe("MALFORMED_RESPONSE");
    expect(result.verifiedTarget).toBeUndefined();
  }
});

test("a lock-time version that differs from the locked pair is incompatible", () => {
  const result = evaluateExternalDshProof(proof({ ...DEDICATED, version: "0.2.3-alpha.2" }), EXPECTED);
  expect(result.status).toBe("incompatible");
  expect(result.code).toBe("VERSION_MISMATCH");
  expect(result.observedVersion).toBe("0.2.3-alpha.2");
  expect(result.verifiedTarget).toBeUndefined();
});

test("an enabled L3 tool row is a composition mismatch and a disabled one is not", () => {
  for (const id of ["tool-bash", "tool-subagent-x", "tool-cordis"]) {
    const enabled = evaluateExternalDshProof(
      proof({ ...DEDICATED, effectiveRows: [...QUERY_ONLY_ROWS, { id }] }),
      EXPECTED,
    );
    expect(enabled.status).toBe("incompatible");
    expect(enabled.code).toBe("COMPOSITION_MISMATCH");
  }
  const disabled = evaluateExternalDshProof(
    proof({ ...DEDICATED, effectiveRows: [...QUERY_ONLY_ROWS, { id: "tool-bash", disabled: true }] }),
    EXPECTED,
  );
  expect(disabled.status).toBe("verified");
});

test("an ambient home or a shared personal target is a profile mismatch", () => {
  for (const payload of [
    { ...DEDICATED, dshHome: "~/.dsh", isDedicatedHome: false },
    { ...DEDICATED, dshHome: "~/.dsh" },
    { ...DEDICATED, isDedicatedHome: false },
    { ...DEDICATED, isDedicatedWorkspace: false },
    { ...DEDICATED, workspaceDir: "foreman-home-1" },
  ]) {
    const result = evaluateExternalDshProof(proof(payload), EXPECTED);
    expect(result.status).toBe("incompatible");
    expect(result.code).toBe("PROFILE_MISMATCH");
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

  const emptyRows = evaluateExternalDshProof(proof({ ...DEDICATED, effectiveRows: [] }), EXPECTED);
  expect(emptyRows.status).toBe("unverified");
  expect(emptyRows.code).toBe("MALFORMED_RESPONSE");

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
  expect(otherCycle.code).toBe("MALFORMED_RESPONSE");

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
  for (const kind of ["missing", "incompatible", "unverified"] as const) {
    const guidance = buildDshGuidance(kind, { node: "24.23.0", dsh: LOCKED_DSH });
    expect(guidance.kind).toBe(kind);
    expect(guidance.heading.length).toBeGreaterThan(0);
    expect(guidance.steps.length).toBeGreaterThan(0);
    expect(guidance.references).toEqual({ node: "24.23.0", dsh: LOCKED_DSH });
    expect(guidance.note.length).toBeGreaterThan(0);
    const nested = [...Object.values(guidance), ...guidance.steps.flatMap((step) => Object.values(step))];
    expect(nested.some((value) => typeof value === "function")).toBe(false);
  }
  const detail = buildDshGuidance("incompatible", { node: "24.23.0", dsh: LOCKED_DSH })
    .steps.map((step) => `${step.detail} ${step.command ?? ""}`)
    .join(" ");
  expect(detail).toContain("DSH_HOME");
  expect(detail).toContain("~/.dsh");
  expect(detail).toContain("tool-subagent");
});
