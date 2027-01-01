import { expect, test } from "nsh/test";
import { AgentsHub } from "agents-hub";
import type {
  ContractView,
  DiscoveryFailureView,
  FrameView,
  ProfileBindingView,
  ReclaimProofView,
  RecoveryClass,
  TrustFailureReason,
} from "agents-hub";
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
        const pending = hangSession.turn({ prompt: "wait for cancel" }, () => {});
        await Promise.resolve();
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

test("the real 0.7.0 agents-hub surface exposes static harness metadata/icons, contract/profile fields, recovery and trust enums, FrameView.usage variant, additive surfaces, and static refusal helpers", async () => {
  const catalog = AgentsHub.harnessCatalog();
  expect(catalog).toHaveLength(26);
  expect(catalog.filter((entry) => entry.hasOfficialIcon)).toHaveLength(25);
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
  const contract: ContractView = {
    profile: "agentic",
    approvalTimeoutMs: 5_000,
    persistSession: true,
  };
  const nullableContract: ContractView = {
    profile: "agentic",
    approvalTimeoutMs: null,
    persistSession: null,
  };
  expect(contract.approvalTimeoutMs).toBe(5_000);
  expect(contract.persistSession).toBe(true);
  expect(nullableContract.approvalTimeoutMs).toBe(null);
  expect(nullableContract.persistSession).toBe(null);

  const effortContract: ContractView = { profile: "agentic", reasoningEffort: "low" };
  const nullableEffortContract: ContractView = { profile: "agentic", reasoningEffort: null };
  expect(effortContract.reasoningEffort).toBe("low");
  expect(nullableEffortContract.reasoningEffort).toBe(null);

  const trustFailure: DiscoveryFailureView = {
    entry: "x",
    reason: "untrusted_executable",
    trustReason: "world_writable",
  };
  const omittedTrustFailure: DiscoveryFailureView = { entry: "x", reason: "untrusted_executable" };
  const nullTrustFailure: DiscoveryFailureView = {
    entry: "x",
    reason: "untrusted_executable",
    trustReason: null,
  };
  expect(trustFailure.trustReason).toBe("world_writable");
  expect(omittedTrustFailure.trustReason).toBeUndefined();
  expect(nullTrustFailure.trustReason).toBe(null);

  const binding: ProfileBindingView = {} as ProfileBindingView;
  const capabilityFlags: (boolean | null | undefined)[] = [
    binding.supportsMultimodal,
    binding.supportsSteering,
    binding.supportsSandboxPolicy,
    binding.supportsInstructions,
    binding.supportsMaxTurns,
    binding.supportsSessionEnv,
    binding.supportsSetModel,
    binding.supportsInteractiveApproval,
  ];
  expect(capabilityFlags.length).toBe(8);

  const recoveryClasses: RecoveryClass[] = [
    "retry",
    "caller_action",
    "external_action",
    "permanent",
  ];
  expect(recoveryClasses.length).toBe(4);

  const trustReasons: TrustFailureReason[] = [
    "unreadable",
    "not_regular_file",
    "not_executable",
    "world_writable",
    "foreign_owner",
    "identity_unobservable",
    "identity_changed",
    "shebang_chain_too_deep",
    "shebang_line_too_long",
    "shebang_not_utf8",
    "empty_shebang",
    "shebang_not_absolute",
    "dacl_unreadable",
    "untrusted_dacl",
    "untrusted_owner",
    "unsupported_platform",
  ];
  expect(trustReasons).toContain("world_writable");

  // Positive cases
  expect(AgentsHub.refusalRetryable({ code: "RATE_LIMITED" })).toBe(true);
  expect(AgentsHub.refusalRetryable({ code: "QUOTA_EXCEEDED" })).toBe(false);
  expect(AgentsHub.refusalRecoveryClass({ code: "RATE_LIMITED" })).toBe("retry");
  expect(AgentsHub.refusalRecoveryClass({ code: "INVALID_INPUT" })).toBe("caller_action");
  expect(AgentsHub.refusalRecoveryClass({ code: "NOT_INSTALLED" })).toBe("external_action");
  expect(AgentsHub.refusalRecoveryClass({ code: "HANDLE_CLOSED" })).toBe("permanent");
  expect(
    AgentsHub.refusalTrustReason({ code: "UNTRUSTED_FILE", trustReason: "world_writable" }),
  ).toBe("world_writable");

  // Negative cases
  expect(AgentsHub.refusalTrustReason({ code: "UNTRUSTED_FILE" })).toBe(null);
  expect(
    AgentsHub.refusalTrustReason({ code: "RATE_LIMITED", trustReason: "world_writable" }),
  ).toBe(null);
  expect(AgentsHub.refusalTrustReason(new Error("x"))).toBe(null);
  expect(AgentsHub.refusalRetryable(new Error("x"))).toBe(false);
  expect(AgentsHub.refusalRecoveryClass(new Error("x"))).toBe("permanent");

  const usageFrame: FrameView = {
    kind: "usage",
    seq: 1,
    usage: { inputTokens: 12, outputTokens: 8 },
  };
  expect(usageFrame.kind).toBe("usage");
  expect(usageFrame.seq).toBe(1);
  expect(usageFrame.usage.inputTokens).toBe(12);
  expect(usageFrame.usage.outputTokens).toBe(8);

  const hub = await AgentsHub.open({ cwd: resolve(".") });
  try {
    expect(typeof hub.findRuntime).toBe("function");
    expect(await hub.findRuntime("agents-hub-070-absent")).toBe(null);
  } finally {
    await hub.close();
  }
});
