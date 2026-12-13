import { Storage, colorScheme, setColorScheme, signal, type Accessor } from "nsh";

/** The one selectable style family. Appearance is a separate axis on purpose. */
export const STYLE_ID = "factory-soft";
export type StyleId = typeof STYLE_ID;

export type RequestedAppearance = "dark" | "light" | "system";
export type EffectiveScheme = "light" | "dark";

/** How the current choice survives a launch: restored, written, or session memory only. */
export type PersistenceStatus = "loading" | "saved" | "session-only";

const PREFERENCE_KEY = "factory-soft.appearance";
const DEFAULT_APPEARANCE: RequestedAppearance = "dark";

/** NSH's built-in app storage: strings kept on the device across launches, no filesystem capability. */
export interface AppearanceStore {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

/** The engine calls this module uses; a test supplies its own. */
export interface AppearanceSystem {
  readonly storage: AppearanceStore;
  /** The appearance shown now, as NSH resolves the explicit mode or the system's. */
  readonly colorScheme: Accessor<EffectiveScheme>;
  readonly setColorScheme: (appearance: RequestedAppearance) => void;
}

/** NSH 0.9.0's own storage and appearance calls, the only backend this app uses. */
export const nativeAppearanceSystem: AppearanceSystem = {
  storage: Storage,
  colorScheme,
  setColorScheme,
};

export interface AppearanceController {
  readonly styleId: StyleId;
  readonly requestedAppearance: Accessor<RequestedAppearance>;
  readonly effectiveScheme: Accessor<EffectiveScheme>;
  readonly persistence: Accessor<PersistenceStatus>;
  /** Why the preference is session-only, when it is; null when it persisted or none was needed. */
  readonly refusal: Accessor<string | null>;
  /** Resolves once the stored preference (if any) has been applied. */
  readonly ready: Promise<void>;
  select(appearance: RequestedAppearance): Promise<void>;
}

export function isRequestedAppearance(value: unknown): value is RequestedAppearance {
  return value === "dark" || value === "light" || value === "system";
}

function describeFailure(action: string, cause: unknown): string {
  const code = typeof cause === "object" && cause !== null && "code" in cause ? String(cause.code) : "";
  return code ? `${action} (${code})` : action;
}

/**
 * The single appearance owner shared by the console and the Pet overlay. Factory Soft is the only
 * family; `requestedAppearance` is persisted through NSH's Storage and `effectiveScheme` is read
 * back from the engine, so `system` follows the OS while an explicit mode never is overwritten by
 * an OS change.
 */
export function createAppearanceController(system: AppearanceSystem = nativeAppearanceSystem): AppearanceController {
  const requested = signal<RequestedAppearance>(DEFAULT_APPEARANCE);
  const persistence = signal<PersistenceStatus>("loading");
  const refusal = signal<string | null>(null);
  let generation = 0;

  // The manifest already starts dark; applying it here keeps a controller built after a failed
  // read on the same safe default as one built before it.
  system.setColorScheme(DEFAULT_APPEARANCE);

  function apply(appearance: RequestedAppearance): void {
    requested.set(appearance);
    system.setColorScheme(appearance);
  }

  async function save(appearance: RequestedAppearance, current: number): Promise<void> {
    try {
      await system.storage.setItem(PREFERENCE_KEY, appearance);
      if (current !== generation) return;
      persistence.set("saved");
      refusal.set(null);
    } catch (cause) {
      if (current !== generation) return;
      persistence.set("session-only");
      refusal.set(describeFailure("the appearance preference could not be saved; the session keeps it", cause));
    }
  }

  const ready = (async () => {
    const current = generation;
    let stored: string | null = null;
    try {
      stored = await system.storage.getItem(PREFERENCE_KEY);
    } catch (cause) {
      if (current !== generation) return;
      apply(DEFAULT_APPEARANCE);
      persistence.set("session-only");
      refusal.set(describeFailure("the appearance preference could not be read; Factory Soft dark is active", cause));
      return;
    }
    if (current !== generation) return;
    if (stored === null) {
      persistence.set("session-only");
      return;
    }
    if (!isRequestedAppearance(stored)) {
      // Malformed or unknown input never becomes a mode: repair it to the safe default.
      apply(DEFAULT_APPEARANCE);
      await save(DEFAULT_APPEARANCE, current);
      return;
    }
    apply(stored);
    persistence.set("saved");
    refusal.set(null);
  })();

  async function select(appearance: RequestedAppearance): Promise<void> {
    const current = ++generation;
    if (!isRequestedAppearance(appearance)) {
      apply(DEFAULT_APPEARANCE);
      await save(DEFAULT_APPEARANCE, current);
      return;
    }
    apply(appearance);
    await save(appearance, current);
  }

  return {
    styleId: STYLE_ID,
    requestedAppearance: requested,
    effectiveScheme: system.colorScheme,
    persistence,
    refusal,
    ready,
    select,
  };
}
