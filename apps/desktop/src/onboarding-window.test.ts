import { effect, signal } from "nsh";
import { expect, test } from "nsh/test";
import type { Bounds, Point, Size } from "nsh";
import type { Display, WindowRef, WindowState } from "nsh/desktop";
import {
  MIN_CONTENT,
  closeDisposition,
  createAppActivation,
  createOnboardingWindow,
  fitRequest,
  type AppLifecycle,
} from "./onboarding-window";

// The console's frame at 720 × 560 content: the system title bar is 28 points.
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

function adapter() {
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
    }),
    quits: () => quit,
    hides: () => hide,
  };
}

// --- fitRequest ------------------------------------------------------------------------

test("keeps the frame when the content already fits it", () => {
  const fake = fakeWindow({ width: 720, height: MIN_CONTENT.height });
  expect(
    fitRequest({
      contentHeight: MIN_CONTENT.height,
      bounds: fake.state.bounds,
      contentBounds: fake.state.contentBounds,
      area: AREA,
      animated: true,
      target: null,
    }),
  ).toBeNull();
});

test("expands and contracts to the measured content, keeping the top left", () => {
  const fake = fakeWindow({ width: 720, height: MIN_CONTENT.height });
  const request = fitRequest({
    contentHeight: 612.4,
    bounds: fake.state.bounds,
    contentBounds: fake.state.contentBounds,
    area: AREA,
    animated: true,
    target: null,
  });
  expect(request).toEqual({
    origin: { x: 10, y: 20 },
    size: { width: 720, height: 613 + CHROME },
    animated: true,
  });
  const smaller = fitRequest({
    contentHeight: 500,
    bounds: { origin: { x: 10, y: 20 }, size: { width: 720, height: 613 + CHROME } },
    contentBounds: { origin: { x: 10, y: 20 + CHROME }, size: { width: 720, height: 613 } },
    area: AREA,
    animated: false,
    target: null,
  });
  expect(smaller).toEqual({
    origin: { x: 10, y: 20 },
    size: { width: 720, height: MIN_CONTENT.height + CHROME },
    animated: false,
  });
});

test("does not ask again while the target stands", () => {
  const fake = fakeWindow({ width: 720, height: 640 });
  expect(
    fitRequest({
      contentHeight: 640,
      bounds: fake.state.bounds,
      contentBounds: fake.state.contentBounds,
      area: AREA,
      animated: true,
      target: { origin: fake.state.bounds.origin, size: fake.state.bounds.size },
    }),
  ).toBeNull();
});

test("clamps to the visible work area and moves only what does not fit", () => {
  const short: Bounds = { origin: { x: 0, y: 25 }, size: { width: 1280, height: 640 } };
  const fake = fakeWindow({ width: 720, height: MIN_CONTENT.height }, short);
  const request = fitRequest({
    contentHeight: 900,
    bounds: fake.state.bounds,
    contentBounds: fake.state.contentBounds,
    area: short,
    animated: true,
    target: null,
  });
  expect(request).toEqual({
    origin: { x: 10, y: 25 },
    size: { width: 720, height: 640 },
    animated: true,
  });
});

test("a display below the least content keeps 560 and stays at the area's top", () => {
  const tiny: Bounds = { origin: { x: 0, y: 0 }, size: { width: 1024, height: 500 } };
  const fake = fakeWindow({ width: 720, height: MIN_CONTENT.height }, tiny);
  const request = fitRequest({
    contentHeight: 900,
    bounds: { origin: { x: 100, y: 200 }, size: { width: 720, height: 588 } },
    contentBounds: fake.state.contentBounds,
    area: tiny,
    animated: false,
    target: null,
  });
  expect(request).toEqual({
    origin: { x: 100, y: 0 },
    size: { width: 720, height: MIN_CONTENT.height + CHROME },
    animated: false,
  });
});

// --- the window adapter ----------------------------------------------------------------

