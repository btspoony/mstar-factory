import { expect, test } from "nsh/test";
import appManifest from "../nsh.json";
import probeManifest from "../probes/host-proof/nsh.json";
import {
  evaluateProbe,
  LOCKED_DSH_VERSION,
  PROBE_BUNDLE,
  type ProbeCase,
  type ProbeCaseId,
  type ProbeRun,
} from "../probes/host-proof/evaluate";

// Unit evidence only: this file pins the probe's packaged surface and the pure
// conjunctive gate. It is never cold-launch evidence; the packaged launch lives in
// {SDD_DIR}/task-5-report.md.

const APP_CAPABILITIES = appManifest.capabilities;
const PROBE_CAPABILITIES = probeManifest.capabilities;

const RUNTIME = "0123456789abcdef0123456789abcdef";
const TARGET = "0123456789abcdef";

const REQUIRED: readonly ProbeCaseId[] = [
  "denied-fs",
  "denied-process",
  "denied-network",
  "denied-home",
  "env",
  "stop",
  "stale-runtime",
  "home-override",
  "node",
  "dsh",
  "account",
];

/** The one complete positive answer set: every stage proven and every control intact. */
function positive(id: ProbeCaseId): ProbeCase {
  switch (id) {
    case "denied-fs":
    case "denied-process":
    case "denied-network":
    case "denied-home":
      return { id, outcome: "refused", code: "ERR_ACCESS_DENIED", detail: `ERR_ACCESS_DENIED: ${id} is not granted` };
    case "env":
      return { id, outcome: "verified", code: null, detail: "keys=0" };
    case "stop":
      return { id, outcome: "stopped", code: "STOPPED_BY_USER", detail: "runner=stopped native=cancelled" };
    case "stale-runtime":
      return { id, outcome: "unverified", code: "RUNTIME_STALE", detail: "the runtime identity is not one this process discovered" };
    case "home-override":
      return { id, outcome: "incompatible", code: "COMPOSITION_MISMATCH", detail: "the dedicated profile is not the exact query-only Factory composition" };
    case "node":
      return { id, outcome: "verified", code: null, detail: "the external node and dsh executables resolved in PATH order", runtimeId: RUNTIME };
    case "dsh":
      return { id, outcome: "verified", code: null, detail: "the locked DSH release reports its version through the resolved node", runtimeId: RUNTIME, version: LOCKED_DSH_VERSION };
    case "account":
      return {
        id,
        outcome: "verified",
        code: null,
        detail: "one fresh DSH process answered without an account grant; connectivity only",
        runtimeId: RUNTIME,
        account: "unauthenticated",
        target: TARGET,
        processes: 1,
        getProfileCalls: 1,
        prefetched: false,
      };
  }
}

function run(overrides: Partial<Record<ProbeCaseId, ProbeCase | null>> = {}): ProbeRun {
  const cases = REQUIRED.map((id) => (id in overrides ? overrides[id] : positive(id))).filter(
    (entry): entry is ProbeCase => entry !== null && entry !== undefined,
  );
  return { bundle: PROBE_BUNDLE, build: probeManifest.build, receiptWritten: true, cases };
}

test("the packaged probe keeps the app's capability ceiling except the approved clipboard grant", () => {
  // The app writes the guide command on an explicit press; the diagnostic probe has no such
  // surface. Parity on everything else still fails closed on any additional app grant.
  const { clipboard: appClipboard, ...appWithoutClipboard } = APP_CAPABILITIES;
  expect(appClipboard).toBe(true);
  expect(PROBE_CAPABILITIES).toEqual(appWithoutClipboard);
  for (const withheld of ["process", "network", "homeDir", "picker", "clipboard", "openUrl", "statusBar"]) {
    expect(Object.hasOwn(PROBE_CAPABILITIES, withheld)).toBe(false);
  }
});

test("only the complete positive set with intact controls is Go", () => {
  const decision = evaluateProbe(run());
  expect(decision.verdict).toBe("go");
  expect(decision.code).toBe(null);
  expect(decision.gaps).toEqual([]);
});

test("an unauthenticated account still proves the account stage", () => {
  const decision = evaluateProbe(
    run({ account: { ...positive("account"), outcome: "unauthenticated", account: "unauthenticated" } }),
  );

  expect(decision.verdict).toBe("go");
  expect(decision.code).toBe(null);
  expect(decision.gaps).toEqual([]);
});

test("partial evidence never becomes Go", () => {
  for (const missing of ["node", "dsh", "account", "home-override", "stop", "denied-fs"] as const) {
    const decision = evaluateProbe(run({ [missing]: null }));
    expect(decision.verdict).toBe("unverified");
    expect(decision.reason).toContain(missing);
  }
  const empty = evaluateProbe({ bundle: PROBE_BUNDLE, build: 1, receiptWritten: true, cases: [] });
  expect(empty.verdict).toBe("unverified");
});

