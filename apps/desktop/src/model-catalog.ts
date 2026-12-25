/**
 * Pure model drawer state: the four catalog tiers a host adaptation reports, mapped to
 * the drawer's view states without any Node or native dependency.
 */
import type {
  ExternalBrainModel,
  ExternalBrainModelCatalog,
  ExternalBrainModelPreference,
  ExternalBrainProvider,
} from "../../../packages/hub/src/external-brain-port.ts";
import type { StoredModelPreference } from "./preferences";

export type CatalogTier = "catalog" | "default_only" | "session_advertised" | "unavailable";

export type ModelDrawerViewState =
  | {
      readonly kind: "catalog";
      readonly tier: "catalog";
      readonly realProviders: readonly ExternalBrainProvider[];
      readonly managedProviders: readonly ExternalBrainProvider[];
      readonly selected: ExternalBrainModelPreference | null;
      readonly loading: boolean;
      readonly error: string | null;
    }
  | {
      readonly kind: "default_only";
      readonly tier: "default_only";
      readonly defaultProvider: string | null;
      readonly defaultModel: string | null;
    }
  | {
      readonly kind: "session_advertised";
      readonly tier: "session_advertised";
      readonly sessionOpen: boolean;
      readonly advertised: readonly ExternalBrainModel[];
      readonly current: ExternalBrainModel | null;
    }
  | { readonly kind: "unavailable"; readonly tier: "unavailable" };

export interface ModelDrawerStateInput {
  readonly tier: CatalogTier;
  readonly catalog: ExternalBrainModelCatalog | null;
  readonly selected: ExternalBrainModelPreference | null;
  readonly sessionOpen: boolean;
  readonly advertised: readonly ExternalBrainModel[];
  readonly current: ExternalBrainModel | null;
  readonly loading?: boolean;
  readonly error?: string | null;
}

/** Splits strictly by the reported tier; a missing catalog never downgrades the tier. */
export function modelDrawerState(input: ModelDrawerStateInput): ModelDrawerViewState {
  if (input.tier === "catalog") {
    const providers = input.catalog?.providers ?? [];
    return {
      kind: "catalog",
      tier: "catalog",
      realProviders: providers.filter((provider) => provider.kind === "real"),
      managedProviders: providers.filter((provider) => provider.kind === "host_managed"),
      selected: input.selected,
      loading: input.loading ?? false,
      error: input.error ?? null,
    };
  }
  if (input.tier === "default_only") {
    return {
      kind: "default_only",
      tier: "default_only",
      defaultProvider: input.catalog?.defaultProvider ?? null,
      defaultModel: input.catalog?.defaultModel ?? null,
    };
  }
  if (input.tier === "session_advertised") {
    return {
      kind: "session_advertised",
      tier: "session_advertised",
      sessionOpen: input.sessionOpen,
      advertised: input.advertised,
      current: input.current,
    };
  }
  return { kind: "unavailable", tier: "unavailable" };
}

/** Only a real provider can be passed through as `model.provider`; host-managed stays read-only. */
export function selectableModel(input: {
  readonly provider: ExternalBrainProvider;
  readonly model: ExternalBrainModel;
}): ExternalBrainModelPreference | null {
  if (input.provider.kind !== "real") return null;
  return { provider: input.provider.id, modelId: input.model.modelId };
}

export function describeModelPreference(
  pref: StoredModelPreference | null | undefined,
  engineName: string,
): string {
  return `${engineName} · ${pref?.modelId ?? "默认模型"}`;
}
