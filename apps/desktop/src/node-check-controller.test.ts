import { expect, test } from "nsh/test";
import { DESKTOP_NODE_RANGE } from "./node-check";
import { createExternalNodeController, nodeTickEvidence } from "./node-check-controller";
import type { HostProofTransport } from "./host-proof";

const RUNTIME_ID = "0123456789abcdef0123456789abcdef";

const settle = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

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

function verifiedAnswer(version: string) {
  return {
    outcome: "verified",
    code: null,
    summary: `node ${version}`,
    payload: { nodeVersion: version, runtimeId: RUNTIME_ID },
  };
}

function missingAnswer(payload: Record<string, unknown>) {
  return {
    outcome: "missing",
    code: "MISSING_TOOL",
    summary: "a completed search did not find every external executable",
    payload,
  };
}

function deferredTransport() {
  const replies: ((value: unknown) => void)[] = [];
  const transport: HostProofTransport = () =>
    new Promise((resolve) => {
      replies.push(resolve);
    });
  return { replies, transport };
}

test("checks once at a time and publishes the current pass", async () => {
  const { replies, transport } = deferredTransport();
  const controller = createExternalNodeController({
    transport,
    schedule: manualSchedule().schedule,
    newCycleId: () => "cycle-1",
  });

  const first = controller.check();
  const during = await controller.check();
  expect(during.status).toBe("checking");
  expect(replies.length).toBe(1);

  replies[0]?.(verifiedAnswer("24.23.0"));
  const done = await first;
  expect(done.status).toBe("verified");
  expect(done.cycleId).toBe("cycle-1");
  expect(done.attemptId).toBe(1);
  expect(done.observedVersion).toBe("24.23.0");
  expect(done.code).toBeNull();
  expect(done.previouslyVerified).toBe(false);
  expect(done.guidance).toBeNull();
  expect(done.verifiedNode).toEqual({
    cycleId: "cycle-1",
    attemptId: 1,
    runtimeId: RUNTIME_ID,
    observedVersion: "24.23.0",
  });
  expect(nodeTickEvidence(done)).toBe(true);
  expect(controller.state()).toBe(done);
});

test("ticks a standalone Node only for a compatible version the search validated", async () => {
  const cases: {
    payload: Record<string, unknown>;
    nodeFound: boolean | undefined;
    observed: string | null;
    tick: boolean;
  }[] = [
    { payload: { nodeFound: true, dshFound: false, nodeVersion: "v24.23.0" }, nodeFound: true, observed: "24.23.0", tick: true },
    { payload: { nodeFound: true, dshFound: false, nodeVersion: "22.14.0" }, nodeFound: true, observed: "22.14.0", tick: false },
    { payload: { nodeFound: false, dshFound: false }, nodeFound: false, observed: null, tick: false },
    { payload: { nodeFound: true, dshFound: false, nodeVersion: "not-a-version" }, nodeFound: true, observed: null, tick: false },
    { payload: { tools: null }, nodeFound: undefined, observed: null, tick: false },
  ];
  for (const candidate of cases) {
    const controller = createExternalNodeController({
      transport: () => Promise.resolve(missingAnswer(candidate.payload)),
      schedule: manualSchedule().schedule,
      newCycleId: () => "cycle-1",
    });

    const snapshot = await controller.check();

    expect(snapshot.status).toBe("missing");
    expect(snapshot.observedVersion).toBe(candidate.observed);
    expect(snapshot.verifiedNode).toBeUndefined();
    expect(snapshot.nodeFound).toBe(candidate.nodeFound);
    expect(nodeTickEvidence(snapshot)).toBe(candidate.tick);
  }
});

