import { effect, signal } from "nsh";
import { expect, test } from "nsh/test";
import type { Bounds, Point, Size } from "nsh";
import type { Display, WindowRef, WindowState } from "nsh/desktop";
import {
  CONSOLE_CONTENT,
  MIN_CONTENT,
  ONBOARDING_CONTENT,
  closeDisposition,
  createAppActivation,
  createOnboardingWindow,
  fitRequest,
  type AppLifecycle,
} from "./onboarding-window";

// The frame's title bar is 28 points tall.
const CHROME = 28;
const AREA: Bounds = { origin: { x: 0, y: 0 }, size: { width: 1440, height: 900 } };

function display(area: Bounds): Display {
  return {
    id: "1",
    bounds: area,
    visibleBounds: area,
    primary: true,
    name: "Test",
    scaleFactor: 2,
    cutouts: [],
  };
}

interface Fake {
  readonly ref: WindowRef;
  readonly calls: { origin: Point; size: Size; animated?: boolean }[];
  state: WindowState;
  emit(type: "boundsChange" | "displayChange", event: unknown): void;
  resize(size: Size, origin?: Point): void;
  /** Lets the window report itself: `state()` is null until it does. */
  show(): void;
}

/** A window that reports and applies bounds as the platform does: its content
 * is the frame less the title bar. It shows on `show()`, or at once when
 * `shown` is true. */
function fakeWindow(content: Size, area: Bounds = AREA, chrome = CHROME, shown = true): Fake {
  const listeners = new Map<string, (event: unknown) => void>();
  let showing = shown;
  const calls: { origin: Point; size: Size; animated?: boolean }[] = [];
  const state: WindowState = {
    mode: "normal",
    minimized: false,
    visible: true,
    focused: true,
    bounds: { origin: { x: 10, y: 20 }, size: { width: content.width, height: content.height + chrome } },
    contentBounds: { origin: { x: 10, y: 20 + chrome }, size: { ...content } },
    placement: { mode: "normal", bounds: { origin: { x: 0, y: 0 }, size: { ...content } } },
    display: display(area),
    scaleFactor: 2,
  };
  const ref = {
    id: "console",
    main: false,
    parent: null,
    state: () => (showing ? state : null),
    setBounds: (bounds: { origin: Point; size: Size; animated?: boolean }) => {
      calls.push(bounds);
      const size = { ...state.bounds.size, ...bounds.size };
      const origin = { ...state.bounds.origin, ...bounds.origin };
      state.bounds = { origin, size };
      state.contentBounds = { origin: { x: origin.x, y: origin.y + chrome }, size: { width: size.width, height: size.height - chrome } };
    },
    on: (type: string, listener: (event: never) => void) => {
      listeners.set(type, listener as (event: unknown) => void);
      return () => listeners.delete(type);
    },
  } as unknown as WindowRef;
  return {
    ref,
    calls,
    state,
    emit(type, event) {
      listeners.get(type)?.(event);
    },
    resize(size, origin = state.bounds.origin) {
      this.state.bounds = { origin, size };
      this.state.contentBounds = {
        origin: { x: origin.x, y: origin.y + chrome },
        size: { width: size.width, height: size.height - chrome },
      };
    },
    show() {
      showing = true;
    },
  };
}

function adapter(motionReduced = false, showRetryDelayMs = 16) {
  let quit = 0;
  let hide = 0;
  return {
    window: createOnboardingWindow({
      quit: () => {
        quit += 1;
      },
      hide: () => {
        hide += 1;
      },
      motionReduced: () => motionReduced,
      showRetryDelayMs,
    }),
    quits: () => quit,
    hides: () => hide,
  };
}

// --- fitRequest ------------------------------------------------------------------------

test("centers onboarding at 800x560 and the console at 1360x860 in the work area", () => {
  const frame = fakeWindow({ width: 1360, height: 860 });
  expect(
    fitRequest({
      phase: "onboarding",
      bounds: frame.state.bounds,
      contentBounds: frame.state.contentBounds,
      area: AREA,
      animated: false,
      target: null,
    }),
  ).toEqual({
    origin: { x: (AREA.size.width - ONBOARDING_CONTENT.width) / 2, y: (AREA.size.height - ONBOARDING_CONTENT.height - CHROME) / 2 },
    size: { width: ONBOARDING_CONTENT.width, height: ONBOARDING_CONTENT.height + CHROME },
    animated: false,
  });

  const consoleBounds = { origin: { x: 40, y: 6 }, size: { width: 1360, height: 888 } };
  expect(
    fitRequest({
      phase: "console",
      bounds: consoleBounds,
      contentBounds: { origin: { x: 40, y: 34 }, size: { width: CONSOLE_CONTENT.width, height: CONSOLE_CONTENT.height } },
      area: AREA,
      animated: true,
      target: null,
    }),
  ).toBeNull();

  const onboardingBounds = { origin: { x: 320, y: 156 }, size: { width: 800, height: 588 } };
  expect(
    fitRequest({
      phase: "onboarding",
      bounds: onboardingBounds,
      contentBounds: { origin: { x: 320, y: 184 }, size: { width: ONBOARDING_CONTENT.width, height: 560 } },
      area: AREA,
      animated: true,
      target: { origin: onboardingBounds.origin, size: onboardingBounds.size },
    }),
  ).toBeNull();
});

