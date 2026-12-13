import { expect, test } from "nsh/test";
import type { Bounds, Point, Size } from "nsh";
import type { Display, WindowRef, WindowState } from "nsh/desktop";
import {
  MIN_CONTENT,
  closeDisposition,
  createOnboardingWindow,
  fitRequest,
  type WindowActivationCause,
} from "./onboarding-window";

// The console's frame at 720 × 560 content: the system title bar is 28 points.
const CHROME = 28;
const AREA: Bounds = { origin: { x: 0, y: 0 }, size: { width: 1440, height: 900 } };

function display(area: Bounds): Display {
  return { id: 1, bounds: area, visibleBounds: area, primary: true, scaleFactor: 2 } as unknown as Display;
}

interface Fake {
  readonly ref: WindowRef;
  readonly calls: { origin: Point; size: Size; animated?: boolean }[];
  state: WindowState;
  emit(type: "focusChange" | "boundsChange" | "displayChange", event: unknown): void;
  resize(size: Size, origin?: Point): void;
}

/** A window that reports and applies bounds as the platform does: its content
 * is the frame less the title bar. */
function fakeWindow(content: Size, focused: boolean, area: Bounds = AREA): Fake {
  const listeners = new Map<string, (event: unknown) => void>();
  const calls: { origin: Point; size: Size; animated?: boolean }[] = [];
  const state: WindowState = {
    mode: "normal",
    minimized: false,
    visible: true,
    focused,
    bounds: { origin: { x: 10, y: 20 }, size: { width: content.width, height: content.height + CHROME } },
    contentBounds: { origin: { x: 10, y: 20 + CHROME }, size: { ...content } },
    placement: { mode: "normal", bounds: { origin: { x: 0, y: 0 }, size: { ...content } } },
    display: display(area),
    scaleFactor: 2,
  };
  const ref = {
    id: "console",
    main: false,
    parent: null,
    state: () => state,
    setBounds: (bounds: { origin: Point; size: Size; animated?: boolean }) => {
      calls.push(bounds);
      const size = { ...state.bounds.size, ...bounds.size };
      const origin = { ...state.bounds.origin, ...bounds.origin };
      state.bounds = { origin, size };
      state.contentBounds = { origin: { x: origin.x, y: origin.y + CHROME }, size: { width: size.width, height: size.height - CHROME } };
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
        origin: { x: origin.x, y: origin.y + CHROME },
        size: { width: size.width, height: size.height - CHROME },
      };
    },
  };
}

function noopWindow() {
  const causes: WindowActivationCause[] = [];
  let quit = 0;
  let hide = 0;
  const adapter = createOnboardingWindow({
    quit: () => {
      quit += 1;
    },
    hide: () => {
      hide += 1;
    },
    onActivate: (cause) => causes.push(cause),
  });
  return {
    adapter,
    causes,
    quits: () => quit,
    hides: () => hide,
  };
}

// --- fitRequest ------------------------------------------------------------------------

