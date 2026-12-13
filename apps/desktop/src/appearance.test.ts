import { expect, test } from "nsh/test";
import {
  createAppearanceController,
  isRequestedAppearance,
  STYLE_ID,
  type AppearanceSystem,
  type EffectiveScheme,
  type RequestedAppearance,
} from "./appearance";

const KEY = "factory-soft.appearance";

interface Fixture {
  readonly system: AppearanceSystem;
  readonly entries: Map<string, string>;
  readonly applied: RequestedAppearance[];
  setOS(scheme: EffectiveScheme): void;
}

function fixture(options: { stored?: string; os?: EffectiveScheme; failRead?: boolean; failWrite?: boolean } = {}): Fixture {
  const entries = new Map<string, string>();
  if (options.stored !== undefined) entries.set(KEY, options.stored);
  let mode: RequestedAppearance = "dark";
  let os: EffectiveScheme = options.os ?? "dark";
  const applied: RequestedAppearance[] = [];
  const failure = (code: string) => Object.assign(new Error(code), { code });
  const system: AppearanceSystem = {
    storage: {
      getItem: async (key) => {
        if (options.failRead) throw failure("ERR_ACCESS_DENIED");
        return entries.get(key) ?? null;
      },
      setItem: async (key, value) => {
        if (options.failWrite) throw failure("ERR_NSH_QUOTA_EXCEEDED");
        entries.set(key, value);
      },
    },
    colorScheme: () => (mode === "system" ? os : mode),
    setColorScheme: (next) => {
      mode = next;
      applied.push(next);
    },
  };
  return {
    system,
    entries,
    applied,
    setOS: (scheme) => {
      os = scheme;
    },
  };
}

test("Factory Soft starts dark in session memory when no preference is stored", async () => {
  const { system, entries, applied } = fixture();
  const appearance = createAppearanceController(system);
  await appearance.ready;

  expect(appearance.styleId).toBe(STYLE_ID);
  expect(appearance.requestedAppearance()).toBe("dark");
  expect(appearance.effectiveScheme()).toBe("dark");
  expect(appearance.persistence()).toBe("session-only");
  expect(appearance.refusal()).toBeNull();
  expect(applied).toEqual(["dark"]);
  expect(entries.has(KEY)).toBe(false);
});

test("a stored preference is restored and reported saved", async () => {
  const { system } = fixture({ stored: "light", os: "dark" });
  const appearance = createAppearanceController(system);
  await appearance.ready;

  expect(appearance.requestedAppearance()).toBe("light");
  expect(appearance.effectiveScheme()).toBe("light");
  expect(appearance.persistence()).toBe("saved");
  expect(appearance.refusal()).toBeNull();
});

test("missing or unknown modes are rejected back to Factory Soft dark and repaired", async () => {
  for (const stored of ["sepia", "", "DARK", "system "]) {
    const { system, entries } = fixture({ stored });
    const appearance = createAppearanceController(system);
    await appearance.ready;
    expect(appearance.requestedAppearance()).toBe("dark");
    expect(appearance.effectiveScheme()).toBe("dark");
    expect(entries.get(KEY)).toBe("dark");
  }
  expect(isRequestedAppearance("dark")).toBe(true);
  expect(isRequestedAppearance("sepia")).toBe(false);
});

test("system follows an OS switch while an explicit mode keeps its own scheme", async () => {
  const { system, setOS } = fixture({ stored: "system", os: "dark" });
  const appearance = createAppearanceController(system);
  await appearance.ready;
  expect(appearance.effectiveScheme()).toBe("dark");

  setOS("light");
  expect(appearance.requestedAppearance()).toBe("system");
  expect(appearance.effectiveScheme()).toBe("light");

  await appearance.select("dark");
  setOS("light");
  expect(appearance.requestedAppearance()).toBe("dark");
  expect(appearance.effectiveScheme()).toBe("dark");
});

test("a failed write keeps the choice for the session and never claims it was saved", async () => {
  const { system, entries } = fixture({ failWrite: true });
  const appearance = createAppearanceController(system);
  await appearance.ready;
  await appearance.select("light");

  expect(appearance.requestedAppearance()).toBe("light");
  expect(appearance.effectiveScheme()).toBe("light");
  expect(appearance.persistence()).toBe("session-only");
  expect(appearance.refusal()).toContain("could not be saved");
  expect(appearance.refusal()).toContain("ERR_NSH_QUOTA_EXCEEDED");
  expect(entries.has(KEY)).toBe(false);
});

test("an unreadable store starts dark with an honest refusal", async () => {
  const { system } = fixture({ failRead: true });
  const appearance = createAppearanceController(system);
  await appearance.ready;

  expect(appearance.requestedAppearance()).toBe("dark");
  expect(appearance.effectiveScheme()).toBe("dark");
  expect(appearance.persistence()).toBe("session-only");
  expect(appearance.refusal()).toContain("could not be read");
});

test("an unknown selection is rejected to the safe default and persisted", async () => {
  const { system, entries } = fixture({ stored: "light" });
  const appearance = createAppearanceController(system);
  await appearance.ready;
  await appearance.select("sepia" as RequestedAppearance);

  expect(appearance.requestedAppearance()).toBe("dark");
  expect(appearance.effectiveScheme()).toBe("dark");
  expect(entries.get(KEY)).toBe("dark");
});
