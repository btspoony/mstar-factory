/** The Hub window's content policy: it grows and shrinks with what the journey
 * actually lays out, keeps whatever size the user chose, stays inside the work
 * area of its own display, and turns the app's foreground state into the
 * leave/return edges the journey needs.
 *
 * The view measures its own content (`onLayout` on an auto-height column inside
 * the Scroll) and passes the height here; nothing is sized per scene.
 *
 * The window's frame is what `setBounds` moves, its content is what the layout
 * measures, and the two differ by the system's title bar: the difference is
 * read from `state()` each time rather than assumed.
 *
 * Activation follows the app (`lifecycle()`), not a window: a press on the Pet
 * or another window of this app never reads as a return, and only a real switch
 * to another app leaves.
 *
 * Copying an install command is not offered by this module: `nsh/clipboard`
 * rejects with `ERR_ACCESS_DENIED` unless nsh.json declares
 * `"clipboard": true`, and the capabilities are not this plan's to widen. The
 * safe route is the `selectable` text the system's own Cmd+C copies.
 */
import { lifecycle, reduceMotion, type Bounds, type Point, type Size } from "nsh";
import { Application, type WindowRef, type WindowState } from "nsh/desktop";

/** The least content an onboarding window keeps (points), as the console's
 * `minSize` gives it. */
export const MIN_CONTENT = { width: 720, height: 560 } as const;

/** Whether the window follows its content, or keeps the user's size. */
export type FitPolicy = "auto" | "manual";

/** What the close button does: quit while setup runs (the Pet goes with the
 * app), hide the Hub once it finished. */
export type CloseDisposition = "quit" | "hide";

/** Whether the app is in the foreground, visible without it, or away. */
export type AppLifecycle = "active" | "inactive" | "background";

export interface FitInput {
  /** The content root's laid-out height, in points. */
  contentHeight: number;
  /** The window's frame now. */
  bounds: Bounds;
  /** Its content area now. */
  contentBounds: Bounds;
  /** The visible work area of the display it is on, or `null` when unknown. */
  area: Bounds | null;
  /** Whether the platform may animate the change. */
  animated: boolean;
  /** What the app asked for last, if anything. */
  target: { origin: Point; size: Size } | null;
}

/** A window frame to ask for. */
export interface FitRequest {
  origin: Point;
  size: Size;
  animated: boolean;
}

const sameSize = (a: Size, b: Size) => Math.abs(a.width - b.width) < 1 && Math.abs(a.height - b.height) < 1;

/** What to ask the window for, or `null` when it already is that: the content
 * height, never below the console's least one, clamped to the work area, with
 * the frame keeping its top left unless it would leave that area. */
export function fitRequest(input: FitInput): FitRequest | null {
  const { contentHeight, bounds, contentBounds, area, animated, target } = input;
  const chromeHeight = Math.max(0, bounds.size.height - contentBounds.size.height);
  let content = Math.max(MIN_CONTENT.height, Math.ceil(contentHeight));
  if (area) {
    // A display shorter than the least content keeps it; the view scrolls.
    content = Math.min(content, Math.max(MIN_CONTENT.height, Math.floor(area.size.height - chromeHeight)));
  }
  const size = { width: bounds.size.width, height: content + chromeHeight };
  let origin = bounds.origin;
  if (area) {
    // It moves only to stay inside its own display's work area: never to
    // another display, never to the front.
    const inside = (value: number, start: number, extent: number, length: number) => {
      const most = start + extent - length;
      return most < start ? start : Math.min(Math.max(value, start), most);
    };
    origin = {
      x: inside(origin.x, area.origin.x, area.size.width, size.width),
      y: inside(origin.y, area.origin.y, area.size.height, size.height),
    };
  }
  if (target && sameSize(target.size, size) && target.origin.x === origin.x && target.origin.y === origin.y) {
    return null;
  }
  if (sameSize(bounds.size, size) && bounds.origin.x === origin.x && bounds.origin.y === origin.y) return null;
  return { origin, size, animated };
}

/** Closing while setup runs quits; after it the Hub only hides. */
export function closeDisposition(setupComplete: boolean): CloseDisposition {
  return setupComplete ? "hide" : "quit";
}

export interface AppActivationOptions {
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

export interface OnboardingWindowOptions {
  /** Ends the app: closing the Hub while setup runs. */
  quit?: () => void;
  /** Hides the Hub: closing it once setup finished. */
  hide: () => void;
  /** Whether the system asks for less motion (reactive). */
  motionReduced?: () => boolean;
}

export interface OnboardingWindow {
  /** Binds the window the view renders in (`<Window ref>`); a different one
   * is a new opening, the same one changes nothing. */
  attach(win: WindowRef | null): void;
  /** The content root's laid-out height, in points. */
  measureContent(height: number): void;
  /** Handles the close press: quits during setup, hides after it. */
  close(setupComplete: boolean): CloseDisposition;
  /** Whether the window still follows its content. */
  policy(): FitPolicy;
  /** Stops listening to the window. */
  dispose(): void;
}

/** The window adapter of the onboarding console. */
export function createOnboardingWindow(options: OnboardingWindowOptions): OnboardingWindow {
  const { quit = () => Application.quit(), hide, motionReduced = reduceMotion } = options;
  let win: WindowRef | null = null;
  let offs: (() => void)[] = [];
  let measured: number | null = null;
  let target: FitRequest | null = null;
  let policy: FitPolicy = "auto";
  // The frame the window opened at: a size it reports that equals this one is
  // the opening, not a resize by the user.
  let opened: Size | null = null;
  // Whether this binding has had its first measured layout: that pass lands
  // without motion, whatever it measures.
  let laidOut = false;

  const fit = (animate: boolean) => {
    if (!win || measured === null || policy !== "auto") return;
    const state: WindowState | null = win.state();
    if (!state) return;
    opened ??= state.bounds.size;
    const request = fitRequest({
      contentHeight: measured,
      bounds: state.bounds,
      contentBounds: state.contentBounds,
      area: state.display?.visibleBounds ?? null,
      animated: !motionReduced(),
      target,
    });
    if (!request) return;
    const animated = animate && request.animated;
    target = request;
    win.setBounds({ origin: request.origin, size: request.size, animated });
  };

  const attach = (next: WindowRef | null) => {
    if (next === win) return;
    for (const off of offs) off();
    offs = [];
    win = next;
    target = null;
    policy = "auto";
    opened = null;
    measured = null;
    laidOut = false;
    if (!next) return;
    offs.push(
      next.on("boundsChange", ({ bounds }) => {
        // Our own request comes back as it settles.
        if (target && sameSize(target.size, bounds.size)) return;
        // The window's own opening report, whichever side of the first
        // measurement it lands on.
        if (opened === null) {
          opened = bounds.size;
          return;
        }
        if (sameSize(opened, bounds.size)) return;
        // Anything else is the user, whose size the window keeps from then on.
        policy = "manual";
        fit(true);
      }),
      next.on("displayChange", () => fit(true)),
    );
    fit(true);
  };

  return {
    attach,
    measureContent(height: number) {
      // A hidden or not yet laid out view reports nothing usable.
      if (!Number.isFinite(height) || height <= 0) return;
      const opening = !laidOut;
      laidOut = true;
      measured = height;
      fit(!opening);
    },
    close(setupComplete: boolean): CloseDisposition {
      const disposition = closeDisposition(setupComplete);
      if (disposition === "quit") quit();
      else hide();
      return disposition;
    },
    policy: () => policy,
    dispose() {
      for (const off of offs) off();
      offs = [];
      win = null;
    },
  };
}
