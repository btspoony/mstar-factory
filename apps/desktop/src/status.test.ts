import { describe, expect, it, vi } from "vitest";

import type { ProbeReport, TimelineSnapshot } from "@mstar-factory/hub";

import {
  createRefreshFlow,
  hubStatus,
  isShellError,
  probeError,
  probePanel,
  probeRows,
  toShellError,
  type HubEventFrame,
  type FlowState,
  type PingOutcome,
  type ProbePanel,
  type ProbeRow,
  type RefreshFlow,
  type ShellError,
  type TimelineOutcome,
} from "./status.ts";
import { timelineView, type TimelineView } from "./timeline.ts";

const shellError = (code: string, message: string): ShellError => ({ code, message });

describe("hubStatus", () => {
  const online: PingOutcome = { ok: true, origin: "127.0.0.1:4270" };
  const offline: PingOutcome = {
    ok: false,
    error: shellError("HUB_UNREACHABLE", "Hub unreachable: connection refused"),
  };
  const tokenReadError: ShellError = shellError(
    "TOKEN_UNREADABLE",
    "cannot read /x/hub.token: permission denied",
  );

  it("appends the token suffix to 在线 when the token is unconfigured", () => {
    expect(hubStatus(false, online)).toEqual({
      label: "在线 127.0.0.1:4270 · token 未配置",
      tone: "ok",
    });
  });

  it("appends the token suffix to 离线 when the token is unconfigured", () => {
    expect(hubStatus(false, offline)).toEqual({ label: "离线 · token 未配置", tone: "error" });
  });

  it("adds no suffix once configured", () => {
    expect(hubStatus(true, online)).toEqual({ label: "在线 127.0.0.1:4270", tone: "ok" });
    expect(hubStatus(true, offline)).toEqual({ label: "离线", tone: "error" });
  });

  it("renders any other shell error verbatim in the status line", () => {
    const ping: PingOutcome = { ok: false, error: tokenReadError };
    expect(hubStatus(true, ping)).toEqual({
      label: "cannot read /x/hub.token: permission denied",
      tone: "error",
    });
  });

  it("keeps connectivity visible and shows a token-read error as the suffix", () => {
    expect(hubStatus(false, online, tokenReadError)).toEqual({
      label: "在线 127.0.0.1:4270 · cannot read /x/hub.token: permission denied",
      tone: "error",
    });
    expect(hubStatus(false, offline, tokenReadError)).toEqual({
      label: "离线 · cannot read /x/hub.token: permission denied",
      tone: "error",
    });
  });

  it("appends the last event type after the token suffix", () => {
    expect(hubStatus(true, online, null, "factory.created")).toEqual({
      label: "在线 127.0.0.1:4270 · 最近事件 factory.created",
      tone: "ok",
    });
    expect(hubStatus(false, offline, null, "hub.disconnected")).toEqual({
      label: "离线 · token 未配置 · 最近事件 hub.disconnected",
      tone: "error",
    });
  });

  it("shows a local refusal as a diagnostic, never as a Hub event", () => {
    expect(hubStatus(true, online, null, null, "STALE_PAGE_EPOCH")).toEqual({
      label: "在线 127.0.0.1:4270 · 诊断 STALE_PAGE_EPOCH",
      tone: "ok",
    });
    expect(hubStatus(true, online, null, "factory.created", "STALE_PAGE_EPOCH")).toEqual({
      label: "在线 127.0.0.1:4270 · 最近事件 factory.created · 诊断 STALE_PAGE_EPOCH",
      tone: "ok",
    });
  });
});

describe("probeRows", () => {
  it("maps every probe status label and fills gaps with -", () => {
    const report: ProbeReport = {
      ok: false,
      probes: [
        { id: "node", status: "pass", version: "24.22.3", found: true, required: "24.22.3" },
        {
          id: "pnpm",
          status: "fail",
          version: null,
          found: false,
          required: "12.21.0",
          reason: { code: "NOT_FOUND", message: "pnpm not found on PATH; >= 12.21.0 required" },
        },
        { id: "dsh", status: "reported", version: "0.2.2", found: true, required: null },
      ],
    };
    expect(probeRows(report)).toEqual([
      { id: "node", version: "24.22.3", required: "24.22.3", status: "通过" },
      { id: "pnpm", version: "-", required: "12.21.0", status: "未通过" },
      { id: "dsh", version: "0.2.2", required: "-", status: "仅报告（待升级 0.2.3）" },
    ]);
  });
});

describe("probeError", () => {
  it("keeps the fixed offline text for HUB_UNREACHABLE (the previous table stays)", () => {
    expect(probeError(shellError("HUB_UNREACHABLE", "Hub unreachable: timeout"))).toBe("Hub 未运行");
  });

  it("renders every other code's message verbatim, never one of its own", () => {
    expect(
      probeError(shellError("ENV_UNAVAILABLE", "environment probe unavailable: PROBE_BUSY")),
    ).toBe("environment probe unavailable: PROBE_BUSY");
  });
});

