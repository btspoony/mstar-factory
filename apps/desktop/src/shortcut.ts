import { signal, untracked, type Accessor } from "nsh";
import { GlobalShortcut } from "nsh/desktop";

/** What the system made of a global shortcut. `unavailable` is provisional
 * when nothing answered in time, and final when the system refused it. */
type ShortcutState = "pending" | "registered" | "unavailable";

/** How long a registration waits for the system's answer before reporting
 * that it has not answered; a late answer still replaces that report. */
const REGISTER_SETTLE_MS = 3000;

type Register = (shortcut: string, onPress: () => void) => Promise<boolean>;
type Schedule = (fire: () => void, ms: number) => () => void;

/** Test seams: a fake registration, and a scheduler a test fires by hand. */
interface ShortcutOptions {
  register?: Register;
  settleMs?: number;
  schedule?: Schedule;
}

const schedule: Schedule = (fire, ms) => {
  const timer = setTimeout(fire, ms);
  return () => clearTimeout(timer);
};

/** One global-shortcut registration with its own reactive state. */
export function createShortcutRegistration() {
  const state = signal<ShortcutState>("pending");
  let generation = 0;
  let cancelTimer: (() => void) | null = null;
  return {
    state: state as Accessor<ShortcutState>,
    /** Asks the system for `keystroke` and records the answer: `registered`
     * when it took it, `unavailable` when it refused it or did not answer in
     * time. A system that answers after the timeout still replaces that
     * provisional report with its real answer. */
    register(keystroke: string, onPress: () => void, options: ShortcutOptions = {}): void {
      const {
        register = GlobalShortcut.register,
        settleMs = REGISTER_SETTLE_MS,
        schedule: settle = schedule,
      } = options;
      generation += 1;
      const mine = generation;
      cancelTimer?.();
      cancelTimer = null;
      untracked(() => state.set("pending"));
      const cancel = settle(() => {
        if (mine !== generation) return;
        cancelTimer = null;
        state.set("unavailable");
      }, settleMs);
      cancelTimer = cancel;
      const answer = (taken: boolean) => {
        if (mine !== generation) return;
        // Also runs after the timeout fired: the answer is still the truth.
        cancel();
        cancelTimer = null;
        state.set(taken ? "registered" : "unavailable");
      };
      register(keystroke, onPress)
        .then(answer)
        .catch(() => answer(false));
    },
  };
}

const consoleShortcut = createShortcutRegistration();

/** What the system made of the console shortcut (reactive). */
export const shortcutState: Accessor<ShortcutState> = consoleShortcut.state;

/** Registers a shortcut on the console's own registration. */
export function registerShortcut(
  keystroke: string,
  onPress: () => void,
  options: ShortcutOptions = {},
): void {
  consoleShortcut.register(keystroke, onPress, options);
}
