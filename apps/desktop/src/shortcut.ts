import { signal, type Accessor } from "nsh";
import { GlobalShortcut } from "nsh/desktop";

/** What the system made of the console shortcut. `unavailable` is provisional
 * when nothing answered in time, and final when the system refused it. */
export type ShortcutState = "pending" | "registered" | "unavailable";

/** How long the hull waits for the system's answer before reporting that it
 * has not answered; a late answer still replaces that provisional report. */
export const REGISTER_SETTLE_MS = 3000;

type Register = (shortcut: string, onPress: () => void) => Promise<boolean>;
type Schedule = (fire: () => void, ms: number) => () => void;

/** Test seams: a fake registration, and a scheduler a test fires by hand. */
export interface ShortcutOptions {
  register?: Register;
  settleMs?: number;
  schedule?: Schedule;
}

const schedule: Schedule = (fire, ms) => {
  const timer = setTimeout(fire, ms);
  return () => clearTimeout(timer);
};

const state = signal<ShortcutState>("pending");

/** What the system made of the console shortcut (reactive). */
export const shortcutState: Accessor<ShortcutState> = state;

/** Asks the system for `keystroke` and records the answer: `registered` when
 * it took it, `unavailable` when it refused it or did not answer in time. A
 * system that answers after the timeout replaces the provisional
 * `unavailable` with its real answer. */
export function registerShortcut(
  keystroke: string,
  onPress: () => void,
  options: ShortcutOptions = {},
): void {
  const { register = GlobalShortcut.register, settleMs = REGISTER_SETTLE_MS, schedule: settle = schedule } =
    options;
  state.set("pending");
  const cancel = settle(() => state.set("unavailable"), settleMs);
  register(keystroke, onPress)
    .then((taken) => {
      // Also runs after the timeout fired: the answer is still the truth.
      cancel();
      state.set(taken ? "registered" : "unavailable");
    })
    .catch(() => {
      cancel();
      state.set("unavailable");
    });
}