describe("probePanel", () => {
  const previous: ProbeRow[] = [
    { id: "node", version: "24.22.3", required: "24.22.3", status: "通过" },
    { id: "dsh", version: "0.2.2", required: "-", status: "仅报告（待升级 0.2.3）" },
  ];

  it("keeps the previous rows untouched on HUB_UNREACHABLE and shows Hub 未运行 under them", () => {
    const panel = probePanel(previous, {
      ok: false,
      error: shellError("HUB_UNREACHABLE", "Hub unreachable: connection refused"),
    });
    expect(panel).toEqual({ rows: previous, error: "Hub 未运行" });
  });

  it("keeps the previous rows on any other probe error and shows the message verbatim", () => {
    const panel = probePanel(previous, {
      ok: false,
      error: shellError("ENV_UNAVAILABLE", "environment probe unavailable: PROBE_BUSY"),
    });
    expect(panel).toEqual({
      rows: previous,
      error: "environment probe unavailable: PROBE_BUSY",
    });
  });

  it("replaces the rows and clears the error when the probe answers", () => {
    const report: ProbeReport = {
      ok: true,
      probes: [{ id: "pnpm", status: "fail", version: null, found: false, required: "12.21.0" }],
    };
    const panel = probePanel(previous, { ok: true, report });
    expect(panel).toEqual({
      rows: [{ id: "pnpm", version: "-", required: "12.21.0", status: "未通过" }],
      error: null,
    });
  });
});

describe("isShellError", () => {
  it("narrows serialized shell errors and rejects anything else", () => {
    expect(isShellError({ code: "X", message: "y" })).toBe(true);
    expect(isShellError("HUB_UNREACHABLE")).toBe(false);
    expect(isShellError({ code: 1, message: "y" })).toBe(false);
    expect(isShellError(null)).toBe(false);
  });
});

describe("toShellError", () => {
  it("passes a shell error through unchanged", () => {
    const error = shellError("HUB_UNREACHABLE", "Hub unreachable: connection refused");
    expect(toShellError(error)).toBe(error);
  });

  it("renders a non-shell rejection as an error message instead of rethrowing", () => {
    // `pnpm dev:frontend` over plain Vite: no IPC host, so invoke() throws a TypeError.
    const converted = toShellError(new TypeError("window.__TAURI_INTERNALS__ is undefined"));
    expect(converted).toEqual({
      code: "SHELL_UNAVAILABLE",
      message: "桌面端不可用：TypeError: window.__TAURI_INTERNALS__ is undefined",
    });
    expect(converted.message).toContain("__TAURI_INTERNALS__");
  });
});

