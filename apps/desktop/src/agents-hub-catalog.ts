/**
 * The official 26-entry agent registry from goal-contract.md@r2 (SSOT: agents-hub
 * harnesses.json). Entries carry only public product names, transport facts and
 * install/login guidance; no host path or credential ever lives here.
 */

export type AgentTransport = "native_sdk" | "acp" | "rpc" | "headless";

export interface AgentCatalogEntry {
  readonly entry: string;
  readonly name: string;
  readonly transports: readonly AgentTransport[];
  /** The accurate user-facing protocol label shown only in the full supported list. */
  readonly transportLabel: string;
  /** Official install/login guidance in Chinese; never claims every agent speaks ACP. */
  readonly guidance: string;
}

const TRANSPORT_LABEL: Readonly<Record<AgentTransport, string>> = {
  native_sdk: "原生 SDK",
  acp: "ACP",
  rpc: "RPC",
  headless: "Headless",
};

function transportLabel(transports: readonly AgentTransport[]): string {
  return transports.map((transport) => TRANSPORT_LABEL[transport]).join(" / ");
}

function item(
  entry: string,
  name: string,
  transports: readonly AgentTransport[],
  guidance: string,
): AgentCatalogEntry {
  return { entry, name, transports, transportLabel: transportLabel(transports), guidance };
}

export const AGENT_CATALOG: readonly AgentCatalogEntry[] = [
  item(
    "claude",
    "Claude Code",
    ["native_sdk"],
    "按 Anthropic 官方文档安装 Claude Code，并运行 claude 完成账号登录。",
  ),
  item(
    "codex",
    "Codex",
    ["native_sdk"],
    "按 OpenAI 官方文档安装 Codex CLI，并运行 codex login 完成登录。",
  ),
  item(
    "dsh",
    "DeepSeek Harness",
    ["native_sdk", "acp"],
    "按 DeepSeek 官方文档安装 DeepSeek Harness，并完成官方登录。",
  ),
  item(
    "omp",
    "OMP (oh-my-pi)",
    ["acp", "rpc", "headless"],
    "按 oh-my-pi 官方文档安装，并完成模型提供商配置。",
  ),
  item("hermes", "Hermes", ["acp"], "按 Hermes 官方文档安装并完成官方登录。"),
  item("devin", "Devin", ["acp"], "按 Devin 官方文档安装并完成官方登录。"),
  item(
    "opencode",
    "OpenCode",
    ["acp"],
    "按 OpenCode 官方文档安装，并完成提供商登录与配置。",
  ),
  item("grok", "Grok", ["acp"], "按 Grok 官方文档安装并完成官方登录。"),
  item("kimi", "Kimi Code", ["acp"], "按 Kimi Code 官方文档安装，并按官方提示完成登录。"),
  item(
    "cursor-agent",
    "Cursor Agent",
    ["acp"],
    "按 Cursor 官方文档安装 Cursor CLI，并运行 cursor-agent login 完成账号登录。",
  ),
  item("qwen", "Qwen Code", ["acp"], "按 Qwen Code 官方文档安装并完成授权配置。"),
  item("qodercli", "Qoder", ["acp"], "按 Qoder 官方文档安装并完成登录。"),
  item(
    "copilot",
    "GitHub Copilot CLI",
    ["acp"],
    "按 GitHub Copilot CLI 官方文档安装，并完成 GitHub 授权。",
  ),
  item("amp", "Amp", ["acp"], "按 Amp 官方文档安装并完成授权。"),
  item("kiro-cli", "Kiro", ["acp"], "按 Kiro 官方文档安装并完成授权。"),
  item("kilo", "Kilo Code", ["acp"], "按 Kilo Code 官方文档安装并完成配置。"),
  item("vibe-acp", "Mistral Vibe", ["acp"], "按 Mistral Vibe 官方文档安装并完成配置。"),
  item("agy", "Antigravity", ["acp"], "按 Antigravity 官方文档安装并完成授权。"),
  item("codebuddy", "CodeBuddy", ["acp"], "按 CodeBuddy 官方文档安装并完成登录。"),
  item(
    "pi",
    "Pi",
    ["rpc"],
    "按 Pi 官方文档安装，并按官方说明配置模型提供商。",
  ),
  item("goose", "Goose", ["acp"], "按 Goose 官方文档安装并完成配置。"),
  item("gemini", "Gemini CLI", ["acp"], "按 Gemini CLI 官方文档安装并完成 Google 授权。"),
  item("mastracode", "Mastra Code", ["acp"], "按 Mastra Code 官方文档安装并完成配置。"),
  item("muse", "Muse", ["acp"], "按 Muse 官方文档安装并完成配置。"),
  item("command-code", "Command Code", ["acp"], "按 Command Code 官方文档安装并完成配置。"),
  item("prime-agent", "Prime Agent", ["acp"], "按 Prime Agent 官方文档安装并完成配置。"),
];

/** The curated six shown when nothing is installed, in owner-confirmed order. */
export const POPULAR_ENTRIES = [
  "claude",
  "codex",
  "dsh",
  "opencode",
  "kimi",
  "cursor-agent",
] as const;

const BY_ENTRY = new Map(AGENT_CATALOG.map((entry) => [entry.entry, entry]));

export const POPULAR_AGENTS: readonly AgentCatalogEntry[] = POPULAR_ENTRIES.map(
  (entry) => BY_ENTRY.get(entry)!,
);

export function agentByEntry(entry: string): AgentCatalogEntry | undefined {
  return BY_ENTRY.get(entry);
}

export function agentName(entry: string): string {
  return BY_ENTRY.get(entry)?.name ?? entry;
}
