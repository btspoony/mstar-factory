import { expect, test } from "nsh/test";
import type {
  ExternalBrainModel,
  ExternalBrainModelCatalog,
  ExternalBrainProvider,
} from "../../../packages/hub/src/external-brain-port.ts";
import {
  describeModelPreference,
  modelDrawerState,
  selectableModel,
  type ModelDrawerStateInput,
} from "./model-catalog";

const realModel: ExternalBrainModel = {
  modelId: "claude-x",
  isDefault: true,
  capabilities: ["text"],
  reasoningEfforts: ["high"],
};

const managedModel: ExternalBrainModel = {
  modelId: "managed-default",
  isDefault: false,
  capabilities: ["text"],
  reasoningEfforts: [],
};

const realProvider: ExternalBrainProvider = {
  id: "anthropic",
  kind: "real",
  isDefault: true,
  models: [realModel],
};

const managedProvider: ExternalBrainProvider = {
  id: "host-account",
  kind: "host_managed",
  isDefault: false,
  models: [managedModel],
};

const catalog: ExternalBrainModelCatalog = {
  providers: [realProvider, managedProvider],
  defaultProvider: "anthropic",
  defaultModel: "claude-x",
  customizable: true,
  source: "fixture",
};

function input(overrides: Partial<ModelDrawerStateInput> = {}): ModelDrawerStateInput {
  return {
    tier: "catalog",
    catalog,
    selected: null,
    sessionOpen: false,
    advertised: [],
    current: null,
    ...overrides,
  };
}

test("catalog tier splits real and host-managed providers and keeps the selection", () => {
  const selected = { provider: "anthropic", modelId: "claude-x" };
  expect(modelDrawerState(input({ selected }))).toEqual({
    kind: "catalog",
    tier: "catalog",
    realProviders: [realProvider],
    managedProviders: [managedProvider],
    selected,
    loading: false,
    error: null,
  });
  expect(modelDrawerState(input({ catalog: null }))).toEqual({
    kind: "catalog",
    tier: "catalog",
    realProviders: [],
    managedProviders: [],
    selected: null,
    loading: false,
    error: null,
  });
});

test("catalog tier carries loading and error flags for the drawer", () => {
  expect(modelDrawerState(input({ catalog: null, loading: true }))).toMatchObject({
    kind: "catalog",
    loading: true,
    error: null,
  });
  expect(modelDrawerState(input({ catalog: null, error: "PROBE_FAILED" }))).toMatchObject({
    kind: "catalog",
    loading: false,
    error: "PROBE_FAILED",
  });
  expect(modelDrawerState(input({ catalog: null }))).toMatchObject({ loading: false, error: null });
});

test("default_only tier carries the catalog defaults and stays calm without a catalog", () => {
  expect(modelDrawerState(input({ tier: "default_only" }))).toEqual({
    kind: "default_only",
    tier: "default_only",
    defaultProvider: "anthropic",
    defaultModel: "claude-x",
  });
  expect(modelDrawerState(input({ tier: "default_only", catalog: null }))).toEqual({
    kind: "default_only",
    tier: "default_only",
    defaultProvider: null,
    defaultModel: null,
  });
});

test("session_advertised tier passes through the session state before and after opening", () => {
  const advertised = [realModel];
  expect(modelDrawerState(input({ tier: "session_advertised" }))).toEqual({
    kind: "session_advertised",
    tier: "session_advertised",
    sessionOpen: false,
    advertised: [],
    current: null,
  });
  expect(
    modelDrawerState(input({ tier: "session_advertised", sessionOpen: true, advertised, current: realModel })),
  ).toEqual({
    kind: "session_advertised",
    tier: "session_advertised",
    sessionOpen: true,
    advertised,
    current: realModel,
  });
});

test("unavailable tier returns the empty state regardless of catalog data", () => {
  expect(modelDrawerState(input({ tier: "unavailable" }))).toEqual({ kind: "unavailable", tier: "unavailable" });
});

test("selectableModel accepts only real providers and never a host-managed one", () => {
  expect(selectableModel({ provider: realProvider, model: realModel })).toEqual({
    provider: "anthropic",
    modelId: "claude-x",
  });
  expect(selectableModel({ provider: managedProvider, model: managedModel })).toBeNull();
});

test("describeModelPreference names the engine and the chosen model or default", () => {
  expect(describeModelPreference({ modelId: "claude-x" }, "Claude Code")).toBe("Claude Code · claude-x");
  expect(describeModelPreference(null, "Codex")).toBe("Codex · 默认模型");
  expect(describeModelPreference(undefined, "Codex")).toBe("Codex · 默认模型");
});