test("a missing DSH beside a lone node guides the version the person can act on", async () => {
  const cases = [
    { version: "v24.23.0", observed: "24.23.0", kind: "missing", heading: "安装 DSH", command: true },
    { version: "v22.14.0", observed: "22.14.0", kind: "incompatible", heading: "更换 Node.js", command: false },
    // A found node whose version the search could not read is unverified, never "install DSH".
    { version: "not-a-version", observed: null, kind: "unverified", heading: "重新确认环境", command: false },
  ] as const;
  for (const candidate of cases) {
    const controller = createExternalNodeController({
      transport: () =>
        Promise.resolve(missingAnswer({ nodeFound: true, dshFound: false, nodeVersion: candidate.version })),
      schedule: manualSchedule().schedule,
      newCycleId: () => "cycle-1",
    });

    const snapshot = await controller.check();

    expect(snapshot.observedVersion).toBe(candidate.observed);
    expect(snapshot.guidance?.kind).toBe(candidate.kind);
    expect(snapshot.guidance?.heading).toBe(candidate.heading);
    const serialized = JSON.stringify(snapshot.guidance);
    expect(serialized.includes("npm install")).toBe(candidate.command);
    if (candidate.kind === "incompatible") {
      // The too-old lone node must not be sent to install DSH before its Node works.
      expect(serialized).toContain(DESKTOP_NODE_RANGE);
      expect(serialized).not.toContain("nodejs.org");
    }
    if (candidate.kind === "unverified") {
      // The guidance must not claim an install the host already partly satisfies.
      expect(serialized).not.toContain("nodejs.org");
      expect(serialized).not.toContain("npm install");
    }
  }
});

test("turns a deadline into an unverified recheck state", async () => {
  const clock = manualSchedule();
  const { replies, transport } = deferredTransport();
  const controller = createExternalNodeController({
    transport,
    deadlineMs: 10,
    schedule: clock.schedule,
    newCycleId: () => "cycle-1",
  });

  const pending = controller.check();
  clock.fire();
  const snapshot = await pending;
  expect(snapshot.status).toBe("unverified");
  expect(snapshot.code).toBe("TIMEOUT");
  expect(snapshot.observedVersion).toBeNull();
  expect(snapshot.verifiedNode).toBeUndefined();
  expect(nodeTickEvidence(snapshot)).toBe(false);
  expect(snapshot.guidance?.kind).toBe("unverified");
  expect(snapshot.previouslyVerified).toBe(false);
  expect(clock.cancelled()).toBe(true);

  replies[0]?.(verifiedAnswer("24.23.0"));
  await settle();
  expect(controller.state()).toBe(snapshot);
});

test("stops without claiming the external work ended", async () => {
  let signal: AbortSignal | undefined;
  const controller = createExternalNodeController({
    transport: (_request, attemptSignal) => {
      signal = attemptSignal;
      return new Promise(() => {});
    },
    schedule: manualSchedule().schedule,
    newCycleId: () => "cycle-1",
  });

  const pending = controller.check();
  controller.stop();
  const stopped = controller.state();
  expect(stopped.status).toBe("stopped");
  expect(stopped.code).toBe("STOPPED_BY_USER");
  expect(stopped.guidance).toBeNull();
  expect(stopped.verifiedNode).toBeUndefined();
  expect(nodeTickEvidence(stopped)).toBe(false);
  expect(signal?.aborted).toBe(true);
  expect(/reclaim|kill|terminat|exited/i.test(JSON.stringify(stopped))).toBe(false);
  expect((await pending).status).toBe("stopped");

  controller.stop();
  expect(controller.state()).toBe(stopped);
});

test("stopping after the runner settled publishes its answer instead of staying checking", async () => {
  const { replies, transport } = deferredTransport();
  const controller = createExternalNodeController({
    transport,
    schedule: manualSchedule().schedule,
    newCycleId: () => "cycle-1",
  });

  const pending = controller.check();
  replies[0]?.(verifiedAnswer("24.23.0"));
  // One tick lets the runner publish; the controller's continuation is queued but not yet run.
  await Promise.resolve();
  controller.stop();

  const snapshot = controller.state();
  expect(snapshot.status).toBe("verified");
  expect(snapshot.observedVersion).toBe("24.23.0");
  expect(snapshot.attemptId).toBe(1);
  expect(snapshot.verifiedNode?.runtimeId).toBe(RUNTIME_ID);

  // The continuation that was already queued cannot replace the published answer.
  expect((await pending).status).toBe("verified");
});