test("clamps the phase frame to a smaller work area and centers it there", () => {
  const short: Bounds = { origin: { x: 0, y: 25 }, size: { width: 1280, height: 640 } };
  const fake = fakeWindow({ width: 800, height: 560 }, short);
  const request = fitRequest({
    phase: "console",
    bounds: fake.state.bounds,
    contentBounds: fake.state.contentBounds,
    area: short,
    animated: true,
    target: null,
  });
  expect(request).toEqual({
    origin: { x: 0, y: 25 },
    size: { width: 1280, height: 640 },
    animated: true,
  });
});

test("a display below the least content keeps 720x560 and stays at the area's top", () => {
  const tiny: Bounds = { origin: { x: 0, y: 0 }, size: { width: 1024, height: 500 } };
  const fake = fakeWindow({ width: 800, height: 560 }, tiny);
  const request = fitRequest({
    phase: "console",
    bounds: fake.state.bounds,
    contentBounds: fake.state.contentBounds,
    area: tiny,
    animated: false,
    target: null,
  });
  expect(request).toEqual({
    origin: { x: 0, y: 0 },
    size: { width: 1024, height: MIN_CONTENT.height + CHROME },
    animated: false,
  });
});

// --- the window adapter ----------------------------------------------------------------

test("opens centered at the compact onboarding frame without motion", () => {
  const fake = fakeWindow({ width: 1360, height: 860 });
  const { window } = adapter();
  window.attach(fake.ref);
  // The host opens at the console default until saved preferences decide the phase.
  expect(fake.calls).toHaveLength(0);
  window.setPhase("onboarding", false);
  expect(fake.calls).toEqual([
    { origin: { x: 320, y: 156 }, size: { width: 800, height: 588 }, animated: false },
  ]);
  expect(window.policy()).toBe("auto");
  window.setPhase("onboarding", true);
  expect(fake.calls).toHaveLength(1);
  window.dispose();
});

test("verified setup completion expands smoothly to the 1360x860 console frame", () => {
  const fake = fakeWindow({ width: 1360, height: 860 });
  const { window } = adapter();
  window.attach(fake.ref);
  window.setPhase("onboarding", false);
  window.setPhase("console", true);
  expect(fake.calls).toEqual([
    { origin: { x: 320, y: 156 }, size: { width: 800, height: 588 }, animated: false },
    { origin: { x: 40, y: 6 }, size: { width: 1360, height: 888 }, animated: true },
  ]);
  window.setPhase("console", true);
  expect(fake.calls).toHaveLength(2);
  window.dispose();
});

test("reduced motion expands the console frame immediately", () => {
  const fake = fakeWindow({ width: 1360, height: 860 });
  const still = adapter(true).window;
  still.attach(fake.ref);
  still.setPhase("onboarding", false);
  still.setPhase("console", true);
  expect(fake.calls.map((call) => call.animated)).toEqual([false, false]);
  still.dispose();
});

test("a saved console preference opens directly at 1360x860 without motion", () => {
  const fake = fakeWindow({ width: 1360, height: 860 });
  const { window } = adapter();
  window.attach(fake.ref);
  window.setPhase("console", false);
  expect(fake.calls).toEqual([
    { origin: { x: 40, y: 6 }, size: { width: 1360, height: 888 }, animated: false },
  ]);
  window.dispose();
});

test("a phase requested before the window shows applies on the opening report", () => {
  const fake = fakeWindow({ width: 800, height: 560 }, AREA, CHROME, false);
  const { window } = adapter();
  window.attach(fake.ref);
  window.setPhase("console", false);
  expect(fake.calls).toHaveLength(0);

  fake.show();
  fake.emit("boundsChange", { bounds: fake.state.bounds });
  expect(fake.calls).toEqual([
    { origin: { x: 40, y: 6 }, size: { width: 1360, height: 888 }, animated: false },
  ]);
  expect(window.policy()).toBe("auto");
  window.dispose();
});

test("a window shown without an opening bounds report still takes the phase frame", async () => {
  const fake = fakeWindow({ width: 1360, height: 860 }, AREA, CHROME, false);
  const { window } = adapter(false, 0);
  window.attach(fake.ref);
  window.setPhase("onboarding", false);
  expect(fake.calls).toHaveLength(0);

  fake.show();
  // The adapter polls with a real platform timer when no opening report arrives.
  const deadline = Date.now() + 1000;
  while (fake.calls.length === 0 && Date.now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
  }
  expect(fake.calls).toEqual([
    { origin: { x: 320, y: 156 }, size: { width: 800, height: 588 }, animated: false },
  ]);
  window.dispose();
});