test("keeps the frame when the content already fits it", () => {
  const fake = fakeWindow({ width: 720, height: MIN_CONTENT.height }, true);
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
  const fake = fakeWindow({ width: 720, height: MIN_CONTENT.height }, true);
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
  const fake = fakeWindow({ width: 720, height: 640 }, true);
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
  const fake = fakeWindow({ width: 720, height: MIN_CONTENT.height }, true, short);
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
  const fake = fakeWindow({ width: 720, height: MIN_CONTENT.height }, true, tiny);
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

// --- the adapter -----------------------------------------------------------------------

test("grows and shrinks the bound window in place, without motion when the system asks", () => {
  const fake = fakeWindow({ width: 720, height: MIN_CONTENT.height }, true);
  const { adapter } = noopWindow();
  adapter.attach(fake.ref);
  adapter.measureContent(640);
  expect(fake.calls).toHaveLength(1);
  expect(fake.calls[0]).toEqual({ origin: { x: 10, y: 20 }, size: { width: 720, height: 668 }, animated: true });
  adapter.measureContent(560);
  expect(fake.calls[1]).toEqual({ origin: { x: 10, y: 20 }, size: { width: 720, height: 588 }, animated: true });
  adapter.dispose();

  const still = fakeWindow({ width: 720, height: MIN_CONTENT.height }, true);
  const reduced = createOnboardingWindow({ hide: () => {}, motionReduced: () => true });
  reduced.attach(still.ref);
  reduced.measureContent(640);
  expect(still.calls[0]?.animated).toBe(false);
  reduced.dispose();
});

test("rapid reflow settles on the last measurement without repeating itself", () => {
  const fake = fakeWindow({ width: 720, height: MIN_CONTENT.height }, true);
  const { adapter } = noopWindow();
  adapter.attach(fake.ref);
  adapter.measureContent(600);
  adapter.measureContent(560);
  adapter.measureContent(640);
  adapter.measureContent(640);
  expect(fake.calls.map((call) => call.size.height)).toEqual([628, 588, 668]);
  expect(fake.calls.at(-1)).toEqual({ origin: { x: 10, y: 20 }, size: { width: 720, height: 668 }, animated: true });
});

test("a user resize keeps the user's size while our own settling does not", () => {
  const fake = fakeWindow({ width: 720, height: MIN_CONTENT.height }, true);
  const { adapter } = noopWindow();
  adapter.attach(fake.ref);
  adapter.measureContent(640);
  fake.emit("boundsChange", { bounds: { origin: { x: 10, y: 20 }, size: { width: 720, height: 668 } } });
  expect(adapter.policy()).toBe("auto");
  adapter.measureContent(560);
  expect(fake.calls).toHaveLength(2);

  fake.resize({ width: 800, height: 700 });
  fake.emit("boundsChange", { bounds: fake.state.bounds });
  expect(adapter.policy()).toBe("manual");
  adapter.measureContent(900);
  expect(fake.calls).toHaveLength(2);
  adapter.dispose();
});

test("an opening size before the first request is not a user resize", () => {
  const fake = fakeWindow({ width: 720, height: MIN_CONTENT.height }, true);
  const { adapter } = noopWindow();
  adapter.attach(fake.ref);
  fake.emit("boundsChange", { bounds: fake.state.bounds });
  expect(adapter.policy()).toBe("auto");
  adapter.measureContent(640);
  expect(fake.calls).toHaveLength(1);
});

test("a repeated measurement does not restart the same resize", () => {
  const fake = fakeWindow({ width: 720, height: MIN_CONTENT.height }, true);
  const { adapter } = noopWindow();
  adapter.attach(fake.ref);
  adapter.measureContent(640);
  adapter.measureContent(640);
  expect(fake.calls).toHaveLength(1);
});

test("moving to another display refits to its work area", () => {
  const fake = fakeWindow({ width: 720, height: MIN_CONTENT.height }, true);
  const { adapter } = noopWindow();
  adapter.attach(fake.ref);
  adapter.measureContent(800);
  expect(fake.calls[0]?.size.height).toBe(828);
  fake.state.display = display({ origin: { x: 0, y: 0 }, size: { width: 1280, height: 620 } });
  fake.emit("displayChange", { display: fake.state.display });
  expect(fake.calls[1]?.size.height).toBe(620);
});

test("tells the first focus, a real return and a reopen apart", () => {
  const first = fakeWindow({ width: 720, height: MIN_CONTENT.height }, true);
  const { adapter, causes } = noopWindow();
  adapter.attach(first.ref);
  expect(causes).toEqual(["initial"]);
  first.emit("focusChange", { focused: false });
  first.emit("focusChange", { focused: true });
  expect(causes).toEqual(["initial", "return"]);

  first.emit("focusChange", { focused: false });
  adapter.reopened();
  first.emit("focusChange", { focused: true });
  expect(causes).toEqual(["initial", "return", "reopen"]);

  adapter.attach(first.ref);
  expect(causes).toEqual(["initial", "return", "reopen"]);

  const second = fakeWindow({ width: 720, height: MIN_CONTENT.height }, true);
  adapter.attach(second.ref);
  expect(causes).toEqual(["initial", "return", "reopen", "initial"]);
  adapter.dispose();
  second.emit("focusChange", { focused: false });
  second.emit("focusChange", { focused: true });
  expect(causes).toEqual(["initial", "return", "reopen", "initial"]);
});

test("quits while setup runs and hides once it finished", () => {
  expect(closeDisposition(false)).toBe("quit");
  expect(closeDisposition(true)).toBe("hide");
  const { adapter, quits, hides } = noopWindow();
  expect(adapter.close(false)).toBe("quit");
  expect(quits()).toBe(1);
  expect(hides()).toBe(0);
  expect(adapter.close(true)).toBe("hide");
  expect(quits()).toBe(1);
  expect(hides()).toBe(1);
});
