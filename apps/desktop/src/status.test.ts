import { describe, expect, it } from "vitest";

import type { ProbeReport } from "@mstar-factory/hub";

import {
  hubStatus,
  isShellError,
  probeError,
  probePanel,
  probeRows,
  toShellError,
  type PingOutcome,
  type ProbeRow,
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
