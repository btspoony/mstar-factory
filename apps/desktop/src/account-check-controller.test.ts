import { expect, test } from "nsh/test";
import type { SupportedAccountReceipt, VerifiedDshTarget } from "./account-check";
import { createExternalAccountController } from "./account-check-controller";
import type { HostProofTransport, HostProofTransportRequest } from "./host-proof";

const target: VerifiedDshTarget = {
  runtimeId: "a".repeat(32),
  version: "0.2.3-alpha.3",
  profileId: "factory-brain",
  dshHome: "h".repeat(32),
  workspaceDir: "w".repeat(32),
};

function pass(cycleId = "cycle-1") {
  return { cycleId, attemptId: 7, verifiedTarget: { ...target } };
}

function receiptOf(attemptId: number, overrides: Partial<SupportedAccountReceipt> = {}): SupportedAccountReceipt {
  return {
    source: "dsh-host-proof",
    status: "authenticated",
    runtimeId: target.runtimeId,
    profileId: target.profileId,
    dshHome: target.dshHome,
    workspaceDir: target.workspaceDir,
    observedAt: 1_700_000_000_000,
    cycleId: "cycle-1",
    attemptId,
    ...overrides,
  };
}

function answer(attemptId: number, overrides: Partial<SupportedAccountReceipt> = {}) {
  return {
    outcome: "verified",
    code: null,
    summary: "one fresh DSH process answered the single account query",
    payload: receiptOf(attemptId, overrides),
  };
}

function deferredTransport() {
  const calls: HostProofTransportRequest[] = [];
  const signals: AbortSignal[] = [];
  const replies: ((value: unknown) => void)[] = [];
  const transport: HostProofTransport = (request, signal) => {
    calls.push(request);
    signals.push(signal);
    // The app's lib target stops at ES2023, so `Promise.withResolvers` is unavailable here.
    return new Promise<unknown>((resolve) => {
      replies.push(resolve);
    });
  };
  return { transport, calls, signals, reply: (index: number, value: unknown) => replies[index]?.(value) };
}

function manualSchedule() {
  let fire = () => {};
  let cancelled = false;
  const schedule = (onFire: () => void) => {
    fire = onFire;
    return () => {
      cancelled = true;
    };
  };
  return { schedule, fire: () => fire(), cancelled: () => cancelled };
}

test("refuses a check without a verified same-cycle DSH target and calls no transport", async () => {
  const fake = deferredTransport();
  const controller = createExternalAccountController({ transport: fake.transport, cycleId: "cycle-1" });

  const otherCycle = await controller.check(pass("cycle-2"));
  expect(otherCycle.status).toBe("unverified");
  expect(otherCycle.code).toBe("STALE_ATTEMPT");
  expect(otherCycle.completion).toBeNull();

  const emptyTarget = await controller.check({
    cycleId: "cycle-1",
    attemptId: 1,
    verifiedTarget: { ...target, profileId: "" },
  });
  expect(emptyTarget.status).toBe("unverified");
  expect(emptyTarget.code).toBe("STALE_ATTEMPT");
  expect(emptyTarget.summary).toContain("current-cycle DSH target");
  expect(fake.calls.length).toBe(0);
  expect(controller.state().attemptId).toBe(0);
});

test("runs one single-flight 检查账号 and completes in the same cycle", async () => {
  const fake = deferredTransport();
  const controller = createExternalAccountController({ transport: fake.transport, cycleId: "cycle-1" });

  const first = controller.check(pass());
  const second = await controller.check(pass());
  expect(second.status).toBe("checking");
  expect(second.attemptId).toBe(1);
  expect(fake.calls.length).toBe(1);
  expect(fake.calls[0]?.check).toBe("account");
  expect(fake.calls[0]?.runtimeId).toBe(target.runtimeId);

  fake.reply(0, answer(1));
  const settled = await first;
  expect(settled.status).toBe("verified");
  expect(settled.completion).toEqual({
    complete: true,
    cycleId: "cycle-1",
    conversationReady: false,
    dispatchReady: false,
  });
});

test("the first pass is not its own history and later attempts remember it", async () => {
  const fake = deferredTransport();
  const controller = createExternalAccountController({ transport: fake.transport, cycleId: "cycle-1" });

  const first = controller.check(pass());
  fake.reply(0, answer(1));
  const settled = await first;
  expect(settled.status).toBe("verified");
  expect(settled.previouslyVerified).toBe(false);
  expect(settled.summary).toBe("one fresh DSH process answered the single account query");

  const again = controller.check(pass());
  fake.reply(1, answer(2));
  const repeated = await again;
  expect(repeated.status).toBe("verified");
  expect(repeated.previouslyVerified).toBe(true);

  const failing = controller.check(pass());
  fake.reply(2, { outcome: "missing", code: "MISSING_TOOL", summary: "the external setup has no dsh" });
  const failed = await failing;
  expect(failed.status).toBe("unverified");
  expect(failed.previouslyVerified).toBe(true);
  expect(failed.completion).toBeNull();
});

test("the settled snapshot carries only the redacted diagnosis", async () => {
  const fake = deferredTransport();
  const controller = createExternalAccountController({ transport: fake.transport, cycleId: "cycle-1" });

  const pending = controller.check(pass());
  fake.reply(0, {
    ...answer(1),
    summary: "profile read failed: api_key=abcdefgh12345 for sk-abcdefghijklmnopqrst",
  });
  const settled = await pending;
  expect(settled.summary).not.toContain("abcdefgh12345");
  expect(settled.summary).not.toContain("sk-abcdefghijklmnopqrst");
  expect(settled.summary).toContain("[redacted]");
});