test("opens without motion, then grows and shrinks in place with motion", () => {
  const fake = fakeWindow({ width: 720, height: MIN_CONTENT.height });
  const { window } = adapter();
  window.attach(fake.ref);
  window.measureContent(640);
  expect(fake.calls).toHaveLength(1);
  expect(fake.calls[0]).toEqual({ origin: { x: 10, y: 20 }, size: { width: 720, height: 668 }, animated: false });
  window.measureContent(560);
  expect(fake.calls[1]).toEqual({ origin: { x: 10, y: 20 }, size: { width: 720, height: 588 }, animated: true });
  window.dispose();
});

test("an identical opening measurement asks for nothing, and the first expansion still animates", () => {
  const fake = fakeWindow({ width: 720, height: MIN_CONTENT.height });
  const { window } = adapter();
  window.attach(fake.ref);
  // The compact design fits the default window: the opening pass asks for nothing.
  window.measureContent(MIN_CONTENT.height);
  expect(fake.calls).toHaveLength(0);
  // The first change after that pass is a normal, animated expansion.
  window.measureContent(640);
  expect(fake.calls).toEqual([{ origin: { x: 10, y: 20 }, size: { width: 720, height: 668 }, animated: true }]);
  window.dispose();
});

test("that first expansion is immediate under reduced motion", () => {
  const fake = fakeWindow({ width: 720, height: MIN_CONTENT.height });
  const still = createOnboardingWindow({ hide: () => {}, motionReduced: () => true });
  still.attach(fake.ref);
  still.measureContent(MIN_CONTENT.height);
  still.measureContent(640);
  expect(fake.calls.map((call) => call.animated)).toEqual([false]);
  still.dispose();
});

test("reduced motion makes every frame change immediate", () => {
  const fake = fakeWindow({ width: 720, height: MIN_CONTENT.height });
  const still = createOnboardingWindow({ hide: () => {}, motionReduced: () => true });
  still.attach(fake.ref);
  still.measureContent(640);
  still.measureContent(560);
  expect(fake.calls.map((call) => call.animated)).toEqual([false, false]);
  still.dispose();
});

test("a measurement buffered before the window shows is applied on the opening report", () => {
  const fake = fakeWindow({ width: 720, height: MIN_CONTENT.height }, AREA, CHROME, false);
  const { window } = adapter();
  window.attach(fake.ref);
  // Nothing is known about the frame yet, so the tall layout asks for nothing.
  window.measureContent(640);
  expect(fake.calls).toHaveLength(0);

  fake.show();
  fake.emit("boundsChange", { bounds: fake.state.bounds });
  expect(fake.calls).toEqual([{ origin: { x: 10, y: 20 }, size: { width: 720, height: 668 }, animated: false }]);
  expect(window.policy()).toBe("auto");
  window.dispose();
});

test("rapid reflow settles on the last measurement without repeating itself", () => {
  const fake = fakeWindow({ width: 720, height: MIN_CONTENT.height });
  const { window } = adapter();
  window.attach(fake.ref);
  window.measureContent(600);
  window.measureContent(560);
  window.measureContent(640);
  window.measureContent(640);
  expect(fake.calls.map((call) => call.size.height)).toEqual([628, 588, 668]);
  expect(fake.calls.at(-1)).toEqual({ origin: { x: 10, y: 20 }, size: { width: 720, height: 668 }, animated: true });
});

