import { expect, test } from "nsh/test";
import { AgentsHub } from "agents-hub";
import {
  AGENT_CATALOG,
  POPULAR_AGENTS,
  POPULAR_ENTRIES,
  agentByEntry,
  agentName,
} from "./agents-hub-catalog";

const EXPECTED: readonly (readonly [string, string, readonly string[]])[] = [
  ["claude", "Claude Code", ["native_sdk"]],
  ["codex", "Codex", ["native_sdk"]],
  ["dsh", "DeepSeek Harness", ["native_sdk", "acp"]],
  ["omp", "OMP (oh-my-pi)", ["acp", "rpc", "headless"]],
  ["hermes", "Hermes", ["acp"]],
  ["devin", "Devin", ["acp"]],
  ["opencode", "OpenCode", ["acp"]],
  ["grok", "Grok", ["acp"]],
  ["kimi", "Kimi Code", ["acp"]],
  ["cursor-agent", "Cursor Agent", ["acp"]],
  ["qwen", "Qwen Code", ["acp"]],
  ["qodercli", "Qoder", ["acp"]],
  ["copilot", "GitHub Copilot CLI", ["acp"]],
  ["amp", "Amp", ["acp"]],
  ["kiro-cli", "Kiro", ["acp"]],
  ["kilo", "Kilo Code", ["acp"]],
  ["vibe-acp", "Mistral Vibe", ["acp"]],
  ["agy", "Antigravity", ["acp"]],
  ["codebuddy", "CodeBuddy", ["acp"]],
  ["pi", "Pi", ["rpc"]],
  ["goose", "Goose", ["acp"]],
  ["gemini", "Gemini CLI", ["acp"]],
  ["mastracode", "Mastra Code", ["acp"]],
  ["muse", "Muse", ["acp"]],
  ["command-code", "Command Code", ["acp"]],
  ["prime-agent", "Prime Agent", ["acp"]],
];

test("the registry carries all 26 official entries in contract order with exact transport facts and labels", () => {
  const official = AgentsHub.harnessCatalog();
  expect(AGENT_CATALOG).toHaveLength(26);
  expect(official).toHaveLength(26);
  expect(AGENT_CATALOG.map((entry) => entry.entry)).toEqual(EXPECTED.map(([entry]) => entry));
  expect(AGENT_CATALOG.map((entry) => entry.entry)).toEqual(official.map((entry) => entry.id));
  EXPECTED.forEach(([entry, name, transports], index) => {
    expect(AGENT_CATALOG[index]).toMatchObject({ entry, name, transports });
    expect(AGENT_CATALOG[index].transportLabel.length).toBeGreaterThan(0);
    expect(AGENT_CATALOG[index].guidance.length).toBeGreaterThan(0);
    expect(AGENT_CATALOG[index].transports).toEqual(official[index].transports);
  });

  const labels = Object.fromEntries(AGENT_CATALOG.map((entry) => [entry.entry, entry.transportLabel]));
  expect(labels).toMatchObject({
    claude: "原生 SDK",
    codex: "原生 SDK",
    dsh: "原生 SDK / ACP",
    omp: "ACP / RPC / Headless",
    pi: "RPC",
    opencode: "ACP",
    "cursor-agent": "ACP",
  });
  for (const entry of ["claude", "codex", "pi", "omp"]) {
    expect(labels[entry]).not.toBe("ACP");
  }
});

test("static harness metadata resolves aliases and exposes official and fallback icons", () => {
  expect(AgentsHub.harnessMeta("oh-my-pi")?.id).toBe("omp");
  expect(AgentsHub.harnessMeta("OH-MY-PI")?.id).toBe("omp");
  expect(AgentsHub.harnessMeta("claude-code")?.id).toBe("claude");
  expect(AgentsHub.harnessMeta("missing")).toBeNull();
  expect(AgentsHub.harnessIcon("missing")).toBeNull();
  expect(AgentsHub.harnessCatalog().filter((entry) => entry.hasOfficialIcon)).toHaveLength(25);

  const official = AgentsHub.harnessIconOrFallback("claude");
  expect(official.kind).toBe("official");
  expect(official.viewBox.length).toBeGreaterThan(0);
  expect(official.paths.length).toBeGreaterThan(0);
  for (const path of official.paths) {
    expect(path.d.length).toBeGreaterThan(0);
    expect(["nonzero", "evenodd"]).toContain(path.fillRule);
  }

  const fallback = AgentsHub.harnessIconOrFallback("missing-harness", "Missing Harness");
  expect(fallback.kind).toBe("fallback");
  expect(fallback.paths).toHaveLength(0);
  expect(fallback.initials).toBe("MH");
  expect(AgentsHub.harnessIconOrFallback("missing-harness", "Missing Harness")).toEqual(fallback);
});

test("catalog guidance localizes official 0.7.0 install and login hints without raw Markdown", () => {
  for (const meta of AgentsHub.harnessCatalog()) {
    const guidance = agentByEntry(meta.id)?.guidance ?? "";
    expect(guidance).not.toContain("`");
    expect(guidance).not.toMatch(/See https?:\/\//);
    expect(guidance).not.toContain("Run `");
    expect(guidance).not.toContain("Run ");
    if (meta.installHint) {
      const url = /^See (https?:\/\/\S+)$/.exec(meta.installHint)?.[1];
      if (url) expect(guidance).toContain(`安装：请参阅官方文档：${url}`);
      else expect(guidance).toContain(`安装：${meta.installHint}`);
    }
    if (meta.loginHint) {
      expect(guidance).toContain("登录：");
      for (const match of meta.loginHint.matchAll(/`([^`]+)`/g)) {
        expect(guidance).toContain(match[1]);
      }
    }
  }
  expect(agentByEntry("claude")?.guidance).toContain(
    "登录：在终端运行 claude，并按 /login 提示完成登录",
  );
  expect(agentByEntry("codex")?.guidance).toContain("登录：在终端运行 codex 完成登录");
  expect(agentByEntry("devin")?.guidance).toContain("登录：在终端运行 devin auth login 完成登录");
  expect(agentByEntry("kimi")?.guidance).toContain("登录：在 Kimi Code CLI 中运行 /login 完成登录");
  expect(agentByEntry("copilot")?.guidance).toContain(
    "登录：在 Copilot CLI 中运行 copilot login 或 /login 完成登录",
  );
  expect(agentByEntry("grok")?.guidance).toBe("按 Grok 官方文档安装并完成配置。");
});

test("the curated six keep the owner-confirmed order and lookup helpers resolve official names", () => {
  expect(POPULAR_ENTRIES).toEqual(["claude", "codex", "dsh", "opencode", "kimi", "cursor-agent"]);
  expect(POPULAR_AGENTS.map((entry) => entry.name)).toEqual([
    "Claude Code",
    "Codex",
    "DeepSeek Harness",
    "OpenCode",
    "Kimi Code",
    "Cursor Agent",
  ]);
  expect(agentByEntry("claude")?.name).toBe("Claude Code");
  expect(agentByEntry("missing")).toBeUndefined();
  expect(agentName("cursor-agent")).toBe("Cursor Agent");
  expect(agentName("missing")).toBe("missing");
});

test("the catalog carries no host paths, credential requests or forbidden terminology", () => {
  const text = JSON.stringify(AGENT_CATALOG);
  for (const forbidden of ["/Users/", "/tmp/", "API Key", "Agents Hub", "大脑", "Foreman 脑"]) {
    expect(text).not.toContain(forbidden);
  }
});
