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
 * What the window reports of its frame is read against the requests on
 * record: a frame asked for is the app's own, even when a newer request
 * overtook it. The last settled frame distinguishes an opening report or a
 * move from a resize; any other size is the user's, and the window keeps it
 * from then on. A frame is reported once it settles, so between reports
 * `state()` is where the window was, not where it is.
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
  /** The window's frame as last reported. */
  bounds: Bounds;
  /** Its content area as last reported. */
  contentBounds: Bounds;
  /** The visible work area of the display it is on, or `null` when unknown. */
  area: Bounds | null;
  /** Whether the platform may animate the change. */
  animated: boolean;
  /** Where the user keeps the window's top left, which it returns to once it
   * fits there; the frame's own origin when left out. */
  anchor?: Point;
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

/** What to ask the window for, or `null` when it already is that: the content
 * height, never below the console's least one, clamped to the work area, with
 * the frame keeping its top left unless it would leave that area. */
export function fitRequest(input: FitInput): FitRequest | null {
  const { contentHeight, bounds, contentBounds, area, animated, anchor, target } = input;
  const chromeHeight = Math.max(0, bounds.size.height - contentBounds.size.height);
  let content = Math.max(MIN_CONTENT.height, Math.ceil(contentHeight));
  if (area) {
    // A display shorter than the least content keeps it; the view scrolls.
    content = Math.min(content, Math.max(MIN_CONTENT.height, Math.floor(area.size.height - chromeHeight)));
  }
  const size = { width: bounds.size.width, height: content + chromeHeight };
  let origin = anchor ?? bounds.origin;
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
  let policy: FitPolicy = "auto";
  // The frame the window reported last, null until it showed.
  let settled: Bounds | null = null;
  // Where the user keeps the window's top left: a frame that had to move to
  // fit comes back to it once it fits.
  let anchor: Point | null = null;
  // What was asked for and not reported back yet, oldest first: the frame the
  // window is on its way to, and any a newer request overtook.
  const pending: FitRequest[] = [];
  // Whether a fit has read the window yet: the first that does opens it
  // without motion, whatever it measures.
  let laidOut = false;

  const fit = (animate: boolean) => {
    if (!win || measured === null || policy !== "auto") return;
    const state: WindowState | null = win.state();
    // Not shown yet: the measurement waits for a later pass.
    if (!state) return;
    anchor ??= state.bounds.origin;
    settled ??= state.bounds;
    const request = fitRequest({
      contentHeight: measured,
      bounds: state.bounds,
      contentBounds: state.contentBounds,
      area: state.display?.visibleBounds ?? null,
      animated: !motionReduced(),
      anchor,
      target: pending.at(-1) ?? null,
    });
    const opening = !laidOut;
    laidOut = true;
    if (!request) return;
    const animated = animate && request.animated && !opening;
    pending.push(request);
    win.setBounds({ origin: request.origin, size: request.size, animated });
  };

  // The window is at `bounds`. Where the user has it moves only when the
  // frame arrived somewhere other than its own request, or that place.
  const settle = (expected: Point | null, bounds: Bounds) => {
    if (!anchor || !expected || expected.x !== bounds.origin.x || expected.y !== bounds.origin.y) {
      anchor = bounds.origin;
    }
    settled = bounds;
  };

  const attach = (next: WindowRef | null) => {
    if (next === win) return;
    for (const off of offs) off();
    offs = [];
    win = next;
    policy = "auto";
    settled = null;
    anchor = null;
    pending.length = 0;
    measured = null;
    laidOut = false;
    if (!next) return;
    offs.push(
      next.on("boundsChange", ({ bounds }) => {
        // A frame asked for settles, even one a newer request overtook: the
        // window still passes through it.
        const passed = pending.findIndex((asked) => sameSize(asked.size, bounds.size));
        if (passed !== -1) {
          settle(pending[passed].origin, bounds);
          pending.splice(0, passed + 1);
          return;
        }
        // The window's own opening report, whichever side of the first
        // measurement it lands on.
        if (!settled) {
          settle(null, bounds);
          return;
        }
        // Unchanged in size: a move, or the frame it already had.
        if (sameSize(settled.size, bounds.size)) {
          settle(anchor, bounds);
          return;
        }
        // A different size that was not requested is the user's; do not
        // treat heights between two targets as animation, because a person
        // can resize during the same transition.
        policy = "manual";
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