test("macOS superseded target receipts keep auto-fit through collapse and re-expand", () => {
  const area: Bounds = { origin: { x: 0, y: 34 }, size: { width: 1728, height: 1083 } };
  const fake = fakeWindow({ width: 720, height: MIN_CONTENT.height }, area, 32);
  fake.resize({ width: 720, height: 592 }, { x: 264, y: 97 });
  const { window } = adapter();
  window.attach(fake.ref);

  window.measureContent(1082.5);
  window.measureContent(893);
  expect(fake.calls.map((call) => call.size.height)).toEqual([1083, 925]);

  fake.resize({ width: 720, height: 1083 }, { x: 264, y: 34 });
  fake.emit("boundsChange", { bounds: fake.state.bounds });
  expect(window.policy()).toBe("auto");
  fake.resize({ width: 720, height: 925 }, { x: 264, y: 97 });
  fake.emit("boundsChange", { bounds: fake.state.bounds });
  expect(window.policy()).toBe("auto");

  window.measureContent(MIN_CONTENT.height);
  fake.resize({ width: 720, height: 925 }, { x: 264, y: 97 });
  fake.emit("boundsChange", { bounds: fake.state.bounds });
  fake.resize({ width: 720, height: 592 }, { x: 264, y: 97 });
  fake.emit("boundsChange", { bounds: fake.state.bounds });
  expect(window.policy()).toBe("auto");

  window.measureContent(893);
  fake.resize({ width: 720, height: 592 }, { x: 264, y: 97 });
  fake.emit("boundsChange", { bounds: fake.state.bounds });
  fake.resize({ width: 720, height: 925 }, { x: 264, y: 97 });
  fake.emit("boundsChange", { bounds: fake.state.bounds });
  expect(window.policy()).toBe("auto");
  expect(fake.calls.map((call) => call.size.height)).toEqual([1083, 925, 592, 925]);
  expect(fake.calls.map((call) => call.origin)).toEqual([
    { x: 264, y: 34 },
    { x: 264, y: 97 },
    { x: 264, y: 97 },
    { x: 264, y: 97 },
  ]);

  window.measureContent(893);
  expect(fake.calls).toHaveLength(4);
  window.dispose();
});

test("reduced motion keeps superseded target receipts automatic", () => {
  const fake = fakeWindow({ width: 720, height: MIN_CONTENT.height });
  const still = createOnboardingWindow({ hide: () => {}, motionReduced: () => true });
  still.attach(fake.ref);
  still.measureContent(800);
  still.measureContent(640);
  expect(fake.calls.map((call) => call.animated)).toEqual([false, false]);

  fake.resize({ width: 720, height: 828 });
  fake.emit("boundsChange", { bounds: fake.state.bounds });
  fake.resize({ width: 720, height: 668 });
  fake.emit("boundsChange", { bounds: fake.state.bounds });
  expect(still.policy()).toBe("auto");
  still.dispose();
});

test("a user resize between pending targets is not mistaken for animation", () => {
  const fake = fakeWindow({ width: 720, height: MIN_CONTENT.height });
  const { window } = adapter();
  window.attach(fake.ref);
  window.measureContent(800);
  window.measureContent(640);

  fake.resize({ width: 720, height: 700 });
  fake.emit("boundsChange", { bounds: fake.state.bounds });
  expect(window.policy()).toBe("manual");
  const calls = fake.calls.length;
  window.measureContent(MIN_CONTENT.height);
  expect(fake.calls).toHaveLength(calls);
  window.dispose();
});

test("a user resize keeps the user's size while our own settling does not", () => {
  const fake = fakeWindow({ width: 720, height: MIN_CONTENT.height });
  const { window } = adapter();
  window.attach(fake.ref);
  window.measureContent(640);
  fake.emit("boundsChange", { bounds: { origin: { x: 10, y: 20 }, size: { width: 720, height: 668 } } });
  expect(window.policy()).toBe("auto");
  window.measureContent(560);
  expect(fake.calls).toHaveLength(2);

  fake.resize({ width: 800, height: 700 });
  fake.emit("boundsChange", { bounds: fake.state.bounds });
  expect(window.policy()).toBe("manual");
  window.measureContent(900);
  expect(fake.calls).toHaveLength(2);
  window.dispose();
});

