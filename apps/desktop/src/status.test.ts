import { describe, expect, it } from "vitest";

import type { ProbeReport } from "@mstar-factory/hub";

import {
  hubStatus,
  isShellError,
  probeError,
  probeRows,
  type PingOutcome,
  type ShellError,
} from "./status.ts";

const shellError = (code: string, message: string): ShellError => ({ code, message });

describe("hubStatus", () => {
  const online: PingOutcome = { ok: true, origin: "127.0.0.1:4270" };

  it("shows 未配置 while the token is missing, even when the Hub answers", () => {
    expect(hubStatus(false, online)).toEqual({ label: "未配置", tone: "pending" });
  });

  it("shows 在线 with the origin the ping answered on", () => {
    expect(hubStatus(true, online)).toEqual({ label: "在线 127.0.0.1:4270", tone: "ok" });
  });

  it("shows 离线 on HUB_UNREACHABLE", () => {
    const ping: PingOutcome = {
      ok: false,
      error: shellError("HUB_UNREACHABLE", "Hub unreachable: connection refused"),
    };
    expect(hubStatus(true, ping)).toEqual({ label: "离线", tone: "error" });
  });

  it("renders any other shell error verbatim in the status line", () => {
    const ping: PingOutcome = {
      ok: false,
      error: shellError("TOKEN_UNREADABLE", "cannot read /x/hub.token: permission denied"),
    };
    expect(hubStatus(true, ping)).toEqual({
      label: "cannot read /x/hub.token: permission denied",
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

describe("isShellError", () => {
  it("narrows serialized shell errors and rejects anything else", () => {
    expect(isShellError({ code: "X", message: "y" })).toBe(true);
    expect(isShellError("HUB_UNREACHABLE")).toBe(false);
    expect(isShellError({ code: 1, message: "y" })).toBe(false);
    expect(isShellError(null)).toBe(false);
  });
});
