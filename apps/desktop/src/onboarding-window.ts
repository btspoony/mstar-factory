/** The Hub window's content policy: first-run onboarding opens as a centered
 * compact window, the console opens directly at its working size, and a
 * verified setup completion expands from onboarding to the console with motion
 * unless reduced motion is requested.
 *
 * The window's frame is what `setBounds` moves, its content is what the
 * platform reports, and the two differ by the system's title bar: the
 * difference is read from `state()` each time rather than assumed.
 *
 * What the window reports of its frame is read against the requests on
 * record: a frame asked for is the app's own, even when a newer request
 * overtook it. Any other size is the user's, and the window keeps it until the
 * next phase change. A frame is reported once it settles, so between reports
 * `state()` is where the window was, not where it is.
 *
 * Activation follows the app (`lifecycle()`), not a window: a press on the Pet
 * or another window of this app never reads as a return, and only a real switch
 * to another app leaves.
 */
import { lifecycle, reduceMotion, type Bounds, type Point, type Size } from "nsh";
import { Application, type WindowRef, type WindowState } from "nsh/desktop";

/** The least content the window keeps (points), as the console's `minSize`
 * gives it. */
export const MIN_CONTENT = { width: 720, height: 560 } as const;

/** The compact centered content of first-run onboarding. */
export const ONBOARDING_CONTENT = { width: 800, height: 560 } as const;

/** The working content of the console after setup. */
export const CONSOLE_CONTENT = { width: 1360, height: 860 } as const;

/** Whether the window shows first-run onboarding or the console. */
export type WindowPhase = "onboarding" | "console";

/** Whether the window still follows its phase, or keeps the user's size. */
type FitPolicy = "auto" | "manual";

/** What the close button does: quit while setup runs (the Pet goes with the
 * app), hide the Hub once it finished. */
type CloseDisposition = "quit" | "hide";

/** Whether the app is in the foreground, visible without it, or away. */
export type AppLifecycle = "active" | "inactive" | "background";

interface FitInput {
  /** The phase whose content size the window should take. */
  phase: WindowPhase;
  /** The window's frame as last reported. */
  bounds: Bounds;
  /** Its content area as last reported. */
  contentBounds: Bounds;
  /** The visible work area of the display it is on, or `null` when unknown. */
  area: Bounds | null;
  /** Whether the platform may animate the change. */
  animated: boolean;
  /** The frame asked for that the window has not reported back yet, if any. */
  target: { origin: Point; size: Size } | null;
}

/** A window frame to ask for. */
export interface FitRequest {
  origin: Point;
  size: Size;
  animated: boolean;
}

const sameSize = (a: Size, b: Size) => Math.abs(a.width - b.width) < 1 && Math.abs(a.height - b.height) < 1;

/** What to ask the window for, or `null` when it already is that: the phase's
 * content size, never below the console's least one, clamped to the work area
 * and centered in it. */
export function fitRequest(input: FitInput): FitRequest | null {
  const { phase, bounds, contentBounds, area, animated, target } = input;
  const chromeWidth = Math.max(0, bounds.size.width - contentBounds.size.width);
  const chromeHeight = Math.max(0, bounds.size.height - contentBounds.size.height);
  const desired: Size = phase === "onboarding" ? ONBOARDING_CONTENT : CONSOLE_CONTENT;
  let width = desired.width;
  let height = desired.height;
  if (area) {
    width = Math.min(width, Math.max(MIN_CONTENT.width, Math.floor(area.size.width - chromeWidth)));
    height = Math.min(height, Math.max(MIN_CONTENT.height, Math.floor(area.size.height - chromeHeight)));
  }
  const size = { width: width + chromeWidth, height: height + chromeHeight };
  let origin = bounds.origin;
  if (area) {
    // A display smaller than the least content keeps the top left at the area's start.
    const inside = (value: number, start: number, extent: number, length: number) => {
      const most = start + extent - length;
      return most < start ? start : Math.min(Math.max(value, start), most);
    };
    origin = {
      x: inside(area.origin.x + Math.floor((area.size.width - size.width) / 2), area.origin.x, area.size.width, size.width),
      y: inside(area.origin.y + Math.floor((area.size.height - size.height) / 2), area.origin.y, area.size.height, size.height),
    };
  }
  // On its way to the frame it was asked for, that is where the window is
  // going; asked nothing, it is where it was reported.
  const current = target ?? bounds;
  if (sameSize(current.size, size) && current.origin.x === origin.x && current.origin.y === origin.y) return null;
  return { origin, size, animated };
}

/** Closing while setup runs quits; after it the Hub only hides. */
export function closeDisposition(setupComplete: boolean): CloseDisposition {
  return setupComplete ? "hide" : "quit";
}

interface AppActivationOptions {
  /** The app's lifecycle state (reactive; `lifecycle()` by default). */
  lifecycle?: () => AppLifecycle;
  /** A real switch of the app: `true` back in the foreground, `false` away. */
  onEdge: (active: boolean) => void;
}

/** Turns the app's foreground state into leave/return edges: call `follow()`
 * inside an effect, so each real switch is read once and the first reading
 * (the mount) is not a return. Moving between "inactive" and "background" is
 * still one leave, not a return. */
