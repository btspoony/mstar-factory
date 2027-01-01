/**
 * Official 26-entry agent registry consumed directly from agents-hub 0.7.0
 * static harness metadata. Only product display labels and Chinese guidance
 * fallbacks live here; transports, order and install/login hints stay upstream.
 */
import { AgentsHub } from "agents-hub";
import type { HarnessCatalogEntryView } from "agents-hub";

type AgentTransport = "native_sdk" | "acp" | "rpc" | "headless";

interface AgentCatalogEntry {
  readonly entry: string;
  readonly name: string;
  readonly transports: readonly AgentTransport[];
  readonly transportLabel: string;
  readonly guidance: string;
}

const TRANSPORT_LABEL: Readonly<Record<string, string>> = {
  native_sdk: "原生 SDK",
  acp: "ACP",
  rpc: "RPC",
  headless: "Headless",
};

/** Owner-confirmed product labels where the manifest display name is more verbose. */
const DISPLAY_NAME_FALLBACK: Readonly<Record<string, string>> = {
  codex: "Codex",
  omp: "OMP (oh-my-pi)",
  hermes: "Hermes",
  devin: "Devin",
  grok: "Grok",
  kimi: "Kimi Code",
  "cursor-agent": "Cursor Agent",
  qodercli: "Qoder",
  amp: "Amp",
  "kiro-cli": "Kiro",
  kilo: "Kilo Code",
  agy: "Antigravity",
  codebuddy: "CodeBuddy",
  pi: "Pi",
  muse: "Muse",
};

function localizeHint(hint: string): string {
  const see = /^See (https?:\/\/\S+)$/.exec(hint);
  if (see) return `请参阅官方文档：${see[1]}`;
  const signInAt = /^Sign in at (https?:\/\/\S+) or when prompted\.$/.exec(hint);
  if (signInAt) return `请前往 ${signInAt[1]} 登录，或按提示完成登录`;
  const runPrompt = /^Run `([^`]+)` and sign in with the `([^`]+)` prompt\.$/.exec(hint);
  if (runPrompt) return `在终端运行 ${runPrompt[1]}，并按 ${runPrompt[2]} 提示完成登录`;
  const runSignIn = /^Run `([^`]+)` and sign in when prompted\.$/.exec(hint);
  if (runSignIn) return `在终端运行 ${runSignIn[1]} 完成登录`;
  const runOrInside = /^Run `([^`]+)` or `([^`]+)` inside ([^.]+)\.$/.exec(hint);
  if (runOrInside) return `在 ${runOrInside[3]} 中运行 ${runOrInside[1]} 或 ${runOrInside[2]} 完成登录`;
  const runInside = /^Run `([^`]+)` inside ([^.]+)\.$/.exec(hint);
  if (runInside) return `在 ${runInside[2]} 中运行 ${runInside[1]} 完成登录`;
  const runChoose = /^Run `([^`]+)` to choose a provider\.$/.exec(hint);
  if (runChoose) return `在终端运行 ${runChoose[1]} 选择服务商`;
  const runSimple = /^Run `([^`]+)`\.$/.exec(hint);
  if (runSimple) return `在终端运行 ${runSimple[1]} 完成登录`;
  if (hint === "Follow the sign-in wizard on first launch.") return "首次启动后按引导完成登录";
  if (hint === "Choose a sign-in method on first launch.") return "首次启动后选择登录方式";
  return hint.replace(/`/g, "");
}

function guidanceFor(meta: HarnessCatalogEntryView, name: string): string {
  const hints: string[] = [];
  if (meta.installHint) hints.push(`安装：${localizeHint(meta.installHint)}`);
  if (meta.loginHint) hints.push(`登录：${localizeHint(meta.loginHint)}`);
  return hints.length > 0 ? hints.join("；") : `按 ${name} 官方文档安装并完成配置。`;
}

function toCatalogEntry(meta: HarnessCatalogEntryView): AgentCatalogEntry {
  const name = DISPLAY_NAME_FALLBACK[meta.id] ?? meta.displayName;
  return {
    entry: meta.id,
    name,
    transports: meta.transports as readonly AgentTransport[],
    transportLabel: meta.transports.map((transport) => TRANSPORT_LABEL[transport] ?? transport).join(" / "),
    guidance: guidanceFor(meta, name),
  };
}

export const AGENT_CATALOG: readonly AgentCatalogEntry[] = AgentsHub.harnessCatalog().map(toCatalogEntry);

/** The curated six shown when nothing is installed, in owner-confirmed order. */
export const POPULAR_ENTRIES = ["claude", "codex", "dsh", "opencode", "kimi", "cursor-agent"] as const;

const BY_ENTRY = new Map(AGENT_CATALOG.map((entry) => [entry.entry, entry]));
export const POPULAR_AGENTS: readonly AgentCatalogEntry[] = POPULAR_ENTRIES.map((entry) => BY_ENTRY.get(entry)!);
export const agentByEntry = (entry: string): AgentCatalogEntry | undefined => BY_ENTRY.get(entry);
export const agentName = (entry: string): string => BY_ENTRY.get(entry)?.name ?? entry;
