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

function guidanceFor(meta: HarnessCatalogEntryView, name: string): string {
  const hints: string[] = [];
  if (meta.installHint) hints.push(`安装：${meta.installHint}`);
  if (meta.loginHint) hints.push(`登录：${meta.loginHint}`);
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