test("a resize on the opening scene is kept even though no fit was needed", () => {
  const fake = fakeWindow({ width: 720, height: MIN_CONTENT.height });
  const { window } = adapter();
  window.attach(fake.ref);
  // The compact opening content needs no request at all.
  window.measureContent(MIN_CONTENT.height);
  expect(fake.calls).toHaveLength(0);

  fake.resize({ width: 720, height: 700 });
  fake.emit("boundsChange", { bounds: fake.state.bounds });
  expect(window.policy()).toBe("manual");
  window.measureContent(900);
  expect(fake.calls).toHaveLength(0);
});

test("the opening report is never a user resize, before or after the first measurement", () => {
  const before = fakeWindow({ width: 720, height: MIN_CONTENT.height });
  const first = adapter().window;
  first.attach(before.ref);
  before.emit("boundsChange", { bounds: before.state.bounds });
  expect(first.policy()).toBe("auto");
  first.measureContent(640);
  expect(before.calls).toHaveLength(1);

  const after = fakeWindow({ width: 720, height: MIN_CONTENT.height });
  const second = adapter().window;
  second.attach(after.ref);
  second.measureContent(640);
  after.emit("boundsChange", { bounds: { origin: { x: 10, y: 20 }, size: { width: 720, height: 588 } } });
  expect(second.policy()).toBe("auto");
  after.resize({ width: 800, height: 700 });
  after.emit("boundsChange", { bounds: after.state.bounds });
  expect(second.policy()).toBe("manual");
});

test("a repeated measurement does not restart the same resize", () => {
  const fake = fakeWindow({ width: 720, height: MIN_CONTENT.height });
  const { window } = adapter();
  window.attach(fake.ref);
  window.measureContent(640);
  window.measureContent(640);
  expect(fake.calls).toHaveLength(1);
});

test("moving to another display refits to its work area", () => {
  const fake = fakeWindow({ width: 720, height: MIN_CONTENT.height });
  const { window } = adapter();
  window.attach(fake.ref);
  window.measureContent(800);
  expect(fake.calls[0]?.size.height).toBe(828);
  fake.state.display = display({ origin: { x: 0, y: 0 }, size: { width: 1280, height: 620 } });
  fake.emit("displayChange", { display: fake.state.display });
  expect(fake.calls[1]?.size.height).toBe(620);
  fake.resize({ width: 720, height: 828 });
  fake.emit("boundsChange", { bounds: fake.state.bounds });
  expect(window.policy()).toBe("auto");
  fake.resize({ width: 720, height: 620 });
  fake.emit("boundsChange", { bounds: fake.state.bounds });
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
  const fake = fakeWindow({ width: 720, height: MIN_CONTENT.height });
  const { window } = adapter();
  window.attach(fake.ref);
  window.dispose();
  window.measureContent(900);
  fake.emit("boundsChange", { bounds: { origin: { x: 10, y: 20 }, size: { width: 720, height: 700 } } });
  expect(fake.calls).toHaveLength(0);
  expect(window.policy()).toBe("auto");
});

// --- app activation --------------------------------------------------------------------

test("delivers a leave and a return, and nothing for the same state", () => {
  let state: AppLifecycle = "active";
  const edges: boolean[] = [];
  const activation = createAppActivation({ lifecycle: () => state, onEdge: (active) => edges.push(active) });
  activation.follow();
  expect(edges).toEqual([]);
  state = "inactive";
  activation.follow();
  expect(edges).toEqual([false]);
  // A press on the Pet, or any redraw, reads the same state: no edge.
  activation.follow();
  expect(edges).toEqual([false]);
  state = "active";
  activation.follow();
  expect(edges).toEqual([false, true]);
});

test("moving between inactive and background is still one leave", () => {
  let state: AppLifecycle = "active";
  const edges: boolean[] = [];
  const activation = createAppActivation({ lifecycle: () => state, onEdge: (active) => edges.push(active) });
  activation.follow();
  state = "inactive";
  activation.follow();
  state = "background";
  activation.follow();
  expect(edges).toEqual([false]);
  state = "active";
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
