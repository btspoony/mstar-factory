import { expect, test } from "nsh/test";
import {
  createEngineFlow,
  ENGINE_CHANGE_LABEL,
  ENGINE_SELECTOR_LABEL,
  type FactoryEngine,
  type FactoryJourney,
  type FactoryJourneyViewModel,
  type FactoryRow,
} from "./engine-flow";

function row(id: string): FactoryRow {
  return { id, label: id, purpose: "purpose", state: "waiting", status: "等待" };
}

function journeyViewModel(rows: readonly FactoryRow[]): FactoryJourneyViewModel {
  const primary = {
    label: "继续",
    run: () => {},
  };
  return {
    scene: "start",
    stage: 0,
    litFactory: false,
    title: "准备",
    busy: false,
    needsAttention: false,
    rows,
    choices: [],
    curated: [],
    catalog: [],
    selectedEngine: null,
    selectedEngineId: null,
    empty: false,
    guide: null,
    finished: false,
    primaryAction: primary,
    secondaryAction: null,
    conversationReady: false,
    dispatchReady: false,
  };
}

interface FakeJourney {
  readonly journey: FactoryJourney;
  readonly calls: {
    start: number;
    focus: boolean[];
    reopen: number;
    reset: number;
    dispose: number;
    runs: number;
  };
  readonly set: (patch: Partial<FactoryJourneyViewModel>) => void;
  readonly listenerCount: () => number;
}

