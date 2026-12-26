import { AgentsHub } from "agents-hub";
import type {
  AgentsHubDiscoveryView,
  AgentsHubEngineClient,
  AgentsHubRuntimeView,
} from "./agents-hub-engine";
import { agentName } from "./agents-hub-catalog";
import type { CatalogTier } from "./model-catalog";
import type { StoredPreferences } from "./preferences";

type StartupView = "loading" | "onboarding" | "console";

/** Onboarding belongs only to a true first launch without stored preferences. */
export function startupView(saved: StoredPreferences | null | undefined): StartupView {
  if (saved === undefined) return "loading";
  if (saved === null) return "onboarding";
  return "console";
}

export interface EngineMonitorResult {
  readonly entry: string;
  readonly available: boolean;
  readonly catalogTier: CatalogTier;
  readonly reason:
    | "ready"
    | "missing"
    | "untrusted"
    | "probe_failed"
    | "auth_unavailable"
    | "not_agentic";
}

/** Actionable alert copy for an unavailable saved engine; the console stays mounted. */
export function engineAlertFor(entry: string, monitor: EngineMonitorResult | null): string | null {
  if (monitor === null || monitor.available) return null;
  const name = agentName(entry);
  switch (monitor.reason) {
    case "missing":
      return `已保存的驱动引擎「${name}」未安装或找不到程序，请在设置中更换驱动引擎。`;
    case "untrusted":
      return `已保存的驱动引擎「${name}」未通过信任检查，请在设置中更换驱动引擎或完成信任后重试。`;
    case "auth_unavailable":
      return `已保存的驱动引擎「${name}」登录失效，请在设置中重新登录或更换驱动引擎。`;
    case "probe_failed":
      return `已保存的驱动引擎「${name}」探测失败，请在设置中更换驱动引擎或稍后重试。`;
    case "not_agentic":
      return `已保存的驱动引擎「${name}」不支持所需能力，请在设置中更换驱动引擎。`;
    default:
      return `已保存的驱动引擎「${name}」当前不可用，请在设置中更换驱动引擎或重新登录。`;
  }
}

export function monitorFromDiscovery(
  entry: string,
  discovery: AgentsHubDiscoveryView,
): { runtime: AgentsHubRuntimeView | null; catalogTier: CatalogTier; adaptationFound: boolean } {
  const adaptation = discovery.adaptations.find((item) => item.entry === entry);
  const agentic = discovery.adaptations.find(
    (item) => item.entry === entry && item.supportedProfiles.includes("agentic"),
  );
  return {
    runtime: discovery.runtimes.find((item) => item.entry === entry) ?? null,
    catalogTier: agentic?.catalogTier ?? adaptation?.catalogTier ?? "unavailable",
    adaptationFound: agentic !== undefined,
  };
}

function refusalCode(error: unknown): string | null {
  const parsed = AgentsHub.parseRefusal(error)?.code;
  if (typeof parsed === "string") return parsed;
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return null;
}

/** One background discover + probe pass for the saved engine; never throws to its caller. */
export async function monitorSavedEngine(
  entry: string,
  client: AgentsHubEngineClient,
): Promise<EngineMonitorResult> {
  let discovery: AgentsHubDiscoveryView;
  try {
    discovery = await client.discover();
  } catch (error) {
    return {
      entry,
      available: false,
      catalogTier: "unavailable",
      reason: refusalCode(error) === "HOST_AUTH_UNAVAILABLE" ? "auth_unavailable" : "probe_failed",
    };
  }
  const found = monitorFromDiscovery(entry, discovery);
  const tier = found.catalogTier;
  const unavailable = (
    reason: Exclude<EngineMonitorResult["reason"], "ready">,
  ): EngineMonitorResult => ({ entry, available: false, catalogTier: tier, reason });

  if (discovery.untrusted.includes(entry)) return unavailable("untrusted");
  if (found.runtime === null) {
    return unavailable(discovery.probeFailed.includes(entry) ? "probe_failed" : "missing");
  }
  if (!found.adaptationFound) return unavailable("not_agentic");
  try {
    await client.probeFor(found.runtime, "agentic");
    return { entry, available: true, catalogTier: tier, reason: "ready" };
  } catch (error) {
    const code = refusalCode(error);
    return unavailable(
      code === "HOST_AUTH_UNAVAILABLE"
        ? "auth_unavailable"
        : code === "UNTRUSTED_FILE"
          ? "untrusted"
          : "probe_failed",
    );
  }
}