export function createAppActivation(options: AppActivationOptions) {
  const { lifecycle: read = lifecycle, onEdge } = options;
  let last: boolean | null = null;
  return {
    follow() {
      const active = read() === "active";
      if (last === null) {
        last = active;
        return;
      }
      if (active === last) return;
      last = active;
      onEdge(active);
    },
  };
}

interface OnboardingWindowOptions {
  /** Ends the app: closing the Hub while setup runs. */
  quit?: () => void;
  /** Hides the Hub: closing it once setup finished. */
  hide: () => void;
  /** Whether the system asks for less motion (reactive). */
  motionReduced?: () => boolean;
  /** Delay between show-state polls when the host gives no opening report (ms). */
  showRetryDelayMs?: number;
}

interface OnboardingWindow {
  /** Binds the window the view renders in (`<Window ref>`); a different one
   * is a new opening, the same one changes nothing. */
  attach(win: WindowRef | null): void;
  /** Moves the window to its phase size; `animate` gates motion for transitions
   * between phases, while reduced motion always applies immediately. */
  setPhase(phase: WindowPhase, animate?: boolean): void;
  /** Handles the close press: quits during setup, hides after it. */
  close(setupComplete: boolean): CloseDisposition;
  /** Whether the window still follows its phase. */
  policy(): FitPolicy;
  /** Stops listening to the window. */
  dispose(): void;
}

/** The window adapter of the onboarding console. */
export function createOnboardingWindow(options: OnboardingWindowOptions): OnboardingWindow {
  const { quit = () => Application.quit(), hide, motionReduced = reduceMotion, showRetryDelayMs = 16 } = options;
  let win: WindowRef | null = null;
  let offs: (() => void)[] = [];
  // Null until the app knows whether saved preferences enter the console or onboarding.
  let phase: WindowPhase | null = null;
  let policy: FitPolicy = "auto";
  // The frame the window reported last, null until it showed.
  let settled: Bounds | null = null;
  // What was asked for and not reported back yet, oldest first: the frame the
  // window is on its way to, and any a newer request overtook.
  const pending: FitRequest[] = [];
  let showRetry: ReturnType<typeof setTimeout> | null = null;
  let showRetries = 0;

  const clearShowRetry = () => {
    if (showRetry !== null) {
      clearTimeout(showRetry);
      showRetry = null;
    }
  };

  const fit = (animate: boolean) => {
    if (!win || policy !== "auto" || phase === null) return;
    const state: WindowState | null = win.state();
    // Not shown yet: wait for the opening report, or poll briefly in case the
    // host shows the window without emitting one.
    if (!state) {
      if (showRetry === null && showRetries < 60) {
        showRetries += 1;
        showRetry = setTimeout(() => {
          showRetry = null;
          fit(animate);
        }, showRetryDelayMs);
      }
      return;
    }
    showRetries = 0;
    clearShowRetry();
    settled ??= state.bounds;
    const request = fitRequest({
      phase,
      bounds: state.bounds,
      contentBounds: state.contentBounds,
      area: state.display?.visibleBounds ?? null,
      animated: !motionReduced(),
      target: pending.at(-1) ?? null,
    });
    if (!request) return;
    const animated = animate && request.animated;
    pending.push(request);
    win.setBounds({ origin: request.origin, size: request.size, animated });
  };

  const attach = (next: WindowRef | null) => {
    if (next === win) return;
    for (const off of offs) off();
    offs = [];
    win = next;
    policy = "auto";
    settled = null;
    pending.length = 0;
    showRetries = 0;
    clearShowRetry();
    if (!next) return;
    offs.push(
      next.on("boundsChange", ({ bounds }) => {
        // A frame asked for settles, even one a newer request overtook: the
        // window still passes through it.
        const passed = pending.findIndex((asked) => sameSize(asked.size, bounds.size));
        if (passed !== -1) {
          settled = bounds;
          pending.splice(0, passed + 1);
          return;
        }
        // The window's own opening report, whichever side of a phase change it lands on.
        if (!settled) {
          settled = bounds;
          if (pending.length === 0) fit(false);
          return;
        }
        // Unchanged in size: a move, or the frame it already had.
        if (sameSize(settled.size, bounds.size)) {
          settled = bounds;
          return;
        }
        // A different size that was not requested is the user's; keep it until
        // the next phase change.
        policy = "manual";
      }),
      next.on("displayChange", () => fit(true)),
    );
    fit(false);
  };

  return {
    attach,
    setPhase(next: WindowPhase, animate = true) {
      if (next === phase) return;
      phase = next;
      // A phase change is the app's own transition: it wins over a manual size.
      policy = "auto";
      showRetries = 0;
      clearShowRetry();
      fit(animate);
    },
    close(setupComplete: boolean): CloseDisposition {
      const disposition = closeDisposition(setupComplete);
      if (disposition === "quit") quit();
      else hide();
      return disposition;
    },
    policy: () => policy,
    dispose() {
      clearShowRetry();
      for (const off of offs) off();
      offs = [];
      win = null;
    },
  };
}
