import { expect, test } from "nsh/test";
import { AgentsHub } from "agents-hub";
import type { FrameView, ReclaimProofView } from "agents-hub";
import { resolve } from "path";

const TARGET_TIMEOUT_MS = 60_000;

function expectReclaimed(proof: ReclaimProofView): void {
  expect(["gone", "zombies_only"]).toContain(proof.treeExit);
  expect(proof.survivors).toBe(0);
}

test(
  "the real agents-hub boundary registers the mock ACP agent, probes, streams, cancels and reclaims",
  async () => {
    const cwd = resolve(".");
    const program = resolve("tests/mock-acp.mjs");
    const hub = await AgentsHub.open({ cwd });
    try {
      const runtime = await hub.registerAcpAgent({ id: "mock-acp", program, argv: [] });
      expect(runtime.entry).toBe("mock-acp");
      expect(runtime.handle).toMatch(/^rt_[0-9a-f]{32}$/);
      const runtimeJson = JSON.stringify(runtime);
      expect(runtimeJson).not.toContain(program);
      expect(runtimeJson).not.toContain(cwd);
      expect(AgentsHub.parseRuntime(runtime.handle)).not.toBeNull();

      const probe = await hub.probeFor(runtime, "agentic");
      expect(probe.profile).toBe("agentic");
      expect(probe.driver).toBe("acp");
      expect(probe.supportedProfiles).toContain("agentic");

      const session = await hub.openSession(runtime, { profile: "agentic", timeoutMs: 10_000 });
      try {
        const frames: FrameView[] = [];
        const outcome = await session.turn({ prompt: "hello mock" }, (frame) => {
          frames.push(frame);
        });
        expect(outcome.stop.reason).toBe("end_turn");
        const texts = frames
          .filter((frame): frame is Extract<FrameView, { kind: "text" }> => frame.kind === "text")
          .map((frame) => frame.delta)
          .join("");
        const thoughts = frames
          .filter(
            (frame): frame is Extract<FrameView, { kind: "thought" }> =>
              frame.kind === "thought",
          )
          .map((frame) => frame.delta)
          .join("");
        expect(texts).toContain("Hello from mock-acp.");
        expect(thoughts).toContain("Thinking about the mock.");
      } finally {
        const proof = await session.close();
        expectReclaimed(proof);
      }

      const hangRuntime = await hub.registerAcpAgent({
        id: "mock-acp-hang",
        program,
        argv: ["--mode=hang"],
      });
      expect(hangRuntime.entry).toBe("mock-acp-hang");
      const hangSession = await hub.openSession(hangRuntime, {
        profile: "agentic",
        timeoutMs: 10_000,
      });
      try {
        let markActive = () => {};
        const turnActive = new Promise<void>((resolveActive) => {
          markActive = resolveActive;
        });
        const pending = hangSession.turn({ prompt: "wait for cancel" }, (frame) => {
          if (frame.kind === "thought") markActive();
        });
        await turnActive;
        await hangSession.cancel();
        const outcome = await pending;
        expect(outcome.stop.reason).toBe("cancelled");
      } finally {
        const proof = await hangSession.close();
        expectReclaimed(proof);
      }
    } finally {
      await hub.close();
    }
  },
  TARGET_TIMEOUT_MS,
);

test("the real 0.7.0 agents-hub surface resolves harness metadata/icons and refusal helpers", async () => {
  expect(AgentsHub.harnessMeta("oh-my-pi")?.id).toBe("omp");
  expect(AgentsHub.harnessMeta("omp")?.displayName.length).toBeGreaterThan(0);
  expect(AgentsHub.harnessMeta("missing-harness")).toBeNull();
  const officialIcon = AgentsHub.harnessIcon("claude");
  expect(officialIcon?.kind).toBe("official");
  expect(officialIcon?.paths.length).toBeGreaterThan(0);
  expect(AgentsHub.harnessIcon("missing-harness")).toBeNull();
  const fallbackIcon = AgentsHub.harnessIconOrFallback("missing-harness", "Missing Harness");
  expect(fallbackIcon.kind).toBe("fallback");
  expect(fallbackIcon.paths).toHaveLength(0);
  expect(fallbackIcon.initials).toBe("MH");

  expect(AgentsHub.refusalRetryable({ code: "RATE_LIMITED" })).toBe(true);
  expect(AgentsHub.refusalRetryable({ code: "QUOTA_EXCEEDED" })).toBe(false);
  expect(AgentsHub.refusalRecoveryClass({ code: "RATE_LIMITED" })).toBe("retry");
  expect(AgentsHub.refusalRecoveryClass({ code: "INVALID_INPUT" })).toBe("caller_action");
  expect(AgentsHub.refusalRecoveryClass({ code: "NOT_INSTALLED" })).toBe("external_action");
  expect(AgentsHub.refusalRecoveryClass({ code: "HANDLE_CLOSED" })).toBe("permanent");
  expect(
    AgentsHub.refusalTrustReason({ code: "UNTRUSTED_FILE", trustReason: "world_writable" }),
  ).toBe("world_writable");
  expect(AgentsHub.refusalTrustReason({ code: "UNTRUSTED_FILE" })).toBe(null);
  expect(
    AgentsHub.refusalTrustReason({ code: "RATE_LIMITED", trustReason: "world_writable" }),
  ).toBe(null);
  expect(AgentsHub.refusalTrustReason(new Error("x"))).toBe(null);
  expect(AgentsHub.refusalRetryable(new Error("x"))).toBe(false);
  expect(AgentsHub.refusalRecoveryClass(new Error("x"))).toBe("permanent");

  const hub = await AgentsHub.open({ cwd: resolve(".") });
  try {
    expect(typeof hub.findRuntime).toBe("function");
    expect(await hub.findRuntime("agents-hub-070-absent")).toBe(null);
  } finally {
    await hub.close();
  }
});