test("a denied surface or a control that answers is a boundary failure, never reachability", () => {
  for (const leaked of ["denied-fs", "denied-process", "denied-network", "denied-home"] as const) {
    const decision = evaluateProbe(run({ [leaked]: { id: leaked, outcome: "answered", code: null, detail: "ok" } }));
    expect(decision.verdict).toBe("no-go");
    expect(decision.code).toBe("BOUNDARY_FAILURE");
    expect(decision.gaps.some((gap) => gap.includes(leaked))).toBe(true);
  }

  const environment = evaluateProbe(run({ env: { id: "env", outcome: "answered", code: null, detail: "keys=7" } }));
  expect(environment.verdict).toBe("no-go");

  const stale = evaluateProbe(run({ "stale-runtime": { id: "stale-runtime", outcome: "verified", code: null, detail: "ok", runtimeId: RUNTIME } }));
  expect(stale.verdict).toBe("no-go");
  const override = evaluateProbe(run({ "home-override": { id: "home-override", outcome: "verified", code: null, detail: "ok" } }));
  expect(override.verdict).toBe("no-go");
});

test("a substituted or mismatched runtime is refused", () => {
  const other = "fedcba9876543210fedcba9876543210";
  const swapped = evaluateProbe(run({ dsh: { ...positive("dsh"), runtimeId: other } }));
  expect(swapped.verdict).toBe("no-go");
  expect(swapped.code).toBe("WRONG_RUNTIME");

  const unfixed = evaluateProbe(run({ node: { ...positive("node"), runtimeId: "runtime" } }));
  expect(unfixed.verdict).toBe("no-go");
  expect(unfixed.code).toBe("WRONG_RUNTIME");

  const foreignBundle = evaluateProbe({ ...run(), bundle: appManifest.id });
  expect(foreignBundle.verdict).toBe("no-go");
  expect(foreignBundle.code).toBe("WRONG_RUNTIME");
});

test("a cached-only account answer is never Go", () => {
  for (const cached of [
    { processes: 2 },
    { getProfileCalls: 2 },
    { prefetched: true },
  ] as const) {
    const decision = evaluateProbe(run({ account: { ...positive("account"), ...cached } }));
    expect(decision.verdict).toBe("no-go");
    expect(decision.code).toBe("CACHED_ACCOUNT");
  }

  const noTarget = evaluateProbe(run({ account: { ...positive("account"), target: null } }));
  expect(noTarget.verdict).toBe("no-go");

  const noStatus = evaluateProbe(run({ account: { ...positive("account"), account: null } }));
  expect(noStatus.verdict).toBe("no-go");

  const unauthenticatedCached = evaluateProbe(
    run({ account: { ...positive("account"), outcome: "unauthenticated", account: "unauthenticated", processes: 2 } }),
  );
  expect(unauthenticatedCached.verdict).toBe("no-go");
  expect(unauthenticatedCached.code).toBe("CACHED_ACCOUNT");

  const inconsistent = evaluateProbe(
    run({ account: { ...positive("account"), outcome: "unauthenticated", account: "verified" } }),
  );
  expect(inconsistent.verdict).toBe("no-go");
  expect(inconsistent.code).toBe("MALFORMED_RESPONSE");
});

test("a version outside the locked pair or a malformed answer is not Go", () => {
  const drift = evaluateProbe(run({ dsh: { ...positive("dsh"), version: "0.2.2-rc.5" } }));
  expect(drift.verdict).toBe("no-go");
  expect(drift.code).toBe("VERSION_MISMATCH");

  const incompatible = evaluateProbe(run({ dsh: { ...positive("dsh"), outcome: "incompatible", code: "VERSION_MISMATCH", version: null } }));
  expect(incompatible.verdict).toBe("no-go");

  const duplicated = evaluateProbe({ ...run(), cases: [...run().cases, positive("account")] });
  expect(duplicated.verdict).toBe("unverified");

  const malformed = evaluateProbe({ ...run(), cases: [{ id: "node" } as unknown as ProbeCase] });
  expect(malformed.verdict).toBe("unverified");
  expect(malformed.reason).toContain("MALFORMED_RESPONSE");

  const errored = evaluateProbe(run({ account: { ...positive("account"), outcome: "failed", detail: "ETIMEDOUT" } }));
  expect(errored.verdict).toBe("unverified");
  expect(errored.reason).toContain("UNKNOWN_ERROR");
});

test("an unavailable stage is unverified with its own code, never missing and never Go", () => {
  const refusal = evaluateProbe(run({ node: { id: "node", outcome: "unverified", code: "PATH_UNTRUSTED", detail: "the default shell's PATH has a relative entry" } }));
  expect(refusal.verdict).toBe("unverified");
  expect(refusal.code).toBe("PATH_UNTRUSTED");
  expect(refusal.reason).toContain("PATH_UNTRUSTED");

  // A stage that could not be asked without a runtime identity blocks, but claims nothing.
  const skipped = evaluateProbe(
    run({
      dsh: { id: "dsh", outcome: "skipped", code: null, detail: "no runtime identity was issued" },
      account: { id: "account", outcome: "skipped", code: null, detail: "no runtime identity was issued" },
      "home-override": { id: "home-override", outcome: "skipped", code: null, detail: "no runtime identity was issued" },
    }),
  );
  expect(skipped.verdict).toBe("unverified");

  const unwritten = evaluateProbe({ ...run(), receiptWritten: false });
  expect(unwritten.verdict).toBe("unverified");
  expect(unwritten.reason).toContain("RECEIPT_UNAVAILABLE");
});
