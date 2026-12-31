import { expect, test } from "nsh/test";
import type { AgentsHubDiscoveryView, AgentsHubEngineClient } from "./agents-hub-engine";
import {
  engineAlertFor,
  monitorFromDiscovery,
  monitorSavedEngine,
  startupView,
  type EngineMonitorResult,
} from "./app-startup";

const FORBIDDEN_COPY = ["Agents Hub", "大脑", "Foreman 脑", "DSH", "Node.js"] as const;

function expectCleanCopy(text: string) {
  for (const word of FORBIDDEN_COPY) expect(text).not.toContain(word);
}

const DISCOVERY: AgentsHubDiscoveryView = {
  runtimes: [
    { handle: "rt-claude", entry: "claude" },
    { handle: "rt-dsh", entry: "dsh" },
    { handle: "rt-gemini", entry: "gemini" },
  ],
  notInstalled: ["codex"],
  untrusted: ["kimi"],
  probeFailed: ["opencode"],
  adaptations: [
    { entry: "claude", supportedProfiles: ["agentic"], catalogTier: "unavailable" },
    { entry: "dsh", supportedProfiles: ["agentic"], catalogTier: "default_only" },
    { entry: "gemini", supportedProfiles: ["chat"], catalogTier: "catalog" },
  ],
};

function fakeClient(
  overrides: Partial<AgentsHubEngineClient> = {},
  discovery: AgentsHubDiscoveryView = DISCOVERY,
): AgentsHubEngineClient {
  return {
    discover: async () => discovery,
    probeFor: async () => ({}),
    close: async () => {},
    ...overrides,
  };
}

test("startupView shows onboarding until a non-empty engine preference exists", () => {
  expect(startupView(undefined)).toBe("loading");
  expect(startupView(null)).toBe("onboarding");
  expect(startupView({ selectedEngineId: "" })).toBe("onboarding");
  expect(startupView({ selectedEngineId: "   " })).toBe("onboarding");
  expect(startupView({ selectedEngineId: "", syncHcLabels: false })).toBe("onboarding");
  expect(startupView({ selectedEngineId: "claude" })).toBe("console");
  expect(
    startupView({ selectedEngineId: "codex", model: { provider: "openai", modelId: "gpt-5.2" } }),
  ).toBe("console");
  expect(startupView({ selectedEngineId: "engine-not-installed" })).toBe("console");
});

test("engineAlertFor names the official engine only when unavailable", () => {
  const ready: EngineMonitorResult = {
    entry: "claude",
    available: true,
    catalogTier: "catalog",
    reason: "ready",
  };
  expect(engineAlertFor("claude", null)).toBeNull();
  expect(engineAlertFor("claude", ready)).toBeNull();

  const reasons: readonly Exclude<EngineMonitorResult["reason"], "ready">[] = [
    "missing",
    "untrusted",
    "auth_unavailable",
    "probe_failed",
    "not_agentic",
  ];
  const expectedCopy: Record<(typeof reasons)[number], string> = {
    missing: "未安装",
    untrusted: "信任",
    auth_unavailable: "登录",
    probe_failed: "探测",
    not_agentic: "不支持",
  };
  const alerts = new Set<string>();
  for (const reason of reasons) {
    const alert = engineAlertFor("claude", { ...ready, available: false, reason });
    expect(alert).not.toBeNull();
    expect(alert).toContain("Claude Code");
    expect(alert).toContain("更换驱动引擎");
    expect(alert).toContain(expectedCopy[reason]);
    expectCleanCopy(alert ?? "");
    alerts.add(alert ?? "");
  }
  expect(alerts.size).toBe(reasons.length);
});

test("monitorFromDiscovery picks the agentic runtime and catalogTier", () => {
  const found = monitorFromDiscovery("dsh", DISCOVERY);
  expect(found.runtime?.entry).toBe("dsh");
  expect(found.catalogTier).toBe("default_only");
  expect(found.adaptationFound).toBe(true);

  const nonAgentic = monitorFromDiscovery("gemini", DISCOVERY);
  expect(nonAgentic.adaptationFound).toBe(false);
  expect(nonAgentic.catalogTier).toBe("catalog");
});