function fakeJourney(rows: readonly FactoryRow[]): FakeJourney {
  let vm = journeyViewModel(rows);
  let disposed = false;
  const listeners = new Set<() => void>();
  const calls = { start: 0, focus: [] as boolean[], reopen: 0, reset: 0, dispose: 0, runs: 0 };
  const set = (patch: Partial<FactoryJourneyViewModel>) => {
    if (disposed) return;
    vm = { ...vm, ...patch };
    for (const listener of listeners) listener();
  };
  const journey: FactoryJourney = {
    state: () => vm,
    start() {
      if (disposed) return;
      calls.start += 1;
      set({ scene: "check", busy: true, secondaryAction: { label: "停止检查", run: () => {} } });
    },
    setFocused(focused) {
      if (disposed) return;
      calls.focus.push(focused);
    },
    reopenSnapshot() {
      calls.reopen += 1;
      return vm;
    },
    reset() {
      calls.reset += 1;
      return vm;
    },
    subscribe(listener) {
      if (disposed) return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() {
      disposed = true;
      calls.dispose += 1;
      listeners.clear();
    },
  };
  const action = {
    label: "继续",
    run: () => {
      if (disposed) return;
      calls.runs += 1;
      set({ scene: "continued" });
    },
  };
  vm = { ...vm, primaryAction: action };
  return { journey, calls, set, listenerCount: () => listeners.size };
}

function fakeEngine(id: string, label: string, optionLabel: string, rows: readonly FactoryRow[]) {
  const made: FakeJourney[] = [];
  const engine: FactoryEngine = {
    descriptor: { id, label, optionLabel },
    create() {
      const created = fakeJourney(rows);
      made.push(created);
      return created.journey;
    },
  };
  return { engine, made };
}

test("the first engine is the default, only it is created, and start is once", () => {
  const dsh = fakeEngine("dsh", "DSH", "DSH / DeepSeek Harness", [row("node"), row("dsh")]);
  const local = fakeEngine("local", "Local", "Local Runtime", [row("runtime"), row("auth")]);
  const flow = createEngineFlow({ engines: [dsh.engine, local.engine] });

  expect(flow.state().engine).toEqual(dsh.engine.descriptor);
  expect(flow.state().engines).toEqual([dsh.engine.descriptor, local.engine.descriptor]);
  expect(flow.state().rows.map((item) => item.id)).toEqual(["node", "dsh"]);
  expect(dsh.made.length).toBe(1);
  expect(local.made.length).toBe(0);
  expect(dsh.made[0].calls.start).toBe(0);

  flow.start();
  flow.start();
  flow.start();
  expect(dsh.made[0].calls.start).toBe(1);
  expect(local.made.length).toBe(0);

  flow.select("dsh");
  expect(dsh.made.length).toBe(1);
  expect(dsh.made[0].calls.start).toBe(1);

  flow.select("unknown");
  expect(flow.state().engine.id).toBe("dsh");

  dsh.made[0].set({ selectedEngine: "DeepSeek Harness", selectedEngineId: "dsh" });
  expect(flow.state().selectedEngine).toBe("DeepSeek Harness");
  expect(flow.state().selectedEngineId).toBe("dsh");
});

test("selecting another engine detaches and disposes the old journey before it starts the new one", () => {
  const dsh = fakeEngine("dsh", "DSH", "DSH / DeepSeek Harness", [row("node"), row("dsh")]);
  const local = fakeEngine("local", "Local", "Local Runtime", [row("runtime"), row("auth")]);
  const flow = createEngineFlow({ engines: [dsh.engine, local.engine] });
  flow.start();
  const staleRows = dsh.made[0];
  const staleAction = flow.state().primaryAction!;

  flow.select("local");

  expect(staleRows.calls.dispose).toBe(1);
  expect(staleRows.listenerCount()).toBe(0);
  expect(local.made.length).toBe(1);
  expect(local.made[0].calls.start).toBe(1);
  expect(flow.state().engine.id).toBe("local");
  expect(flow.state().engine.optionLabel).toBe("Local Runtime");
  // A different engine's arbitrary ordered rows render unchanged; nothing requires Node or DSH.
  expect(flow.state().rows.map((item) => [item.id, item.label])).toEqual([
    ["runtime", "runtime"],
    ["auth", "auth"],
  ]);

  // A stale notification and a stale action from the replaced journey change nothing.
  const scene = flow.state().scene;
  staleRows.set({ scene: "stale" });
  expect(flow.state().scene).toBe(scene);
  staleAction.run();
  expect(staleRows.calls.runs).toBe(0);
  expect(flow.state().scene).toBe(scene);
});

test("switching while a check runs disposes a busy journey and starts the replacement", () => {
  const dsh = fakeEngine("dsh", "DSH", "DSH / DeepSeek Harness", [row("node"), row("dsh")]);
  const local = fakeEngine("local", "Local", "Local Runtime", [row("runtime")]);
  const flow = createEngineFlow({ engines: [dsh.engine, local.engine] });
  flow.start();
  expect(flow.state().busy).toBe(true);
  expect(flow.state().secondaryAction?.label).toBe("停止检查");

  flow.select("local");

  expect(dsh.made[0].calls.dispose).toBe(1);
  expect(flow.state().busy).toBe(true);
  expect(flow.state().rows.map((item) => item.id)).toEqual(["runtime"]);
  expect(local.made[0].calls.start).toBe(1);
});

test("switching from a guide, login or stopped scene still disposes the old journey", () => {
  for (const scene of ["guide", "login", "stopped"]) {
    const dsh = fakeEngine("dsh", "DSH", "DSH / DeepSeek Harness", [row("node")]);
    const local = fakeEngine("local", "Local", "Local Runtime", [row("runtime")]);
    const flow = createEngineFlow({ engines: [dsh.engine, local.engine] });
    dsh.made[0].set({ scene, busy: false, guide: { title: "指南", steps: [] } });
    expect(flow.state().scene).toBe(scene);

    flow.select("local");

    expect(dsh.made[0].calls.dispose).toBe(1);
    expect(dsh.made[0].listenerCount()).toBe(0);
    expect(flow.state().scene).toBe("check");
    expect(flow.state().rows.map((item) => item.id)).toEqual(["runtime"]);
  }
});

test("focus edges forward to the active journey and duplicate edges reach it unchanged", () => {
  const dsh = fakeEngine("dsh", "DSH", "DSH / DeepSeek Harness", [row("node")]);
  const flow = createEngineFlow({ engines: [dsh.engine] });
  flow.setFocused(false);
  flow.setFocused(true);
  flow.setFocused(true);
  expect(dsh.made[0].calls.focus).toEqual([false, true, true]);

  const local = fakeEngine("local", "Local", "Local Runtime", [row("runtime")]);
  const switching = createEngineFlow({ engines: [dsh.engine, local.engine] });
  switching.select("local");
  switching.setFocused(false);
  expect(dsh.made[0].calls.focus).toEqual([false, true, true]);
  expect(local.made[0].calls.focus).toEqual([false]);
});

test("dispose detaches the active engine and makes later selection inert", () => {
  const dsh = fakeEngine("dsh", "DSH", "DSH / DeepSeek Harness", [row("node")]);
  const local = fakeEngine("local", "Local", "Local Runtime", [row("runtime")]);
  const flow = createEngineFlow({ engines: [dsh.engine, local.engine] });
  let notified = 0;
  flow.subscribe(() => {
    notified += 1;
  });
  flow.start();
  const before = notified;

  flow.dispose();
  expect(dsh.made[0].calls.dispose).toBe(1);
  dsh.made[0].set({ scene: "late" });
  flow.select("local");
  flow.start();
  expect(local.made.length).toBe(0);
  expect(dsh.made[0].calls.start).toBe(1);
  expect(notified).toBe(before);
});

test("an empty or duplicated engine list is refused", () => {
  expect(() => createEngineFlow({ engines: [] })).toThrow("ENGINE_REQUIRED");
  const first = fakeEngine("dsh", "DSH", "DSH", [row("node")]);
  const second = fakeEngine("dsh", "DSH again", "DSH again", [row("node")]);
  expect(() => createEngineFlow({ engines: [first.engine, second.engine] })).toThrow("ENGINE_DUPLICATE");
});

test("restart resets the active journey and starts it again from a clean selection", () => {
  const dsh = fakeEngine("dsh", "DSH", "DSH / DeepSeek Harness", [row("node")]);
  const flow = createEngineFlow({ engines: [dsh.engine] });
  flow.start();
  expect(dsh.made[0].calls.start).toBe(1);
  flow.restart();
  expect(dsh.made[0].calls.reset).toBe(1);
  expect(dsh.made[0].calls.start).toBe(2);
});

test("the selection and change-engine copy are exported once for the view", () => {
  expect(ENGINE_SELECTOR_LABEL).toBe("选择驱动引擎");
  expect(ENGINE_CHANGE_LABEL).toBe("更换驱动引擎");
});
