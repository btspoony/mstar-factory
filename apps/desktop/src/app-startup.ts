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

/** Onboarding belongs only to a true first launch without a usable engine preference. */
export function startupView(saved: StoredPreferences | null | undefined): StartupView {
  if (saved === undefined) return "loading";
  if (saved === null || saved.selectedEngineId.trim().length === 0) return "onboarding";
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
  /** Sanitized failure category; never carries host paths, stderr or PIDs. */
  readonly failureReason?: string;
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

const SAFE_FAILURE_CATEGORY = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/** Keeps only identifier-shaped categories so paths, stderr or PIDs never cross the boundary. */
function sanitizeFailureCategory(value: string | null | undefined): string | undefined {
  return typeof value === "string" && SAFE_FAILURE_CATEGORY.test(value) ? value : undefined;
}

function discoveryFailureReason(
  reasons: readonly { readonly entry: string; readonly reason: string }[] | undefined,
  entry: string,
): string | undefined {
  return sanitizeFailureCategory(reasons?.find((item) => item.entry === entry)?.reason);
}

/** One background discover + probe pass for the saved engine; never throws to its caller. */
export async function monitorSavedEngine(
  entry: string,
  client: AgentsHubEngineClient,
  options: { readonly retryDelayMs?: number } = {},
): Promise<EngineMonitorResult> {
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? 250);
  const backoff = (): Promise<void> =>
    retryDelayMs <= 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, retryDelayMs));
  let discovery: AgentsHubDiscoveryView;
  try {
    discovery = await client.discover();
  } catch (error) {
    const code = refusalCode(error);
    const failureReason = sanitizeFailureCategory(code);
    return {
      entry,
      available: false,
      catalogTier: "unavailable",
      reason: code === "HOST_AUTH_UNAVAILABLE" ? "auth_unavailable" : "probe_failed",
      ...(failureReason !== undefined ? { failureReason } : {}),
    };
  }
  const found = monitorFromDiscovery(entry, discovery);
  const tier = found.catalogTier;
  const unavailable = (
    reason: Exclude<EngineMonitorResult["reason"], "ready">,
    failureReason?: string,
  ): EngineMonitorResult => ({
    entry,
    available: false,
    catalogTier: tier,
    reason,
    ...(failureReason !== undefined ? { failureReason } : {}),
  });

  if (discovery.untrusted.includes(entry)) {
    return unavailable("untrusted", discoveryFailureReason(discovery.untrustedReasons, entry));
  }
  if (found.runtime === null) {
    return discovery.probeFailed.includes(entry)
      ? unavailable("probe_failed", discoveryFailureReason(discovery.probeFailedReasons, entry))
      : unavailable("missing");
  }
  if (!found.adaptationFound) return unavailable("not_agentic");
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      await client.probeFor(found.runtime, "agentic");
      return { entry, available: true, catalogTier: tier, reason: "ready" };
    } catch (error) {
      const code = refusalCode(error);
      if (code === "HOST_AUTH_UNAVAILABLE") {
        return unavailable("auth_unavailable", sanitizeFailureCategory(code));
      }
      if (code === "UNTRUSTED_FILE") {
        return unavailable("untrusted", sanitizeFailureCategory(code));
      }
      if (attempt >= 2) {
        return unavailable("probe_failed", sanitizeFailureCategory(code));
      }
      await backoff();
    }
  }
  return unavailable("probe_failed");
}
