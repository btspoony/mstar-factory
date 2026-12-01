import { describe, expect, it } from "vitest";

import type { ProbeReport } from "@mstar-factory/hub";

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
} from "./status.ts";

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
  interface Harness {
    readonly flow: RefreshFlow;
    readonly commands: string[];
    readonly panels: ProbePanel[];
    readonly statuses: Array<{
      configured: boolean;
      ping: PingOutcome;
      tokenError: ShellError | null;
      lastEvent: string | null;
    }>;
    subscribeCount(): number;
    unsubscribeCount(): number;
    /** Resolves once the flow has issued the next `command`. */
    whenCommand(command: string): Promise<void>;
    emit(type: string): void;
    dispose(): void;
    state(): FlowState;
  }

  interface Options {
    readonly configured?: boolean;
    readonly tokenError?: ShellError;
    readonly pingError?: ShellError;
    readonly probe?: () => Promise<ProbeReport>;
    readonly tokenGate?: Promise<void>;
    readonly pingGate?: Promise<void>;
    readonly subscribeGate?: Promise<void>;
  }

  const report = (): ProbeReport => ({
    ok: true,
    probes: [{ id: "node", status: "pass", version: "1.0.0", found: true, required: "1.0.0" }],
  });

  // One controlled promise: a test decides when the probe answers.
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  function harness(options: Options = {}): Harness {
    const commands: string[] = [];
    const panels: ProbePanel[] = [];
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
      invoke: async (command) => {
        commands.push(command);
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
          case "subscribe_hub_events":
            await options.subscribeGate;
            return null;
          case "unsubscribe_hub_events":
            return null;
          default:
            throw new Error(`unexpected command: ${command}`);
        }
      },
      openChannel: (onFrame) => {
        channels.push(onFrame);
        return "channel";
      },
      showStatus: (configured, ping, tokenError, lastEvent) => {
        statuses.push({ configured, ping, tokenError, lastEvent });
      },
      showPanel: (panel) => {
        panels.push(panel);
      },
      rows: () => [],
    });
    return {
      flow,
      commands,
      panels,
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
    probe.resolve(report());
    await running;
    expect(h.panels).toHaveLength(1);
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

    await h.flow.refresh();
    expect(h.subscribeCount()).toBe(2);
  });

  it("retires a live subscription once and then ignores refreshes", async () => {
    const h = harness();
    await h.flow.refresh();
    expect(h.subscribeCount()).toBe(1);

    h.dispose();
    expect(h.unsubscribeCount()).toBe(1);
    expect(h.state().disposed).toBe(true);

    h.dispose();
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

    h.dispose();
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

    h.dispose();
    gate.resolve();
    await running;
    expect(h.commands).toEqual(["read_hub_token", "ping_hub"]);
    expect(h.unsubscribeCount()).toBe(0);
  });

  it("unsubscribes once when the page leaves during the subscribe invoke", async () => {
    const gate = deferred<void>();
    const h = harness({ subscribeGate: gate.promise });
    const started = h.whenCommand("subscribe_hub_events");
    const running = h.flow.refresh();
    await started;

    h.dispose();
    expect(h.unsubscribeCount(), "the retire waits for the invoke to settle").toBe(0);
    gate.resolve();
    await running;
    expect(h.unsubscribeCount()).toBe(1);
    expect(h.commands).not.toContain("probe_env");
  });

  it("runs a fresh flow normally after a dispose", async () => {
    const first = harness();
    await first.flow.refresh();
    first.dispose();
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
});