test("dispose clears a pending show-state poll", async () => {
  const fake = fakeWindow({ width: 1360, height: 860 }, AREA, CHROME, false);
  const { window } = adapter(false, 0);
  window.attach(fake.ref);
  window.setPhase("onboarding", false);
  window.dispose();
  fake.show();
  await new Promise<void>((resolve) => setTimeout(resolve, 20));
  expect(fake.calls).toHaveLength(0);
});

test("superseded target receipts keep auto-fit through the expansion", () => {
  const fake = fakeWindow({ width: 1360, height: 860 });
  const { window } = adapter();
  window.attach(fake.ref);
  window.setPhase("onboarding", false);
  window.setPhase("console", true);

  // The compact onboarding receipt arrives first, then the console frame.
  fake.resize({ width: 800, height: 588 }, { x: 320, y: 156 });
  fake.emit("boundsChange", { bounds: fake.state.bounds });
  expect(window.policy()).toBe("auto");
  fake.resize({ width: 1360, height: 888 }, { x: 40, y: 6 });
  fake.emit("boundsChange", { bounds: fake.state.bounds });
  expect(window.policy()).toBe("auto");
  window.dispose();
});

test("a user resize keeps the user's size until the next phase change", () => {
  const fake = fakeWindow({ width: 1360, height: 860 });
  const { window } = adapter();
  window.attach(fake.ref);
  window.setPhase("onboarding", false);
  fake.resize({ width: 800, height: 588 }, { x: 320, y: 156 });
  fake.emit("boundsChange", { bounds: fake.state.bounds });

  fake.resize({ width: 900, height: 650 }, { x: 300, y: 150 });
  fake.emit("boundsChange", { bounds: fake.state.bounds });
  expect(window.policy()).toBe("manual");

  window.setPhase("console", true);
  expect(window.policy()).toBe("auto");
  expect(fake.calls.at(-1)).toEqual({
    origin: { x: 40, y: 6 },
    size: { width: 1360, height: 888 },
    animated: true,
  });
  window.dispose();
});

test("the opening report is never a user resize", () => {
  const fake = fakeWindow({ width: 1360, height: 860 }, AREA, CHROME, false);
  const { window } = adapter();
  window.attach(fake.ref);
  window.setPhase("onboarding", false);
  expect(fake.calls).toHaveLength(0);
  fake.show();
  fake.emit("boundsChange", { bounds: fake.state.bounds });
  expect(window.policy()).toBe("auto");
  expect(fake.calls).toEqual([
    { origin: { x: 320, y: 156 }, size: { width: 800, height: 588 }, animated: false },
  ]);
  window.dispose();
});

test("moving to another display refits to its work area", () => {
  const fake = fakeWindow({ width: 1360, height: 860 });
  const { window } = adapter();
  window.attach(fake.ref);
  window.setPhase("console", false);
  fake.state.display = display({ origin: { x: 0, y: 0 }, size: { width: 1280, height: 620 } });
  fake.emit("displayChange", { display: fake.state.display });
  expect(fake.calls.at(-1)?.size).toEqual({ width: 1280, height: 620 });
  expect(window.policy()).toBe("auto");
  window.dispose();
});

test("quits while setup runs and hides once it finished", () => {
  expect(closeDisposition(false)).toBe("quit");
  expect(closeDisposition(true)).toBe("hide");
  const { window, quits, hides } = adapter();
  expect(window.close(false)).toBe("quit");
  expect(quits()).toBe(1);
  expect(hides()).toBe(0);
  expect(window.close(true)).toBe("hide");
  expect(quits()).toBe(1);
  expect(hides()).toBe(1);
});

test("dispose stops listening to the window", () => {
  const fake = fakeWindow({ width: 1360, height: 860 });
  const { window } = adapter();
  window.attach(fake.ref);
  window.setPhase("onboarding", false);
  window.dispose();
  window.setPhase("console", true);
  fake.resize({ width: 900, height: 700 });
  fake.emit("boundsChange", { bounds: fake.state.bounds });
  expect(fake.calls).toHaveLength(1);
  expect(window.policy()).toBe("auto");
});

// --- app activation --------------------------------------------------------------------

test("delivers one leave across inactive and background and a return only on active", () => {
  let state: AppLifecycle = "active";
  const edges: boolean[] = [];
  const activation = createAppActivation({ lifecycle: () => state, onEdge: (active) => edges.push(active) });
  activation.follow();
  expect(edges).toEqual([]);
  state = "inactive";
  activation.follow();
  // A press on the Pet, or any redraw, reads the same state: no edge.
  activation.follow();
  state = "background";
  activation.follow();
  expect(edges).toEqual([false]);
  state = "active";
  activation.follow();
  activation.follow();
  expect(edges).toEqual([false, true]);
});

test("follows the reactive lifecycle inside an effect", () => {
  const state = signal<AppLifecycle>("active");
  const edges: boolean[] = [];
  const activation = createAppActivation({ lifecycle: state, onEdge: (active) => edges.push(active) });
  effect(() => {
    activation.follow();
  });
  expect(edges).toEqual([]);
  state.set("inactive");
  expect(edges).toEqual([false]);
  state.set("active");
  expect(edges).toEqual([false, true]);
  state.set("active");
  expect(edges).toEqual([false, true]);
});
