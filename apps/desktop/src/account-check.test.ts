import { expect, test } from "nsh/test";
import {
  evaluateAccountReceipt,
  evaluateOnboardingCompletion,
  supportedAccountReceipt,
  type AccountExpectation,
  type SupportedAccountReceipt,
  type VerifiedDshTarget,
} from "./account-check";
import type { HostProofEnvelope } from "./host-proof";

const target: VerifiedDshTarget = {
  runtimeId: "a".repeat(32),
  version: "0.2.3-alpha.3",
  profileId: "factory-brain",
  dshHome: "h".repeat(32),
  workspaceDir: "w".repeat(32),
};

const expected: AccountExpectation = { attemptId: 2, cycleId: "cycle-1", target };

function receiptOf(overrides: Partial<SupportedAccountReceipt> = {}): SupportedAccountReceipt {
  return {
    source: "dsh-host-proof",
    status: "authenticated",
    runtimeId: target.runtimeId,
    profileId: target.profileId,
    dshHome: target.dshHome,
    workspaceDir: target.workspaceDir,
    observedAt: 1_700_000_000_000,
    cycleId: "cycle-1",
    attemptId: 2,
    ...overrides,
  };
}

function envelopeOf(overrides: Partial<HostProofEnvelope<unknown>> = {}): HostProofEnvelope<unknown> {
  return {
    attemptId: 2,
    cycleId: "cycle-1",
    outcome: "verified",
    code: null,
    summary: "one fresh DSH process answered the single account query",
    observedAt: 1_700_000_000_001,
    payload: receiptOf(),
    ...overrides,
  };
}

test("passes a fresh receipt bound to this runtime, profile, workspace, cycle and attempt", () => {
  const evaluated = evaluateAccountReceipt(envelopeOf(), expected);
  expect(evaluated.status).toBe("verified");
  expect(evaluated.code).toBeNull();
  expect(evaluated.receipt).toEqual(receiptOf());
});

test("keeps an explicit unauthenticated or expired answer distinct from a pass", () => {
  const unauthenticated = evaluateAccountReceipt(
    envelopeOf({ payload: receiptOf({ status: "unauthenticated" }) }),
    expected,
  );
  expect(unauthenticated.status).toBe("unauthenticated");
  expect(unauthenticated.receipt?.status).toBe("unauthenticated");

  const expired = evaluateAccountReceipt(envelopeOf({ payload: receiptOf({ status: "expired" }) }), expected);
  expect(expired.status).toBe("expired");
  expect(expired.receipt?.status).toBe("expired");
});

test("rejects a personal home, another profile or another workspace as profile-mismatch", () => {
  for (const receipt of [
    receiptOf({ dshHome: "p".repeat(32) }),
    receiptOf({ profileId: "personal" }),
    receiptOf({ workspaceDir: "o".repeat(32) }),
  ]) {
    const evaluated = evaluateAccountReceipt(envelopeOf({ payload: receipt }), expected);
    expect(evaluated.status).toBe("profile-mismatch");
    expect(evaluated.code).toBe("PROFILE_MISMATCH");
    expect(evaluated.receipt).toBeNull();
  }
});

test("treats a stale runtime, cycle or attempt as unverified instead of a pass", () => {
  for (const envelope of [
    envelopeOf({ payload: receiptOf({ runtimeId: "b".repeat(32) }) }),
    envelopeOf({ payload: receiptOf({ cycleId: "cycle-0" }) }),
    envelopeOf({ payload: receiptOf({ attemptId: 1 }) }),
    envelopeOf({ attemptId: 1 }),
    envelopeOf({ cycleId: "cycle-0" }),
  ]) {
    const evaluated = evaluateAccountReceipt(envelope, expected);
    expect(evaluated.status).toBe("unverified");
    expect(evaluated.code).toBe("STALE_ATTEMPT");
  }
});

test("treats cached-only, credential-file-only and malformed answers as unverified", () => {
  for (const payload of [
    undefined,
    null,
    "authenticated",
    {},
    { status: "verified" },
    { source: "dsh-host-proof", status: "verified" },
    { credentialsFile: ".credentials.yaml", account: "cached" },
    receiptOf({ observedAt: Number.NaN }),
  ]) {
    const evaluated = evaluateAccountReceipt(envelopeOf({ payload }), expected);
    expect(evaluated.status).toBe("unverified");
    expect(evaluated.code).toBe("MALFORMED_RESPONSE");
    expect(evaluated.receipt).toBeNull();
  }
});

test("strips extra fields and keeps a secret or authorization URL out of the result", () => {
  const secret = "sk-abcdefghijklmnopqrst";
  const leaked = {
    ...receiptOf(),
    authorizeUrl: "https://example.test/authorize?token=abc",
    credential: secret,
  };
  const verified = evaluateAccountReceipt(
    envelopeOf({ payload: leaked, summary: `account answered ${secret}` }),
    expected,
  );
  expect(verified.status).toBe("verified");
  expect(verified.receipt).toEqual(receiptOf());
  expect(verified.summary).not.toContain(secret);
  expect(JSON.stringify(verified)).not.toContain("authorize");

  const urlBearing = evaluateAccountReceipt(
    envelopeOf({ payload: receiptOf({ dshHome: "https://example.test/home" }) }),
    expected,
  );
  expect(urlBearing.status).toBe("unverified");
  expect(JSON.stringify(urlBearing)).not.toContain("https://");
});

