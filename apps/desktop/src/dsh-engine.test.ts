import { expect, test } from "nsh/test";
import { createDshEngine, DSH_ENGINE_DESCRIPTOR } from "./dsh-engine";
import { createEngineFlow } from "./engine-flow";
import { EXTERNAL_REFERENCE } from "./external-guidance";
import type { HostProofTransport } from "./host-proof";
import { CREATE_PROFILE_LABEL } from "./onboarding-flow";

const RUNTIME = "a".repeat(32);
const HOME = "0123456789abcdef";
const WORKSPACE = "fedcba9876543210";

type Answer = "hold" | null | { readonly [key: string]: unknown };

function nodeVerifiedAnswer() {
  return {
    outcome: "verified",
    summary: "external node is compatible",
    payload: { nodeVersion: EXTERNAL_REFERENCE.node, runtimeId: RUNTIME },
  };
}

function dshVerifiedAnswer() {
  return {
    outcome: "verified",
    summary: "the dedicated DSH target answers",
    payload: {
      runtimeId: RUNTIME,
      version: EXTERNAL_REFERENCE.dsh,
      profileId: "factory-brain",
      dshHome: HOME,
      workspaceDir: WORKSPACE,
    },
  };
}

function dshProfileMissingAnswer() {
  return { outcome: "incompatible", code: "PROFILE_MISSING", summary: "the dedicated target is absent" };
}

function accountVerifiedAnswer() {
  return {
    outcome: "verified",
    summary: "one fresh account query answered",
    payload: { runtimeId: RUNTIME, profileId: "factory-brain", dshHome: HOME, workspaceDir: WORKSPACE, account: "verified" },
  };
}

function scriptedTransport(script: {
  readonly node: readonly Answer[];
  readonly dsh: readonly Answer[];
  readonly account: readonly Answer[];
}) {
  const queues = { node: [...script.node], dsh: [...script.dsh], account: [...script.account] };
  const calls: string[] = [];
  const signals: AbortSignal[] = [];
  const transport: HostProofTransport = (request, signal) => {
    calls.push(request.check);
    signals.push(signal);
    const next = queues[request.check].shift();
    if (next === "hold") return new Promise<unknown>(() => {});
    return Promise.resolve(next ?? null);
  };
  return { transport, calls, signals };
}

async function settle(turns = 32): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
}

function profileGate() {
  let resolve!: (value: "created" | "exists" | "failed") => void;
  const promise = new Promise<"created" | "exists" | "failed">((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("the one shipped engine carries the DSH identity and its own journey", async () => {
  expect(DSH_ENGINE_DESCRIPTOR).toEqual({
    id: "dsh",
    label: "DSH",
    optionLabel: "DSH / DeepSeek Harness",
  });

  const script = scriptedTransport({
    node: [nodeVerifiedAnswer()],
    dsh: [dshVerifiedAnswer()],
    account: [accountVerifiedAnswer()],
  });
  const flow = createEngineFlow({ engines: [createDshEngine({ transport: script.transport })] });

  expect(flow.state().engine.id).toBe("dsh");
  expect(flow.state().engines.map((engine) => engine.optionLabel)).toEqual(["DSH / DeepSeek Harness"]);
  expect(flow.state().rows.map((row) => row.id)).toEqual(["node", "dsh"]);

  flow.start();
  await settle();
  expect(flow.state().scene).toBe("login");
  expect(flow.state().rows.map((row) => row.state)).toEqual(["verified", "verified"]);
  expect(script.calls).toEqual(["node", "dsh"]);

  flow.state().primaryAction!.run();
  await settle();
  expect(flow.state().scene).toBe("ok");
  expect(script.calls).toEqual(["node", "dsh", "account"]);
});

test("a missing dedicated target is created only by the guide action, then rechecked", async () => {
  const gate = profileGate();
  let created = 0;
  const script = scriptedTransport({
    node: [nodeVerifiedAnswer()],
    dsh: [dshProfileMissingAnswer(), dshVerifiedAnswer()],
    account: [accountVerifiedAnswer()],
  });
  const flow = createEngineFlow({
    engines: [
      createDshEngine({
        transport: script.transport,
        createForemanProfile: () => {
          created += 1;
          return gate.promise;
        },
      }),
    ],
  });

  flow.start();
  await settle();
  const blocked = flow.state();
  expect(blocked.scene).toBe("mismatch");
  expect(blocked.rows[1]?.state).toBe("attention");
  expect(blocked.guide?.action?.label).toBe(CREATE_PROFILE_LABEL);
  expect(created).toBe(0);

  blocked.guide!.action!.run();
  expect(created).toBe(1);
  gate.resolve("created");
  await settle();

  expect(script.calls).toEqual(["node", "dsh", "dsh"]);
  expect(flow.state().scene).toBe("login");
  expect(flow.state().guide).toBeNull();
});

test("dispose stops the engine's active probe", async () => {
  const script = scriptedTransport({ node: ["hold"], dsh: [], account: [] });
  const flow = createEngineFlow({ engines: [createDshEngine({ transport: script.transport })] });
  flow.start();
  expect(flow.state().scene).toBe("check");
  expect(script.signals[0]?.aborted).toBe(false);

  flow.dispose();

  expect(script.signals[0]?.aborted).toBe(true);
});