describe("createRefreshFlow", () => {
  interface FakeRegistry {
    subscribe(): number;
    unsubscribe(generation: number): boolean;
    current(): number | null;
  }

  interface Harness {
    readonly flow: RefreshFlow;
    readonly commands: string[];
    readonly panels: ProbePanel[];
    readonly unsubscribed: number[];
    /** The epoch every subscribe invoke carried. */
    readonly epochs: number[];
    /** Every invoke the flow issued, with the arguments it carried. */
    readonly invokes: Array<{ readonly command: string; readonly args: unknown }>;
    readonly statuses: Array<{
      configured: boolean;
      ping: PingOutcome;
      tokenError: ShellError | null;
      lastEvent: string | null;
      diagnostic: string | null;
    }>;
    subscribeCount(): number;
    unsubscribeCount(): number;
    /** Resolves once the flow has issued the next `command`. */
    whenCommand(command: string): Promise<void>;
    emit(type: string): void;
    dispose(): Promise<void>;
    state(): FlowState;
    /** Installs or removes the epoch Rust would inject on `Finished`. */
    setDocEpoch(value?: number): void;
  }

  interface Options {
    readonly configured?: boolean;
    readonly tokenError?: ShellError;
    readonly pingError?: ShellError;
    readonly probe?: () => Promise<ProbeReport>;
    readonly tokenGate?: Promise<void>;
    readonly pingGate?: Promise<void>;
    readonly subscribeGate?: Promise<void>;
    readonly subscribeError?: ShellError | (() => ShellError | undefined);
    readonly unsubscribeGate?: Promise<void>;
    readonly unsubscribeError?: ShellError;
    readonly registry?: FakeRegistry;
    /** The webview's current document epoch (what `begin` compares against). */
    readonly epoch?: number;
    /** The injected document epoch; `null` leaves the global absent. */
    readonly docEpoch?: number | null;
    /** Sign-in reconciliation hook; recorded by the tests that pass it. */
    readonly reconcile?: (generation: number) => Promise<void>;
    /** Timeline read hook; recorded by the tests that pass it. */
    readonly showTimeline?: (outcome: TimelineOutcome | undefined) => void;
    readonly timelineGate?: Promise<void>;
    readonly timelineError?: ShellError;
    /** Per-call timeline answer; the gate above still applies to every read. */
    readonly timeline?: () => Promise<TimelineSnapshot>;
  }

  const report = (): ProbeReport => ({
    ok: true,
    probes: [{ id: "node", status: "pass", version: "1.0.0", found: true, required: "1.0.0" }],
  });

  const timelineSnapshot: TimelineSnapshot = {
    factoryName: "factory-1",
    records: [
      {
        sequence: 1,
        occurred_at: "2026-12-05T09:41:00Z",
        kind: "event",
        summary: "cell.ready → episode opened",
      },
    ],
  };

  // One controlled promise: a test decides when the probe answers.
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  // The Rust registry's generation ownership, in memory: subscribe allocates the
  // next generation; unsubscribe removes only when it is current.
  function memoryRegistry(): FakeRegistry {
    let next = 0;
    let current: number | null = null;
    return {
      subscribe: () => {
        next += 1;
        current = next;
        return next;
      },
      unsubscribe: (generation) => {
        if (current !== generation) return false;
        current = null;
        return true;
      },
      current: () => current,
    };
  }

  // The global Rust writes on `Finished`; the flow reads only this.
  type EpochGlobal = { __MSTAR_DOC_EPOCH__?: number };
  function setDocEpoch(value?: number): void {
    if (value === undefined) {
      delete (globalThis as EpochGlobal).__MSTAR_DOC_EPOCH__;
      return;
    }
    (globalThis as EpochGlobal).__MSTAR_DOC_EPOCH__ = value;
  }

  function harness(options: Options = {}): Harness {
    const registry = options.registry ?? memoryRegistry();
    const docEpoch = options.docEpoch === null ? undefined : (options.docEpoch ?? 1);
    setDocEpoch(docEpoch);
    // The webview's current document epoch, which `begin` compares against.
    let epoch = options.epoch ?? 1;
    const epochs: number[] = [];
    const invokes: Array<{ command: string; args: unknown }> = [];
    const commands: string[] = [];
    const panels: ProbePanel[] = [];
    const unsubscribed: number[] = [];
    const statuses: Harness["statuses"] = [];
    const channels: Array<(frame: HubEventFrame) => void> = [];
    const waiters: Array<{ command: string; target: number; resolve: () => void }> = [];
    const count = (command: string): number =>
      commands.filter((each) => each === command).length;
    const reached = (command: string): void => {
      for (let index = waiters.length - 1; index >= 0; index -= 1) {
        const waiter = waiters[index]!;
        if (waiter.command === command && count(command) >= waiter.target) {
          waiters.splice(index, 1);
          waiter.resolve();
        }
      }
    };
    const flow = createRefreshFlow({
      invoke: async (command, args) => {
        commands.push(command);
        invokes.push({ command, args });
        reached(command);
        switch (command) {
          case "read_hub_token":
            await options.tokenGate;
            if (options.tokenError !== undefined) throw options.tokenError;
            return { configured: options.configured ?? true };
          case "ping_hub":
            await options.pingGate;
            if (options.pingError !== undefined) throw options.pingError;
            return { origin: "127.0.0.1:4270", latencyMs: 1 };
          case "probe_env":
            return (options.probe ?? (async () => report()))();
          case "read_foreman_timeline":
            await options.timelineGate;
            if (options.timelineError !== undefined) throw options.timelineError;
            return (options.timeline ?? (async () => timelineSnapshot))();
          case "subscribe_hub_events": {
            const carrying = (args as { epoch: number }).epoch;
            epochs.push(carrying);
            // The Rust prologue refuses a stale document before anything else.
            if (carrying !== epoch) {
              throw shellError(
                "STALE_PAGE_EPOCH",
                `subscription epoch ${carrying} is stale; the page is at epoch ${epoch}`,
              );
            }
            const failure =
              typeof options.subscribeError === "function"
                ? options.subscribeError()
                : options.subscribeError;
            if (failure !== undefined) {
              await options.subscribeGate;
              throw failure;
            }
            // The command allocates its generation before the IPC reply lands.
            const generation = registry.subscribe();
            await options.subscribeGate;
            return generation;
          }
          case "unsubscribe_hub_events": {
            const generation = (args as { generation: number }).generation;
            unsubscribed.push(generation);
            await options.unsubscribeGate;
            if (options.unsubscribeError !== undefined) throw options.unsubscribeError;
            registry.unsubscribe(generation);
            return null;
          }
          default:
            throw new Error(`unexpected command: ${command}`);
        }
      },
      openChannel: (onFrame) => {
        channels.push(onFrame);
        return "channel";
      },
      showStatus: (configured, ping, tokenError, lastEvent, diagnostic) => {
        statuses.push({ configured, ping, tokenError, lastEvent, diagnostic });
      },
      showPanel: (panel) => {
        panels.push(panel);
      },
      rows: () => [],
      ...(options.reconcile !== undefined ? { reconcile: options.reconcile } : {}),
      ...(options.showTimeline !== undefined ? { showTimeline: options.showTimeline } : {}),
    });
    return {
      flow,
      commands,
      invokes,
      panels,
      unsubscribed,
      epochs,
      statuses,
      subscribeCount: () => count("subscribe_hub_events"),
      unsubscribeCount: () => count("unsubscribe_hub_events"),
      whenCommand: (command) =>
        new Promise<void>((resolve) => {
          waiters.push({ command, target: count(command) + 1, resolve });
        }),
      emit: (type) => channels.at(-1)?.({ seq: 1, event: { type } }),
      dispose: () => flow.dispose(),
      state: () => flow.state(),
      setDocEpoch,
    };
  }

  it("subscribes after the ping resolves and before the environment probe", async () => {
    const probe = deferred<ProbeReport>();
    const probeStarted = deferred<void>();
    const h = harness({
      probe: () => {
        probeStarted.resolve();
        return probe.promise;
      },
    });
    const running = h.flow.refresh();
    await probeStarted.promise;
    expect(h.commands).toEqual([
      "read_hub_token",
      "ping_hub",
      "subscribe_hub_events",
      "probe_env",
    ]);
    expect(h.epochs, "the subscribe carries the epoch read first").toEqual([1]);
    probe.resolve(report());
    await running;
    expect(h.panels).toHaveLength(1);
    expect(h.state().live).toBe(1);
  });

  it("delivers events while the probe is pending and applies its result later", async () => {
    const probe = deferred<ProbeReport>();
    const probeStarted = deferred<void>();
    const h = harness({
      probe: () => {
        probeStarted.resolve();
        return probe.promise;
      },
    });
    const running = h.flow.refresh();
    await probeStarted.promise;
    expect(h.panels).toEqual([]);

    h.emit("factory.created");
    expect(h.statuses.at(-1)?.lastEvent).toBe("factory.created");
    expect(h.panels).toEqual([]);

    probe.resolve(report());
    await running;
    expect(h.panels).toEqual([
      { rows: [{ id: "node", version: "1.0.0", required: "1.0.0", status: "通过" }], error: null },
    ]);
  });

  it("does not open a second subscription while one is live", async () => {
    const probe = deferred<ProbeReport>();
    const secondProbeStarted = deferred<void>();
    let probes = 0;
    const h = harness({
      probe: () => {
        probes += 1;
        if (probes === 2) secondProbeStarted.resolve();
        return probe.promise;
      },
    });
    const first = h.flow.refresh();
    const second = h.flow.refresh();
    await secondProbeStarted.promise;
    expect(h.subscribeCount()).toBe(1);
    probe.resolve(report());
    await Promise.all([first, second]);
    expect(h.subscribeCount()).toBe(1);
  });

  it("starts exactly one new subscription after hub.disconnected", async () => {
    const h = harness();
    await h.flow.refresh();
    expect(h.subscribeCount()).toBe(1);

    h.emit("hub.disconnected");
    expect(h.statuses.at(-1)?.lastEvent).toBe("hub.disconnected");
    expect(h.state().live).toBeNull();

    await h.flow.refresh();
    expect(h.subscribeCount()).toBe(2);
    expect(h.state().live).toBe(2);
    expect(h.epochs, "the same document epoch on both invokes").toEqual([1, 1]);
  });

  it("reconciles after the token and ping, before the probe, even when the token read is slow", async () => {
    const tokenGate = deferred<void>();
    const snapshots: string[][] = [];
    const h = harness({
      tokenGate: tokenGate.promise,
      reconcile: async () => {
        snapshots.push([...h.commands]);
      },
    });
    const running = h.flow.refresh();
    await Promise.resolve();
    expect(snapshots, "nothing reconciles before the token is known").toEqual([]);
    tokenGate.resolve();
    await running;
    expect(snapshots).toEqual([["read_hub_token", "ping_hub", "subscribe_hub_events"]]);
    expect(h.commands.at(-1)).toBe("probe_env");
  });

  it("reconciles only after the subscription reports the socket is ready", async () => {
    const gate = deferred<void>();
    const restored: string[] = [];
    const h = harness({
      subscribeGate: gate.promise,
      reconcile: async () => {
        restored.push("reconciled");
      },
    });
    const running = h.flow.refresh();
    await h.whenCommand("subscribe_hub_events");
    // The Rust command answers after the upgrade completed, so nothing restores
    // over a still-connecting stream.
    expect(restored).toEqual([]);
    expect(h.state().pending).toBe(1);
    expect(h.state().live).toBeNull();

    gate.resolve();
    await running;
    expect(restored).toEqual(["reconciled"]);
    expect(h.state().live).toBe(1);
  });

  it("passes the live generation to the restore", async () => {
    const generations: number[] = [];
    const h = harness({
      reconcile: async (generation: number) => {
        generations.push(generation);
      },
    });
    await h.flow.refresh();
    expect(generations).toEqual([1]);
  });

  it("skips the restore after a refused subscription but still probes", async () => {
    let reconciled = 0;
    const h = harness({
      subscribeError: shellError("HUB_UNREACHABLE", "the upgrade was refused"),
      reconcile: async () => {
        reconciled += 1;
      },
    });
    await h.flow.refresh();
    expect(h.state().live).toBeNull();
    expect(reconciled, "no snapshot without a stream to receive its terminal").toBe(0);
    expect(h.commands, "the environment probe is independent").toContain("probe_env");
    expect(h.state().diagnostic).toBe("HUB_UNREACHABLE");
    expect(h.state().lastEvent, "a refusal is not a Hub frame").toBeNull();

    // A later manual refresh retries the attachment.
    await h.flow.refresh();
    expect(h.subscribeCount()).toBe(2);
  });

  it("repaints the status line when a retry clears the attach refusal", async () => {
    let remaining = 1;
    const h = harness({
      subscribeError: () =>
        remaining-- > 0 ? shellError("HUB_UNREACHABLE", "the upgrade was refused") : undefined,
    });
    await h.flow.refresh();
    expect(h.state().diagnostic).toBe("HUB_UNREACHABLE");
    const refused = h.statuses.at(-1);
    expect(refused?.diagnostic).toBe("HUB_UNREACHABLE");

    // The retry succeeds and no Hub frame follows: the rendered line must drop
    // the old refusal now, not on the next event.
    await h.flow.refresh();
    expect(h.state().diagnostic).toBeNull();
    const cleared = h.statuses.at(-1);
    expect(cleared?.diagnostic).toBeNull();
    expect(hubStatus(cleared!.configured, cleared!.ping, cleared!.tokenError).label).not.toContain(
      "诊断",
    );
  });

  it("skips the restore when the stream ends before it becomes live", async () => {
    const gate = deferred<void>();
    let reconciled = 0;
    const h = harness({
      subscribeGate: gate.promise,
      reconcile: async () => {
        reconciled += 1;
      },
    });
    const running = h.flow.refresh();
    await h.whenCommand("subscribe_hub_events");
    // The socket reports its end while the invoke is still settling.
    h.emit("hub.disconnected");
    gate.resolve();
    await running;
    expect(h.state().live).toBeNull();
    expect(reconciled).toBe(0);
    expect(h.commands).toContain("probe_env");
  });

  it("overlapping refreshes share one subscription readiness", async () => {
    const gate = deferred<void>();
    const observed: boolean[] = [];
    const h = harness({
      subscribeGate: gate.promise,
      reconcile: async () => {
        observed.push(h.state().live !== null);
      },
    });
    const first = h.flow.refresh();
    await h.whenCommand("subscribe_hub_events");
    // A refresh clicked while the first is still attaching must not read ahead
    // of the socket it is waiting for.
    const second = h.flow.refresh();
    await Promise.resolve();
    await Promise.resolve();
    expect(observed, "no restore before the attachment").toEqual([]);
    expect(h.subscribeCount()).toBe(1);

    gate.resolve();
    await Promise.all([first, second]);
    expect(h.subscribeCount(), "one socket for overlapping refreshes").toBe(1);
    expect(observed.length).toBeGreaterThanOrEqual(1);
    expect(observed.every(Boolean), "every restore ran against the ready socket").toBe(true);
  });

  it("never reconciles while the token is unconfigured, unreadable or the Hub is unreachable", async () => {
    let calls = 0;
    const reconcile = async () => {
      calls += 1;
    };
    await harness({ configured: false, reconcile }).flow.refresh();
    await harness({ tokenError: shellError("TOKEN_UNREADABLE", "denied"), reconcile }).flow.refresh();
    await harness({ pingError: shellError("HUB_UNREACHABLE", "refused"), reconcile }).flow.refresh();
    expect(calls).toBe(0);
  });

  it("reconciles again on the refresh that reconnects after hub.disconnected", async () => {
    let calls = 0;
    const h = harness({
      reconcile: async () => {
        calls += 1;
      },
    });
    await h.flow.refresh();
    expect(calls).toBe(1);
    h.emit("hub.disconnected");
    await h.flow.refresh();
    expect(calls).toBe(2);
  });

  it("refuses a stale epoch, keeps nothing pending and retries only on refresh", async () => {
    // This document was injected epoch 1; a reload has moved the webview to 2.
    const h = harness({ epoch: 2, docEpoch: 1 });
    await h.flow.refresh();
    expect(h.epochs, "the command carries this document's injected epoch").toEqual([1]);
    expect(h.subscribeCount()).toBe(1);
    expect(h.state().diagnostic).toBe("STALE_PAGE_EPOCH");
    expect(h.state().lastEvent).toBeNull();
    expect(h.state().pending).toBe(0);
    expect(h.state().live).toBeNull();
    expect(h.unsubscribeCount(), "a refusal carries no generation to retire").toBe(0);

    // Only a later user refresh of the new document subscribes.
    h.setDocEpoch(2);
    await h.flow.refresh();
    expect(h.epochs).toEqual([1, 2]);
    expect(h.subscribeCount()).toBe(2);
    expect(h.state().live).toBe(1);
  });

  it("waits the bounded time for the injected epoch, then reports EPOCH_NOT_READY", async () => {
    vi.useFakeTimers();
    try {
      const h = harness({ docEpoch: null, epoch: 4 });
      const running = h.flow.refresh();
      await vi.advanceTimersByTimeAsync(2000);
      await running;

      expect(h.subscribeCount(), "no subscribe without an epoch").toBe(0);
      expect(h.state().pending).toBe(0);
      expect(h.state().live).toBeNull();
      expect(h.state().diagnostic).toBe("EPOCH_NOT_READY");
      expect(h.state().lastEvent).toBeNull();
      expect(h.unsubscribeCount()).toBe(0);

      // The injection lands later; a user refresh subscribes exactly once.
      h.setDocEpoch(4);
      await h.flow.refresh();
      expect(h.epochs).toEqual([4]);
      expect(h.subscribeCount()).toBe(1);
      expect(h.state().live).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("subscribes once when the epoch injection lands within the bound", async () => {
    vi.useFakeTimers();
    try {
      const h = harness({ docEpoch: null, epoch: 7 });
      const running = h.flow.refresh();
      await vi.advanceTimersByTimeAsync(100);
      expect(h.subscribeCount()).toBe(0);

      h.setDocEpoch(7);
      await vi.advanceTimersByTimeAsync(50);
      await running;
      expect(h.epochs).toEqual([7]);
      expect(h.subscribeCount()).toBe(1);
      expect(h.state().live).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retires a live subscription once and then ignores refreshes", async () => {
    const h = harness();
    await h.flow.refresh();
    expect(h.subscribeCount()).toBe(1);
    expect(h.state().live).toBe(1);

    await h.dispose();
    expect(h.unsubscribed, "only the generation this flow received").toEqual([1]);
    expect(h.state().disposed).toBe(true);

    await h.dispose();
    expect(h.unsubscribeCount(), "a second teardown is a no-op").toBe(1);

    const before = [...h.commands];
    await h.flow.refresh();
    expect(h.commands, "a refresh after dispose issues no invoke").toEqual(before);
  });

  it("stops at a teardown during the token read", async () => {
    const gate = deferred<void>();
    const h = harness({ tokenGate: gate.promise });
    const started = h.whenCommand("read_hub_token");
    const running = h.flow.refresh();
    await started;

    await h.dispose();
    gate.resolve();
    await running;
    expect(h.commands, "no ping and no subscription follow").toEqual(["read_hub_token"]);
  });

  it("stops at a teardown during the ping", async () => {
    const gate = deferred<void>();
    const h = harness({ pingGate: gate.promise });
    const started = h.whenCommand("ping_hub");
    const running = h.flow.refresh();
    await started;

    await h.dispose();
    gate.resolve();
    await running;
    expect(h.commands).toEqual(["read_hub_token", "ping_hub"]);
    expect(h.unsubscribeCount()).toBe(0);
  });

  it("waits for the pending subscribe and retires its generation once", async () => {
    const gate = deferred<void>();
    const h = harness({ subscribeGate: gate.promise });
    const started = h.whenCommand("subscribe_hub_events");
    const running = h.flow.refresh();
    await started;
    expect(h.state().pending).toBe(1);

    const disposed = h.dispose();
    expect(h.unsubscribeCount(), "dispose waits for the invoke").toBe(0);
    gate.resolve();
    await Promise.all([running, disposed]);
    expect(h.unsubscribed).toEqual([1]);
    expect(h.commands).not.toContain("probe_env");
  });

  it("stops at a teardown during the sign-in reconcile", async () => {
    const entered = deferred<void>();
    const gate = deferred<void>();
    const h = harness({
      reconcile: () => {
        entered.resolve();
        return gate.promise;
      },
    });
    const running = h.flow.refresh();
    await entered.promise;
    // The restore ran on the authenticated path, after token, ping and socket.
    expect(h.commands).toEqual(["read_hub_token", "ping_hub", "subscribe_hub_events"]);

    const disposed = h.dispose();
    gate.resolve();
    await Promise.all([running, disposed]);
    expect(h.commands, "the navigation stops the probe").not.toContain("probe_env");
    expect(h.unsubscribed).toEqual([1]);
  });

  it("never unsubscribes a rejected subscribe invoke", async () => {
    const h = harness({
      subscribeError: shellError("HUB_TOKEN_UNCONFIGURED", "the Hub token is not configured"),
    });
    await h.flow.refresh();
    expect(h.subscribeCount()).toBe(1);
    expect(h.state().live).toBeNull();

    await h.dispose();
    expect(h.unsubscribeCount()).toBe(0);
  });

  it("does not record a generation whose stream already ended", async () => {
    const gate = deferred<void>();
    const h = harness({ subscribeGate: gate.promise });
    const started = h.whenCommand("subscribe_hub_events");
    const running = h.flow.refresh();
    await started;

    // The command already spawned the task; its failed connect reports the end
    // before the invoke's reply reaches the page.
    h.emit("hub.disconnected");
    gate.resolve();
    await running;
    expect(h.state().live).toBeNull();

    await h.flow.refresh();
    expect(h.subscribeCount(), "the next refresh retries once").toBe(2);
  });

  it("keeps a newer page's subscription when an old page unsubscribes late", async () => {
    const registry = memoryRegistry();
    const oldGate = deferred<void>();
    const oldPage = harness({ registry, subscribeGate: oldGate.promise });
    const oldStarted = oldPage.whenCommand("subscribe_hub_events");
    const oldRun = oldPage.flow.refresh();
    await oldStarted;

    // The replacement page subscribes first, taking generation 2.
    const newPage = harness({ registry });
    await newPage.flow.refresh();
    expect(newPage.state().live).toBe(2);
    expect(registry.current()).toBe(2);

    const oldDisposed = oldPage.dispose();
    oldGate.resolve();
    await Promise.all([oldRun, oldDisposed]);

    expect(oldPage.state().disposed).toBe(true);
    expect(oldPage.unsubscribed, "the old page retires only its own generation").toEqual([1]);
    expect(registry.current(), "the new page's subscription survives").toBe(2);
    expect(newPage.state().live).toBe(2);
  });

  it("keeps the replacement subscription when the old page was live first", async () => {
    const registry = memoryRegistry();
    const oldPage = harness({ registry });
    await oldPage.flow.refresh();
    expect(oldPage.state().live).toBe(1);

    // The replacement page replaces generation 1 with generation 2.
    const newPage = harness({ registry });
    await newPage.flow.refresh();
    expect(newPage.state().live).toBe(2);

    await oldPage.dispose();
    expect(oldPage.unsubscribed).toEqual([1]);
    expect(registry.current(), "the old generation's unsubscribe returns false").toBe(2);
    expect(newPage.state().live).toBe(2);
  });

  it("shares one unsubscribe promise per generation and waits for it", async () => {
    const subscribeGate = deferred<void>();
    const unsubscribeGate = deferred<void>();
    const h = harness({
      subscribeGate: subscribeGate.promise,
      unsubscribeGate: unsubscribeGate.promise,
    });
    const started = h.whenCommand("subscribe_hub_events");
    const running = h.flow.refresh();
    await started;

    let settled = false;
    const disposing = h.flow.dispose().then(() => {
      settled = true;
    });
    const unsubStarted = h.whenCommand("unsubscribe_hub_events");
    subscribeGate.resolve();
    await unsubStarted;
    await Promise.resolve();
    expect(settled, "dispose waits for the shared unsubscribe it inherited").toBe(false);

    unsubscribeGate.resolve();
    await Promise.all([running, disposing]);
    expect(settled).toBe(true);
    expect(h.unsubscribeCount(), "one invoke for the one generation").toBe(1);
    expect(h.state().unsubscribed).toEqual([1]);
  });

  it("records a rejected unsubscribe and still settles", async () => {
    const h = harness({
      unsubscribeError: shellError("HUB_UNREACHABLE", "the shell is gone"),
    });
    await h.flow.refresh();
    await h.flow.dispose();
    expect(h.unsubscribeCount()).toBe(1);
    expect(h.state().unsubscribeErrors).toEqual([
      { code: "HUB_UNREACHABLE", message: "the shell is gone" },
    ]);
    expect(h.state().disposed).toBe(true);
  });

  it("runs a fresh flow normally after a dispose", async () => {
    const first = harness();
    await first.flow.refresh();
    await first.dispose();
    expect(first.state().disposed).toBe(true);

    const second = harness();
    await second.flow.refresh();
    expect(second.subscribeCount()).toBe(1);
    expect(second.commands).toContain("probe_env");
    expect(second.state().disposed).toBe(false);
  });

  it("subscribes to nothing while the token is unconfigured", async () => {
    const h = harness({ configured: false });
    await h.flow.refresh();
    expect(h.subscribeCount()).toBe(0);
  });

  it("subscribes to nothing when the token cannot be read", async () => {
    const h = harness({ tokenError: shellError("TOKEN_UNREADABLE", "cannot read /x: denied") });
    await h.flow.refresh();
    expect(h.subscribeCount()).toBe(0);
  });

  it("subscribes to nothing while the Hub is unreachable", async () => {
    const h = harness({ pingError: shellError("HUB_UNREACHABLE", "Hub unreachable: refused") });
    await h.flow.refresh();
    expect(h.subscribeCount()).toBe(0);
  });

  it("reads the timeline once per refresh, after the restore and before the probe", async () => {
    const restored: string[][] = [];
    const h = harness({
      reconcile: async () => {
        restored.push([...h.commands]);
      },
      showTimeline: () => {},
    });
    await h.flow.refresh();
    expect(restored, "the restore ran before the timeline read").toEqual([
      ["read_hub_token", "ping_hub", "subscribe_hub_events"],
    ]);
    expect(h.commands).toEqual([
      "read_hub_token",
      "ping_hub",
      "subscribe_hub_events",
      "read_foreman_timeline",
      "probe_env",
    ]);
    expect(h.commands.filter((each) => each === "read_foreman_timeline")).toHaveLength(1);
  });

  it("reports the pending timeline read and then its snapshot", async () => {
    const gate = deferred<void>();
    const outcomes: Array<TimelineOutcome | undefined> = [];
    const h = harness({
      timelineGate: gate.promise,
      showTimeline: (outcome) => outcomes.push(outcome),
    });
    const running = h.flow.refresh();
    await h.whenCommand("read_foreman_timeline");
    expect(outcomes, "the pending read is reported first").toEqual([undefined]);
    gate.resolve();
    await running;
    expect(outcomes).toEqual([undefined, { ok: true, snapshot: timelineSnapshot }]);
  });

  it("reports a rejected timeline read as a failed outcome instead of throwing", async () => {
    const outcomes: Array<TimelineOutcome | undefined> = [];
    const refusal = shellError("TIMELINE_UNAVAILABLE", "the Hub refused the read");
    const h = harness({
      timelineError: refusal,
      showTimeline: (outcome) => outcomes.push(outcome),
    });
    await h.flow.refresh();
    expect(outcomes).toEqual([undefined, { ok: false, error: refusal }]);
    expect(h.commands, "a failed read still probes the environment").toContain("probe_env");
  });

  it("reads the timeline without waiting for a live subscription", async () => {
    const outcomes: Array<TimelineOutcome | undefined> = [];
    const h = harness({
      subscribeError: shellError("HUB_UNREACHABLE", "the upgrade was refused"),
      showTimeline: (outcome) => outcomes.push(outcome),
    });
    await h.flow.refresh();
    expect(h.state().live, "no stream attached").toBeNull();
    expect(h.commands).toContain("read_foreman_timeline");
    expect(outcomes.at(-1)).toEqual({ ok: true, snapshot: timelineSnapshot });
  });

  it("paints no timeline after a teardown during the read", async () => {
    const gate = deferred<void>();
    const outcomes: Array<TimelineOutcome | undefined> = [];
    const h = harness({
      timelineGate: gate.promise,
      showTimeline: (outcome) => outcomes.push(outcome),
    });
    const running = h.flow.refresh();
    await h.whenCommand("read_foreman_timeline");

    const disposed = h.dispose();
    gate.resolve();
    await Promise.all([running, disposed]);
    expect(outcomes, "only the pending report painted").toEqual([undefined]);
    expect(h.commands, "the navigation stops the probe").not.toContain("probe_env");
  });

  it("publishes only the latest timeline read when refreshes overlap", async () => {
    const snapshotA: TimelineSnapshot = { ...timelineSnapshot, factoryName: "factory-a" };
    const snapshotB: TimelineSnapshot = {
      factoryName: "factory-b",
      records: [
        ...timelineSnapshot.records,
        {
          sequence: 2,
          occurred_at: "2026-12-05T09:42:00Z",
          kind: "reply",
          summary: 'foreman reply: "on it"',
        },
      ],
    };
    // What the webview holds: the published outcomes replayed through the real view.
    const settle = (outcomes: readonly (TimelineOutcome | undefined)[]): TimelineView => {
      let view: TimelineView = {
        state: "loading",
        busy: true,
        factoryName: null,
        records: [],
        appended: [],
      };
      for (const outcome of outcomes) view = timelineView(view, outcome);
      return view;
    };

    // The older read settles after the newer one published, by resolve and by reject.
    for (const olderFails of [false, true]) {
      const gates = [deferred<void>(), deferred<void>()];
      const outcomes: Array<TimelineOutcome | undefined> = [];
      let reads = 0;
      const h = harness({
        timeline: async () => {
          const index = reads++;
          await gates[index]!.promise;
          if (index === 0 && olderFails) throw shellError("TIMELINE_UNAVAILABLE", "late refusal");
          return index === 0 ? snapshotA : snapshotB;
        },
        showTimeline: (outcome) => outcomes.push(outcome),
      });
      const older = h.flow.refresh();
      await h.whenCommand("read_foreman_timeline");
      const newer = h.flow.refresh();
      await h.whenCommand("read_foreman_timeline");

      gates[1]!.resolve();
      await newer;
      expect(outcomes.at(-1), `older reads: ${olderFails}`).toEqual({
        ok: true,
        snapshot: snapshotB,
      });
      gates[0]!.resolve();
      await older;

      // The older settlement never reaches the view: B and its settled busy stay.
      expect(outcomes.filter((outcome) => outcome !== undefined)).toEqual([
        { ok: true, snapshot: snapshotB },
      ]);
      const view = settle(outcomes);
      expect(view.busy).toBe(false);
      expect(view.factoryName).toBe("factory-b");
      expect(view.records).toEqual(snapshotB.records);
    }
  });

  it("sends the timeline command no arguments and nothing back", async () => {
    const h = harness({ showTimeline: () => {} });
    await h.flow.refresh();

    const reads = h.invokes.filter((each) => each.command === "read_foreman_timeline");
    expect(reads).toHaveLength(1);
    expect(reads[0]!.args, "the read takes no arguments").toBeUndefined();
    // No invoke in the flow — subscribe, unsubscribe, probes included — ever
    // carries a timeline record back toward the shell.
    for (const invoke of h.invokes) {
      expect(JSON.stringify(invoke.args ?? null), invoke.command).not.toContain('"sequence"');
      expect(JSON.stringify(invoke.args ?? null), invoke.command).not.toContain('"occurred_at"');
    }
  });
});
