import { signal, untracked } from "nsh";

export type LoginState = "pending" | "applying" | "on" | "off" | "unavailable";

export function createLoginControl(system: {
  launchAtLogin: () => Promise<boolean>;
  setLaunchAtLogin: (enabled: boolean) => Promise<void>;
}) {
  const state = signal<LoginState>("pending");
  let generation = 0;
  let refreshRequested = false;
  let writing = false;

  async function refresh() {
    if (writing) {
      refreshRequested = true;
      return;
    }
    refreshRequested = false;
    const current = ++generation;
    untracked(() => state.set("pending"));
    try {
      const enabled = await system.launchAtLogin();
      if (current === generation) state.set(enabled ? "on" : "off");
    } catch {
      if (current === generation) state.set("unavailable");
    }
  }

  async function toggle() {
    const previous = state();
    if (previous !== "on" && previous !== "off") return;
    ++generation;
    writing = true;
    state.set("applying");
    try {
      await system.setLaunchAtLogin(previous === "off");
      writing = false;
      await refresh();
    } catch {
      writing = false;
      state.set("unavailable");
      if (refreshRequested) await refresh();
    }
  }

  return { state, refresh, toggle };
}
