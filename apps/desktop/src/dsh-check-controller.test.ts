import { expect, test } from "nsh/test";
import { createExternalDshController, type VerifiedNodePrerequisite } from "./dsh-check-controller";
import type { HostProofTransport, HostProofTransportRequest } from "./host-proof";

const LOCKED_DSH = "0.2.3-alpha.3";
const RUNTIME = "0123456789abcdef0123456789abcdef";
const REFERENCE = { node: "24.23.0", dsh: LOCKED_DSH };

const NODE_PASS: VerifiedNodePrerequisite = {
  cycleId: "cycle-1",
  attemptId: 1,
  runtimeId: RUNTIME,
  observedVersion: "24.23.0",
};

function manualSchedule() {
  let fire = () => {};
  const schedule = (onFire: () => void) => {
    fire = onFire;
    return () => {};
  };
  return { schedule, fire: () => fire() };
}

const answer = (version = LOCKED_DSH) => ({
  outcome: "verified" as const,
  code: null,
  summary: "the DSH runtime reports the locked version through the resolved node",
  payload: {
    runtimeId: RUNTIME,
    version,
    profileId: "factory-brain",
    dshHome: "foreman-home-1",
    workspaceDir: "foreman-workspace-1",
    effectiveRows: [
      { id: "credentials" },
      { id: "authorization" },
      { id: "deepseek-account" },
      { id: "factory-brain-check" },
    ],
  },
});

const verify = (request: HostProofTransportRequest, version = LOCKED_DSH) => {
  const report = answer(version);
  return { ...report, payload: { ...report.payload, runtimeId: request.runtimeId } };
};

/** A transport whose every answer waits for the test to release it. */
function heldTransport() {
  const requests: HostProofTransportRequest[] = [];
  const releases: ((answer: unknown) => void)[] = [];
  const transport: HostProofTransport = (request) => {
    requests.push(request);
    return new Promise((resolve) => {
      releases.push(resolve);
    });
  };
  return { transport, requests, release: (index: number, answer: unknown) => releases[index](answer) };
}

const flush = async () => {
  for (let tick = 0; tick < 8; tick += 1) await Promise.resolve();
};

test("refuses a DSH check without a current-cycle node pass and never probes", async () => {
  const { transport, requests } = heldTransport();
  const controller = createExternalDshController({ transport, reference: REFERENCE });
  const covered = await controller.check();
  expect(covered.status).toBe("unverified");
  expect(covered.code).toBe("NODE_PREREQUISITE_MISSING");
  expect(covered.verifiedTarget).toBeUndefined();
  expect(covered.guidance).toBeNull();
  expect(requests).toEqual([]);
  expect(controller.state()).toBe(covered);
});

test("binds the pass to the node cycle and the proven runtime", async () => {
  const { transport, requests, release } = heldTransport();
  const controller = createExternalDshController({ transport, reference: REFERENCE });
  const pending = controller.check(NODE_PASS);
  expect(controller.state().status).toBe("checking");
  await flush();
  expect(requests).toEqual([{ check: "dsh", runtimeId: RUNTIME, cycleId: "cycle-1", attemptId: 1 }]);
  release(0, verify(requests[0]));
  const snapshot = await pending;
  expect(snapshot.status).toBe("verified");
  expect(snapshot.code).toBeNull();
  expect(snapshot.cycleId).toBe("cycle-1");
  expect(snapshot.attemptId).toBe(1);
  expect(snapshot.verifiedTarget?.runtimeId).toBe(RUNTIME);
  expect(snapshot.verifiedTarget?.version).toBe(LOCKED_DSH);
  expect(snapshot.previouslyVerified).toBe(true);
  expect(snapshot.guidance).toBeNull();
});

test("a second call while checking joins the one in-flight probe", async () => {
  const { transport, requests, release } = heldTransport();
  const controller = createExternalDshController({ transport, reference: REFERENCE });
  const first = controller.check(NODE_PASS);
  const second = controller.check(NODE_PASS);
  await flush();
  expect(requests.length).toBe(1);
  release(0, verify(requests[0]));
  const [a, b] = await Promise.all([first, second]);
  expect(a).toBe(b);
  expect(a.attemptId).toBe(1);
});