test("turns a missed deadline into unverified and keeps the late answer out", async () => {
  const fake = deferredTransport();
  const clock = manualSchedule();
  const controller = createExternalAccountController({
    transport: fake.transport,
    cycleId: "cycle-1",
    deadlineMs: 10,
    schedule: clock.schedule,
  });

  const pending = controller.check(pass());
  clock.fire();
  const timedOut = await pending;
  expect(timedOut.status).toBe("unverified");
  expect(timedOut.code).toBe("TIMEOUT");
  expect(clock.cancelled()).toBe(true);
  expect(fake.signals[0]?.aborted).toBe(true);

  fake.reply(0, answer(1));
  await Promise.resolve();
  expect(controller.state().status).toBe("unverified");
  expect(controller.state().completion).toBeNull();
});

test("stops only the application's wait and never claims an external login result", async () => {
  const fake = deferredTransport();
  const controller = createExternalAccountController({ transport: fake.transport, cycleId: "cycle-1" });

  const pending = controller.check(pass());
  controller.stop();
  const stopped = controller.state();
  expect(stopped.status).toBe("stopped");
  expect(stopped.code).toBe("STOPPED_BY_USER");
  expect(stopped.completion).toBeNull();
  expect(fake.signals[0]?.aborted).toBe(true);

  fake.reply(0, answer(1));
  await Promise.resolve();
  expect(controller.state().status).toBe("stopped");
  expect(await pending).toBe(stopped);
});

test("retries with a fresh attemptId and discards the stopped attempt's late answer", async () => {
  const fake = deferredTransport();
  const controller = createExternalAccountController({ transport: fake.transport, cycleId: "cycle-1" });

  const first = controller.check(pass());
  controller.stop();
  await first;

  const retry = controller.check(pass());
  expect(controller.state().attemptId).toBe(2);
  fake.reply(1, answer(2));
  const verified = await retry;
  expect(verified.status).toBe("verified");
  expect(verified.attemptId).toBe(2);

  fake.reply(0, answer(1));
  await Promise.resolve();
  expect(controller.state().status).toBe("verified");
  expect(controller.state().attemptId).toBe(2);
});

test("invalidates a previous pass when the environment reports another cycle", async () => {
  const fake = deferredTransport();
  const controller = createExternalAccountController({ transport: fake.transport, cycleId: "cycle-1" });

  const pending = controller.check(pass());
  fake.reply(0, answer(1));
  expect((await pending).completion?.complete).toBe(true);

  const moved = await controller.check(pass("cycle-2"));
  expect(moved.status).toBe("unverified");
  expect(moved.code).toBe("STALE_ATTEMPT");
  expect(moved.completion).toBeNull();
  expect(fake.calls.length).toBe(1);
});

test("hide/reopen preserves the active check and the settled result", async () => {
  const fake = deferredTransport();
  const controller = createExternalAccountController({ transport: fake.transport, cycleId: "cycle-1" });

  const pending = controller.check(pass());
  const reopened = controller.reopenSnapshot();
  expect(reopened.status).toBe("checking");
  expect(reopened.attemptId).toBe(1);
  expect(reopened.code).toBeNull();
  expect(reopened.completion).toBeNull();

  fake.reply(0, answer(1));
  await pending;
  const settled = controller.reopenSnapshot();
  expect(settled.status).toBe("verified");
  expect(settled.attemptId).toBe(1);
  expect(settled.code).toBeNull();
  expect(settled.completion?.complete).toBe(true);
});

test("keeps a version or composition refusal distinct from a profile mismatch", async () => {
  const fake = deferredTransport();
  const controller = createExternalAccountController({ transport: fake.transport, cycleId: "cycle-1" });

  for (const code of ["VERSION_MISMATCH", "COMPOSITION_MISMATCH"] as const) {
    const attempt = fake.calls.length + 1;
    const pending = controller.check(pass());
    fake.reply(
      attempt - 1,
      { ...answer(attempt), outcome: "incompatible", code, summary: `refused: ${code}`, payload: undefined },
    );
    const settled = await pending;
    expect(`${code}:${settled.status}:${settled.code}`).toBe(`${code}:incompatible:${code}`);
    expect(settled.completion).toBeNull();
  }
});

test("restart starts clean with no persisted pass and stop is a no-op when idle", async () => {
  const fake = deferredTransport();
  const first = createExternalAccountController({ transport: fake.transport, cycleId: "cycle-1" });
  const pending = first.check(pass());
  fake.reply(0, answer(1));
  await pending;
  expect(first.state().completion?.complete).toBe(true);

  const restarted = createExternalAccountController({ transport: fake.transport, cycleId: "cycle-1" });
  expect(restarted.state().status).toBe("idle");
  expect(restarted.state().attemptId).toBe(0);
  expect(restarted.state().completion).toBeNull();
  expect(restarted.state().previouslyVerified).toBe(false);
  expect(restarted.state().summary).toBeNull();
  restarted.stop();
  expect(restarted.state().status).toBe("idle");
});

test("guidance names the dedicated Foreman DSH environment without a URL or credential prompt", () => {
  const fake = deferredTransport();
  const controller = createExternalAccountController({ transport: fake.transport, cycleId: "cycle-1" });
  const guidance = controller.state().guidance;
  expect(guidance.summary).toContain("Foreman 专用的 DSH");
  expect(guidance.items.length).toBeGreaterThan(0);
  expect(JSON.stringify(guidance)).not.toContain("http");
  expect(/密码|口令|token|凭据值/i.test(guidance.summary)).toBe(false);
});
