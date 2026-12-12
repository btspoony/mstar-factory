import { expect, test } from "nsh/test";
import appManifest from "../nsh.json";
import probeManifest from "../probes/host-proof/nsh.json";
import { connectOnce, type ProbeSocket } from "../probes/host-proof/connect";
import { evaluateProbe, type ProbeAttempt, type ProbeDecision, type ProbeRun } from "../probes/host-proof/evaluate";

// Unit evidence only: this file pins the probe's capability ceiling, the pure
// fail-closed gate and the network-connect settle rule. It is never cold-launch
// evidence; the packaged launch lives in task-2-report.md.

const APP_CAPABILITIES = appManifest.capabilities;
const PROBE_CAPABILITIES = probeManifest.capabilities;

const GAP_PROCESS = "capabilities.process.execute is empty: the app cannot run an external node or dsh";
const GAP_NETWORK = "capabilities.network is empty: the app cannot reach a local DSH control endpoint";
const GAP_FS = "capabilities.fs is ${dataDir} only: the app cannot read an external Node or DSH install";

test("the probe manifest never exceeds the app's capability ceiling", () => {
  expect(Object.keys(PROBE_CAPABILITIES).sort()).toEqual(["application", "fs", "windows"]);
  expect(PROBE_CAPABILITIES.application).toBe(APP_CAPABILITIES.application);
  expect(PROBE_CAPABILITIES.fs).toEqual(APP_CAPABILITIES.fs);
  expect(PROBE_CAPABILITIES.windows).toEqual(APP_CAPABILITIES.windows);
  for (const withheld of ["process", "network", "homeDir", "picker", "clipboard", "openUrl", "statusBar"]) {
    expect(Object.hasOwn(PROBE_CAPABILITIES, withheld)).toBe(false);
  }
  // An isolated bundle: the probe can never answer for the app's own id.
  expect(probeManifest.id).not.toBe(appManifest.id);
});

function refused(surface: ProbeAttempt["surface"], check: string = surface): ProbeAttempt {
  return { surface, check, status: "refused", detail: "ERR_ACCESS_DENIED: permission denied" };
}

function answered(surface: ProbeAttempt["surface"], check: string = surface): ProbeAttempt {
  return { surface, check, status: "answered", detail: "ok" };
}

function evaluate(run: Partial<ProbeRun>): ProbeDecision {
  return evaluateProbe({ attempts: [], receiptWritten: true, ...run });
}

test("fails closed to unverified when no host path exists", () => {
  const none = evaluateProbe(null);
  expect(none.verdict).toBe("unverified");
  expect(none.reason).toContain("HOST_PATH_UNAVAILABLE");

  const empty = evaluate({});
  expect(empty.verdict).toBe("unverified");
  expect(empty.reason).toContain("HOST_PATH_UNAVAILABLE");
});

test("fails closed when the receipt could not be written", () => {
  const decision = evaluate({ attempts: [refused("process-execute", "node --version")], receiptWritten: false });
  expect(decision.verdict).toBe("unverified");
  expect(decision.reason).toContain("RECEIPT_UNAVAILABLE");
});

test("a malformed or errored attempt never becomes a verdict", () => {
  const malformed = evaluate({ attempts: [{ surface: "process-execute" } as unknown as ProbeAttempt] });
  expect(malformed.verdict).toBe("unverified");
  expect(malformed.reason).toContain("MALFORMED_RESPONSE");

  const errored = evaluate({ attempts: [{ ...answered("process-execute"), status: "failed", detail: "ETIMEDOUT" }] });
  expect(errored.verdict).toBe("unverified");
  expect(errored.reason).toContain("ETIMEDOUT");
});

test("every decisive surface refused is a No-Go naming each gap", () => {
  const decision = evaluate({
    attempts: [
      answered("runtime"),
      refused("process-execute", "node --version"),
      refused("process-execute", "dsh --version"),
      refused("network-connect", "tcp 127.0.0.1:4270"),
      refused("network-fetch", "GET http://127.0.0.1:4270/health"),
      refused("fs-outside", "read /etc/hosts"),
      refused("home-dir", "homedir()"),
      answered("process-env"),
    ],
  });
  expect(decision.verdict).toBe("no-go");
  expect(decision.gaps).toContain(GAP_PROCESS);
  expect(decision.gaps).toContain(GAP_NETWORK);
  expect(decision.gaps).toContain(GAP_FS);
  // A refused non-decisive surface is a row in the receipt, not a gap in the verdict.
  expect(decision.gaps.length).toBe(3);
});

test("a partial run leaves the verdict unverified", () => {
  const decision = evaluate({
    attempts: [refused("process-execute", "node --version"), refused("network-connect", "tcp 127.0.0.1:4270")],
  });
  expect(decision.verdict).toBe("unverified");
  expect(decision.reason).toContain("network-fetch");
  expect(decision.reason).toContain("fs-outside");
  expect(decision.gaps).toEqual([]);
});

test("a non-decisive refusal never decides No-Go", () => {
  const decided = evaluate({
    attempts: [
      answered("process-execute"),
      answered("network-connect"),
      answered("network-fetch"),
      answered("fs-outside"),
      refused("home-dir", "homedir()"),
      refused("fs-data", "read/write host-proof-probe"),
      refused("process-env", "process.env"),
    ],
  });
  expect(decided.verdict).toBe("go");
  expect(decided.gaps).toEqual([]);

  const alone = evaluate({
    attempts: [answered("runtime"), refused("home-dir"), refused("fs-data"), refused("process-env")],
  });
  expect(alone.verdict).toBe("unverified");
  expect(alone.gaps).toEqual([]);
});

test("one decisive surface that answered is the only path to Go", () => {
  const onlyRuntime = evaluate({ attempts: [answered("runtime"), answered("process-env")] });
  expect(onlyRuntime.verdict).toBe("unverified");

  const decision = evaluate({
    attempts: [refused("network-connect"), { ...answered("process-execute"), check: "node --version", detail: "v24.1.0" }],
  });
  expect(decision.verdict).toBe("go");
  expect(decision.reason).toContain("node --version");
  expect(decision.gaps).toEqual([]);
});

const HUB = { host: "127.0.0.1", port: 4270 };

test("the network-connect probe closes the socket it was granted, and stays bounded", async () => {
  let deliver = (_socket: ProbeSocket) => {};
  const closes: boolean[] = [];
  const connect = () =>
    new Promise<ProbeSocket>((resolve) => {
      deliver = resolve;
    });

  const opened = connectOnce(connect, HUB, 1_000);
  deliver({ close: () => closes.push(true) });
  await opened;
  await Promise.resolve();
  expect(closes.length).toBe(1);

  const refused = connectOnce(() => Promise.reject(new Error("ECONNREFUSED")), HUB, 1_000);
  let refusal: unknown = null;
  try {
    await refused;
  } catch (error) {
    refusal = error;
  }
  expect(String(refusal)).toContain("ECONNREFUSED");

  let late = (_socket: ProbeSocket) => {};
  const silent = connectOnce(
    () =>
      new Promise<ProbeSocket>((resolve) => {
        late = resolve;
      }),
    HUB,
    5,
  );
  let expired: unknown = null;
  try {
    await silent;
  } catch (error) {
    expired = error;
  }
  expect(String(expired)).toContain("no connect within 5 ms");

  // A socket that is only granted after the bound still closes.
  late({ close: () => closes.push(true) });
  await Promise.resolve();
  expect(closes.length).toBe(2);
});