test("allows a retry only after the prior attempt stopped or settled", async () => {
  const { replies, transport } = deferredTransport();
  let cycle = 0;
  const controller = createExternalNodeController({
    transport,
    schedule: manualSchedule().schedule,
    newCycleId: () => `cycle-${(cycle += 1)}`,
  });

  controller.check();
  const blocked = await controller.check();
  expect(blocked.status).toBe("checking");
  expect(replies.length).toBe(1);

  controller.stop();
  const retry = controller.check();
  expect(controller.state().status).toBe("checking");
  expect(controller.state().cycleId).toBe("cycle-2");
  expect(replies.length).toBe(2);

  replies[1]?.(verifiedAnswer("24.23.0"));
  expect((await retry).status).toBe("verified");
});

test("drops a late reply and never lets it replace the retry", async () => {
  const { replies, transport } = deferredTransport();
  let cycle = 0;
  const controller = createExternalNodeController({
    transport,
    schedule: manualSchedule().schedule,
    newCycleId: () => `cycle-${(cycle += 1)}`,
  });

  const first = controller.check();
  controller.stop();
  const second = controller.check();

  replies[0]?.(verifiedAnswer("24.23.0"));
  await first;
  await settle();
  expect(controller.state().status).toBe("checking");
  expect(controller.state().cycleId).toBe("cycle-2");

  replies[1]?.(verifiedAnswer("24.23.0"));
  const done = await second;
  expect(done.status).toBe("verified");
  expect(done.cycleId).toBe("cycle-2");
  expect(done.attemptId).toBe(1);
});

test("keeps a prior pass as history but not as the current verdict", async () => {
  let calls = 0;
  const controller = createExternalNodeController({
    transport: () => {
      calls += 1;
      return calls === 1 ? Promise.resolve(verifiedAnswer("24.23.0")) : Promise.reject(new Error("the host path did not answer"));
    },
    schedule: manualSchedule().schedule,
  });

  const first = await controller.check();
  expect(first.status).toBe("verified");
  expect(first.previouslyVerified).toBe(false);

  const second = await controller.check();
  expect(second.status).toBe("unverified");
  expect(second.code).toBe("HOST_PATH_UNAVAILABLE");
  expect(second.previouslyVerified).toBe(true);
  expect(second.verifiedNode).toBeUndefined();
  expect(second.guidance?.kind).toBe("unverified");
  expect(second.cycleId).not.toBe(first.cycleId);
});

test("reports the selected incompatible version with guidance", async () => {
  const controller = createExternalNodeController({
    transport: () => Promise.resolve(verifiedAnswer("25.9.0")),
    schedule: manualSchedule().schedule,
    newCycleId: () => "cycle-1",
  });

  const snapshot = await controller.check();
  expect(snapshot.status).toBe("incompatible");
  expect(snapshot.code).toBe("VERSION_MISMATCH");
  expect(snapshot.observedVersion).toBe("25.9.0");
  expect(snapshot.guidance?.kind).toBe("incompatible");
  expect(snapshot.previouslyVerified).toBe(false);
});

test("reopening a hidden console restores the live check without restarting it", async () => {
  const { replies, transport } = deferredTransport();
  const controller = createExternalNodeController({
    transport,
    schedule: manualSchedule().schedule,
    newCycleId: () => "cycle-1",
  });

  const pending = controller.check();
  expect(controller.reopenSnapshot().status).toBe("checking");
  expect(replies.length).toBe(1);

  replies[0]?.(verifiedAnswer("24.23.0"));
  await pending;
  expect(controller.reopenSnapshot().status).toBe("verified");
  expect(replies.length).toBe(1);
});

test("stopping with no check keeps the idle state", () => {
  const controller = createExternalNodeController({
    transport: () => Promise.resolve(null),
    schedule: manualSchedule().schedule,
  });
  expect(controller.state().status).toBe("idle");
  controller.stop();
  expect(controller.state().status).toBe("idle");
});