test("a deadline expiry is unverified and keeps the previous pass as history only", async () => {
  const schedule = manualSchedule();
  const answers: unknown[] = [];
  const transport: HostProofTransport = () => Promise.resolve(answers.shift());
  const controller = createExternalDshController({ transport, reference: REFERENCE, schedule: schedule.schedule });
  answers.push(answer());
  expect((await controller.check(NODE_PASS)).status).toBe("verified");

  answers.push(new Promise(() => {}));
  const retrying = controller.check(NODE_PASS);
  await flush();
  schedule.fire();
  const timedOut = await retrying;
  expect(timedOut.status).toBe("unverified");
  expect(timedOut.code).toBe("TIMEOUT");
  expect(timedOut.verifiedTarget).toBeUndefined();
  expect(timedOut.previouslyVerified).toBe(true);
  expect(timedOut.guidance?.kind).toBe("unverified");
});

test("stop reports stopped and a retry ignores the late answer of the stopped attempt", async () => {
  const { transport, requests, release } = heldTransport();
  const controller = createExternalDshController({ transport, reference: REFERENCE });
  const first = controller.check(NODE_PASS);
  await flush();
  controller.stop();
  expect(controller.state().status).toBe("stopped");
  expect(controller.state().code).toBe("STOPPED_BY_USER");
  expect(controller.state().verifiedTarget).toBeUndefined();

  const retrying = controller.check(NODE_PASS);
  await flush();
  expect(requests.length).toBe(2);
  expect(requests[1].attemptId).toBe(2);
  release(0, verify(requests[0]));
  await flush();
  expect(controller.state().status).toBe("checking");
  release(1, verify(requests[1]));
  expect((await retrying).status).toBe("verified");
});

test("a superseded node cycle invalidates the earlier pass and retires its bindings", async () => {
  const transport: HostProofTransport = (request) => Promise.resolve(verify(request));
  const controller = createExternalDshController({ transport, reference: REFERENCE });
  expect((await controller.check(NODE_PASS)).status).toBe("verified");

  const nextCycle: VerifiedNodePrerequisite = { ...NODE_PASS, cycleId: "cycle-2", attemptId: 4 };
  const rebound = await controller.check(nextCycle);
  expect(rebound.status).toBe("verified");
  expect(rebound.cycleId).toBe("cycle-2");
  expect(rebound.attemptId).toBe(1);

  const stale = await controller.check(NODE_PASS);
  expect(stale.status).toBe("unverified");
  expect(stale.code).toBe("NODE_PREREQUISITE_MISSING");

  const changedRuntime = await controller.check({ ...nextCycle, runtimeId: "fedcba9876543210fedcba9876543210" });
  expect(changedRuntime.status).toBe("unverified");
  expect(changedRuntime.code).toBe("NODE_PREREQUISITE_MISSING");
});

test("hide and reopen restores the live check without cancelling or restarting it", async () => {
  const { transport, requests, release } = heldTransport();
  const controller = createExternalDshController({ transport, reference: REFERENCE });
  const pending = controller.check(NODE_PASS);
  await flush();
  const reopened = controller.reopenSnapshot();
  expect(reopened.status).toBe("checking");
  expect(reopened.cycleId).toBe("cycle-1");
  expect(reopened.attemptId).toBeNull();
  expect(requests.length).toBe(1);
  release(0, verify(requests[0]));
  const settled = await pending;
  expect(settled.status).toBe("verified");
  expect(settled.attemptId).toBe(1);
  expect(controller.reopenSnapshot()).toBe(controller.state());
});

test("an incompatible composition surfaces read-only guidance and keeps the target unset", async () => {
  const transport: HostProofTransport = (request) => Promise.resolve(verify(request, "0.2.3-alpha.9"));
  const controller = createExternalDshController({ transport, reference: REFERENCE });
  const snapshot = await controller.check(NODE_PASS);
  expect(snapshot.status).toBe("incompatible");
  expect(snapshot.code).toBe("VERSION_MISMATCH");
  expect(snapshot.verifiedTarget).toBeUndefined();
  expect(snapshot.guidance?.kind).toBe("incompatible");
  expect(snapshot.guidance?.references.dsh).toBe(LOCKED_DSH);
});
