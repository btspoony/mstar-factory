/**
 * Official 26-entry agent registry (SSOT: agents-hub harnesses.json).
 * Public product names, transport facts, and install/login guidance only.
 */

type AgentTransport = "native_sdk" | "acp" | "rpc" | "headless";

interface AgentCatalogEntry {
  readonly entry: string;
  readonly name: string;
  readonly transports: readonly AgentTransport[];
  readonly transportLabel: string;
  readonly guidance: string;
}

const TRANSPORT_LABEL: Readonly<Record<AgentTransport, string>> = {
  native_sdk: "原生 SDK",
  acp: "ACP",
  rpc: "RPC",
  headless: "Headless",
};

const DEFAULT_TRANSPORTS: readonly AgentTransport[] = ["acp"];
type Row = readonly [entry: string, name: string, guidance?: string, transports?: readonly AgentTransport[]];

const ROWS: readonly Row[] = [
  ["claude", "Claude Code", "按 Anthropic 官方文档安装 Claude Code，并运行 claude 完成账号登录。", ["native_sdk"]],
  ["codex", "Codex", "按 OpenAI 官方文档安装 Codex CLI，并运行 codex login 完成登录。", ["native_sdk"]],
  ["dsh", "DeepSeek Harness", "按 DeepSeek 官方文档安装 DeepSeek Harness，并完成官方登录。", ["native_sdk", "acp"]],
  ["omp", "OMP (oh-my-pi)", "按 oh-my-pi 官方文档安装，并完成模型提供商配置。", ["acp", "rpc", "headless"]],
  ["hermes", "Hermes", "按 Hermes 官方文档安装并完成官方登录。"],
  ["devin", "Devin", "按 Devin 官方文档安装并完成官方登录。"],
  ["opencode", "OpenCode", "按 OpenCode 官方文档安装，并完成提供商登录与配置。"],
  ["grok", "Grok", "按 Grok 官方文档安装并完成官方登录。"],
  ["kimi", "Kimi Code", "按 Kimi Code 官方文档安装，并按官方提示完成登录。"],
  ["cursor-agent", "Cursor Agent", "按 Cursor 官方文档安装 Cursor CLI，并运行 cursor-agent login 完成账号登录。"],
  ["qwen", "Qwen Code", "按 Qwen Code 官方文档安装并完成授权配置。"],
  ["qodercli", "Qoder", "按 Qoder 官方文档安装并完成登录。"],
  ["copilot", "GitHub Copilot CLI", "按 GitHub Copilot CLI 官方文档安装，并完成 GitHub 授权。"],
  ["amp", "Amp", "按 Amp 官方文档安装并完成授权。"],
  ["kiro-cli", "Kiro", "按 Kiro 官方文档安装并完成授权。"],
  ["kilo", "Kilo Code"],
  ["vibe-acp", "Mistral Vibe"],
  ["agy", "Antigravity", "按 Antigravity 官方文档安装并完成授权。"],
  ["codebuddy", "CodeBuddy", "按 CodeBuddy 官方文档安装并完成登录。"],
  ["pi", "Pi", "按 Pi 官方文档安装，并按官方说明配置模型提供商。", ["rpc"]],
  ["goose", "Goose"],
  ["gemini", "Gemini CLI", "按 Gemini CLI 官方文档安装并完成 Google 授权。"],
  ["mastracode", "Mastra Code"],
  ["muse", "Muse"],
  ["command-code", "Command Code"],
  ["prime-agent", "Prime Agent"],
];

export const AGENT_CATALOG: readonly AgentCatalogEntry[] = ROWS.map(([entry, name, guidance, transports = DEFAULT_TRANSPORTS]) => ({
  entry,
  name,
  transports,
  transportLabel: transports.map((t) => TRANSPORT_LABEL[t]).join(" / "),
  guidance: guidance ?? `按 ${name} 官方文档安装并完成配置。`,
}));

/** The curated six shown when nothing is installed, in owner-confirmed order. */
export const POPULAR_ENTRIES = ["claude", "codex", "dsh", "opencode", "kimi", "cursor-agent"] as const;

const BY_ENTRY = new Map(AGENT_CATALOG.map((entry) => [entry.entry, entry]));
export const POPULAR_AGENTS: readonly AgentCatalogEntry[] = POPULAR_ENTRIES.map((entry) => BY_ENTRY.get(entry)!);
export const agentByEntry = (entry: string): AgentCatalogEntry | undefined => BY_ENTRY.get(entry);
export const agentName = (entry: string): string => BY_ENTRY.get(entry)?.name ?? entry;