test("converts only complete native evidence and never fills an absent identity", () => {
  const evidence = {
    source: "dsh-host-proof",
    account: "verified",
    runtimeId: target.runtimeId,
    profileId: target.profileId,
    dshHome: target.dshHome,
    workspaceDir: target.workspaceDir,
    observedAt: 1_700_000_000_000,
    cycleId: "cycle-1",
    attemptId: 2,
  };
  expect(supportedAccountReceipt(evidence)).toEqual(receiptOf());
  expect(supportedAccountReceipt({ ...evidence, dshHome: undefined })).toBeNull();
  expect(supportedAccountReceipt({ ...evidence, profileId: null })).toBeNull();
  expect(supportedAccountReceipt({ ...evidence, workspaceDir: undefined })).toBeNull();
  expect(supportedAccountReceipt({ ...evidence, source: undefined })).toBeNull();
  expect(supportedAccountReceipt({ ...evidence, account: "authenticated" })).toBeNull();
  expect(supportedAccountReceipt({ ...evidence, dshHome: "https://example.test/home" })).toBeNull();
  expect(supportedAccountReceipt({ ...evidence, observedAt: Number.NaN })).toBeNull();
});

test("verifies the adapter's account payload through the envelope bindings", () => {
  const evaluated = evaluateAccountReceipt(
    envelopeOf({
      payload: {
        runtimeId: target.runtimeId,
        account: "verified",
        target: "0123456789abcdef",
        profileId: target.profileId,
        dshHome: target.dshHome,
        workspaceDir: target.workspaceDir,
      },
    }),
    expected,
  );
  expect(evaluated.status).toBe("verified");
  // The runner stamps the observation; the wire carries only the target and the account answer.
  expect(evaluated.receipt).toEqual(receiptOf({ observedAt: 1_700_000_000_001 }));
});

test("fails closed on an account payload without the proven target identities", () => {
  for (const payload of [
    { runtimeId: target.runtimeId, account: "verified", target: "0123456789abcdef" },
    { runtimeId: target.runtimeId, account: "verified", profileId: target.profileId, dshHome: target.dshHome },
  ]) {
    const evaluated = evaluateAccountReceipt(envelopeOf({ payload }), expected);
    expect(evaluated.status).toBe("unverified");
    expect(evaluated.code).toBe("MALFORMED_RESPONSE");
    expect(evaluated.receipt).toBeNull();
  }
});

test("accepts a strict receipt wrapped beside adapter fields", () => {
  const evaluated = evaluateAccountReceipt(
    envelopeOf({ payload: { runtimeId: target.runtimeId, account: "verified", receipt: receiptOf() } }),
    expected,
  );
  expect(evaluated.status).toBe("verified");
  expect(evaluated.receipt).toEqual(receiptOf());
});

test("keeps the transport's non-verified outcomes distinct and claims nothing externally", () => {
  const stopped = evaluateAccountReceipt(
    envelopeOf({ outcome: "stopped", code: "STOPPED_BY_USER", summary: "stopped", payload: undefined }),
    expected,
  );
  expect(stopped.status).toBe("stopped");
  expect(/(cancel|reclaim|kill|terminate)/i.test(stopped.summary)).toBe(false);

  const unavailable = evaluateAccountReceipt(
    envelopeOf({ outcome: "unverified", code: "TIMEOUT", summary: "no answer", payload: undefined }),
    expected,
  );
  expect(unavailable.status).toBe("unverified");
  expect(unavailable.code).toBe("TIMEOUT");

  const incompatible = evaluateAccountReceipt(
    envelopeOf({ outcome: "incompatible", code: "PROFILE_MISMATCH", summary: "wrong profile", payload: undefined }),
    expected,
  );
  expect(incompatible.status).toBe("profile-mismatch");

  const missing = evaluateAccountReceipt(
    envelopeOf({ outcome: "missing", code: "MISSING_TOOL", summary: "no route", payload: undefined }),
    expected,
  );
  expect(missing.status).toBe("unverified");
});

test("completes only on the same cycle and target, and never opens conversation or dispatch", () => {
  const account = evaluateAccountReceipt(envelopeOf(), expected);
  const environment = { cycleId: "cycle-1", attemptId: 9, verifiedTarget: target };
  expect(evaluateOnboardingCompletion(environment, account)).toEqual({
    complete: true,
    cycleId: "cycle-1",
    conversationReady: false,
    dispatchReady: false,
  });

  expect(evaluateOnboardingCompletion({ ...environment, cycleId: "cycle-2" }, account).complete).toBe(false);
  expect(
    evaluateOnboardingCompletion(
      { ...environment, verifiedTarget: { ...target, profileId: "other" } },
      account,
    ).complete,
  ).toBe(false);
  expect(
    evaluateOnboardingCompletion(environment, {
      status: "unauthenticated",
      receipt: receiptOf({ status: "unauthenticated" }),
      code: null,
      summary: "no grant",
    }).complete,
  ).toBe(false);
});
