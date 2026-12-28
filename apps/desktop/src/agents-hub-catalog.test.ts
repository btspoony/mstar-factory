import { expect, test } from "nsh/test";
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
  expect(AGENT_CATALOG).toHaveLength(26);
  expect(AGENT_CATALOG.map((entry) => entry.entry)).toEqual(EXPECTED.map(([entry]) => entry));
  EXPECTED.forEach(([entry, name, transports], index) => {
    expect(AGENT_CATALOG[index]).toMatchObject({ entry, name, transports });
    expect(AGENT_CATALOG[index].transportLabel.length).toBeGreaterThan(0);
    expect(AGENT_CATALOG[index].guidance.length).toBeGreaterThan(0);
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
