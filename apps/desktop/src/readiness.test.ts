import { expect, test } from "nsh/test";
import type { RollbackStatus, UpdaterState, UpdaterStatus } from "./updater";
import {
  LOGIN_TEXT,
  loginToggle,
  rollbackText,
  updateAction,
  updateText,
  type HubUpdaterProps,
} from "./readiness";

const state = (patch: Partial<UpdaterState> = {}): UpdaterState => ({
  status: "idle",
  lock: null,
  updateVersion: null,
  received: null,
  total: null,
  code: null,
  reason: null,
  rollback: null,
  recovery: null,
  recoveryCode: null,
  recoveryReason: null,
  ...patch,
});

const rollback = (patch: Partial<RollbackStatus> = {}): RollbackStatus => ({
  status: "rolled-back",
  target: null,
  previousVersion: null,
  previousBuild: null,
  backup: null,
  healthVersion: null,
  helperRunning: false,
  cancelled: false,
  failedCopy: "/tmp/mstar/updates/App.app.failed-1",
  restored: true,
  ...patch,
});

const calls = () => {
  const seen: string[] = [];
  const updater: HubUpdaterProps = {
    updater: () => state(),
    onCheckUpdate: () => seen.push("check"),
    onDownloadUpdate: () => seen.push("download"),
    onRestartToUpdate: () => seen.push("restart"),
    onSettleUpdate: () => seen.push("settle"),
    onWithdrawUpdate: () => seen.push("withdraw"),
  };
  return { seen, updater };
};

test("start-at-login names the change and stays disabled until the system answered", () => {
  expect(loginToggle("on")).toEqual({ label: "关闭开机启动", enabled: true });
  expect(loginToggle("off")).toEqual({ label: "开启开机启动", enabled: true });
  for (const pending of ["pending", "applying", "unavailable"] as const) {
    expect(loginToggle(pending).enabled).toBe(false);
  }
  expect(Object.keys(LOGIN_TEXT).sort()).toEqual(["applying", "off", "on", "pending", "unavailable"]);
});

test("every update state says what is happening in Chinese, with no raw refusal", () => {
  const lines = [
    updateText(state()),
    updateText(state({ status: "checking" })),
    updateText(state({ status: "available", updateVersion: "0.2.0" })),
    updateText(state({ status: "downloading", received: 40, total: 100 })),
    updateText(state({ status: "downloading", received: 40, total: null })),
    updateText(state({ status: "ready", updateVersion: "0.2.0" })),
    updateText(state({ status: "deferred", updateVersion: "0.2.0" })),
    updateText(state({ status: "installing" })),
    updateText(state({ status: "verifying" })),
    updateText(state({ status: "error", code: "ERR_REPLACE_FAILED", reason: "the bundle could not be replaced" })),
    updateText(state({ status: "error", recovery: "cancel", recoveryCode: "WITHDRAW_REFUSED" })),
    updateText(state({ status: "error", recovery: "settle", code: "PENDING_TARGET_MISMATCH" })),
  ];
  expect(lines).toContain("正在下载更新 40%。");
  expect(lines).toContain("正在下载更新…");
  expect(lines.some((line) => line.includes("0.2.0"))).toBe(true);
  const text = lines.join("\n");
  expect(text).not.toMatch(/ERR_|WITHDRAW_|HUB_|PENDING_|the bundle|\/tmp|update|rollback|Host|Not migrated/i);
});

test("an idle state that kept the downloaded update restarts instead of checking again", () => {
  const { seen, updater } = calls();
  expect(updateAction(state())?.label).toBe("检查更新");
  const retained = updateAction(state({ updateVersion: "0.2.0" }));
  expect(retained?.label).toBe("立即重启安装");
  retained?.run(updater);
  expect(seen).toEqual(["restart"]);
});

test("each actionable state offers exactly one action and busy states offer none", () => {
  const { seen, updater } = calls();
  const press = (status: UpdaterStatus, expected: string) => {
    const action = updateAction(state({ status, updateVersion: status === "available" || status === "ready" ? "0.2.0" : null }));
    expect(action).not.toBeNull();
    action!.run(updater);
    expect(seen.pop()).toBe(expected);
  };
  press("idle", "check");
  press("available", "download");
  press("ready", "restart");
  press("deferred", "restart");
  for (const busy of ["checking", "downloading", "installing", "verifying"] as const) {
    expect(updateAction(state({ status: busy }))).toBeNull();
  }
});

test("each failure offers the recovery it actually needs", () => {
  const { seen, updater } = calls();
  const settle = updateAction(state({ status: "error", recovery: "settle" }));
  expect(settle?.label).toBe("重新确认更新");
  settle?.run(updater);
  const cancel = updateAction(state({ status: "error", recovery: "cancel" }));
  expect(cancel?.label).toBe("重试撤回");
  cancel?.run(updater);
  const plain = updateAction(state({ status: "error", code: "ERR_DOWNLOAD" }));
  expect(plain?.label).toBe("检查更新");
  plain?.run(updater);
  expect(seen).toEqual(["settle", "withdraw", "check"]);
});

test("the preserved trial report stays honest and carries no internal path", () => {
  expect(rollbackText(null)).toBeNull();
  expect(rollbackText(rollback({ status: "idle" }))).toBeNull();
  expect(rollbackText(rollback({ status: "pending", cancelled: true }))).toBe("上次更新已取消。");
  expect(rollbackText(rollback({ status: "pending" }))).toBe("上次更新正在确认。");
  expect(rollbackText(rollback({ restored: true, previousVersion: "0.1.0" }))).toBe(
    "上次更新未成功，已恢复到 0.1.0。",
  );
  expect(rollbackText(rollback({ restored: true }))).toBe("上次更新未成功，已恢复到原来的版本。");
  expect(rollbackText(rollback({ restored: false }))).toBe("上次更新未成功，恢复尚未完成。");
  expect(rollbackText(rollback({ restored: null }))).toBe("上次更新未成功，恢复结果待确认。");

  const all = [
    rollbackText(rollback({ status: "pending" })),
    rollbackText(rollback({ restored: true })),
    rollbackText(rollback({ restored: false })),
    rollbackText(rollback({ restored: null })),
  ].join("\n");
  expect(all).not.toMatch(/\/tmp|App\.app|failed-1|helper|pending|rolled-back/);
});

test("no Settings copy exposes a login or update state as a bare code", () => {
  const copy = [
    ...Object.values(LOGIN_TEXT),
    ...(["idle", "checking", "available", "downloading", "ready", "deferred", "installing", "verifying"] as const).map(
      (status) => updateText(state({ status })),
    ),
  ].join("\n");
  expect(copy).not.toMatch(/ERR_|HUB_|I-\d{3,}|UPDATER_|unavailable|pending|Hub|Not migrated/i);
  for (const text of Object.values(LOGIN_TEXT)) {
    expect(text.length).toBeGreaterThan(0);
    expect(text).not.toContain(":");
  }
});