test("monitorSavedEngine maps ready, missing, untrusted, auth and probe failures without throwing", async () => {
  expect(await monitorSavedEngine("dsh", fakeClient())).toMatchObject({
    entry: "dsh",
    available: true,
    catalogTier: "default_only",
    reason: "ready",
  });
  expect(await monitorSavedEngine("codex", fakeClient())).toMatchObject({
    available: false,
    reason: "missing",
  });
  expect(await monitorSavedEngine("kimi", fakeClient())).toMatchObject({
    available: false,
    reason: "untrusted",
  });
  expect(await monitorSavedEngine("opencode", fakeClient())).toMatchObject({
    available: false,
    reason: "probe_failed",
  });
  expect(await monitorSavedEngine("gemini", fakeClient())).toMatchObject({
    available: false,
    reason: "not_agentic",
  });

  const authClient = fakeClient({
    probeFor: async () => {
      throw { code: "HOST_AUTH_UNAVAILABLE", message: "fixture auth" };
    },
  });
  const auth = await monitorSavedEngine("dsh", authClient);
  expect(auth).toMatchObject({ available: false, catalogTier: "default_only", reason: "auth_unavailable" });
  expect(engineAlertFor("dsh", auth)).toContain("DeepSeek Harness");

  const failingProbe = fakeClient({
    probeFor: async () => {
      throw new Error("fixture probe failed");
    },
  });
  expect(await monitorSavedEngine("dsh", failingProbe, { retryDelayMs: 0 })).toMatchObject({
    available: false,
    reason: "probe_failed",
  });

  const failingDiscover = fakeClient({
    discover: async () => {
      throw new Error("fixture discover failed");
    },
  });
  expect(await monitorSavedEngine("dsh", failingDiscover)).toMatchObject({
    available: false,
    reason: "probe_failed",
  });
});

test("monitorSavedEngine retries a first transient probe failure once and succeeds", async () => {
  let probes = 0;
  const client = fakeClient({
    probeFor: async () => {
      probes += 1;
      if (probes === 1) throw { code: "PROBE_FAILED", message: "fixture transient" };
      return {};
    },
  });
  const result = await monitorSavedEngine("dsh", client, { retryDelayMs: 0 });
  expect(probes).toBe(2);
  expect(result).toMatchObject({ entry: "dsh", available: true, reason: "ready" });
});

test("monitorSavedEngine stops after two transient probe failures with a sanitized category", async () => {
  let probes = 0;
  const client = fakeClient({
    probeFor: async () => {
      probes += 1;
      throw {
        code: "PROBE_FAILED",
        message: "/Users/example/.secret stderr boom pid 4242",
      };
    },
  });
  const result = await monitorSavedEngine("dsh", client, { retryDelayMs: 0 });
  expect(probes).toBe(2);
  expect(result).toMatchObject({
    entry: "dsh",
    available: false,
    reason: "probe_failed",
    failureReason: "PROBE_FAILED",
  });
  const serialized = JSON.stringify(result);
  expect(serialized).not.toContain("/Users/");
  expect(serialized).not.toContain("4242");
  expect(serialized).not.toContain("stderr");
  const alert = engineAlertFor("dsh", result);
  expect(alert).toContain("DeepSeek Harness");
  expect(alert).toContain("探测失败");
  expect(alert).not.toContain("/Users/");
  expect(alert).not.toContain("4242");
  expectCleanCopy(alert ?? "");
});

test("monitorSavedEngine never retries auth or untrusted probe refusals", async () => {
  for (const [code, reason] of [
    ["HOST_AUTH_UNAVAILABLE", "auth_unavailable"],
    ["UNTRUSTED_FILE", "untrusted"],
  ] as const) {
    let probes = 0;
    const client = fakeClient({
      probeFor: async () => {
        probes += 1;
        throw { code, message: "fixture refusal" };
      },
    });
    const result = await monitorSavedEngine("dsh", client, { retryDelayMs: 0 });
    expect(probes).toBe(1);
    expect(result).toMatchObject({ available: false, reason, failureReason: code });
  }
});

test("monitorSavedEngine carries sanitized discovery failure categories only", async () => {
  const discovery: AgentsHubDiscoveryView = {
    ...DISCOVERY,
    untrusted: ["kimi"],
    untrustedReasons: [{ entry: "kimi", reason: "untrusted_executable" }],
    probeFailed: ["opencode"],
    probeFailedReasons: [
      { entry: "opencode", reason: "probe_timeout" },
      { entry: "other", reason: "/Users/example/.secret pid 4242" },
    ],
  };
  const untrusted = await monitorSavedEngine("kimi", fakeClient({}, discovery), { retryDelayMs: 0 });
  expect(untrusted).toMatchObject({ reason: "untrusted", failureReason: "untrusted_executable" });
  const failed = await monitorSavedEngine("opencode", fakeClient({}, discovery), { retryDelayMs: 0 });
  expect(failed).toMatchObject({ reason: "probe_failed", failureReason: "probe_timeout" });

  const unsafe: AgentsHubDiscoveryView = {
    ...DISCOVERY,
    untrusted: ["kimi"],
    untrustedReasons: [{ entry: "kimi", reason: "/Users/example/.secret pid 4242" }],
  };
  const sanitized = await monitorSavedEngine("kimi", fakeClient({}, unsafe), { retryDelayMs: 0 });
  expect(sanitized.reason).toBe("untrusted");
  expect(sanitized.failureReason).toBeUndefined();
  expect(JSON.stringify(sanitized)).not.toContain("/Users/");
  expect(JSON.stringify(sanitized)).not.toContain("4242");
});
