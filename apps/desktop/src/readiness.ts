/** What the Hub's Settings tells a person: the updater and start-at-login
 * states in plain Chinese, and the one action each state offers. The host
 * diagnostics this module once reported are gone from the product; the file
 * keeps its path because the desktop CI entry runs this module's test. */
import type { Accessor } from "nsh";
import type { LoginState } from "./login";
import type { RollbackStatus, UpdaterState } from "./updater";

/** The Settings controls the update copy drives; App and the update probes
 * pass the controller's real callbacks. */
export interface HubUpdaterProps {
  readonly updater: Accessor<UpdaterState>;
  readonly onCheckUpdate: () => void;
  readonly onDownloadUpdate: () => void;
  readonly onRestartToUpdate: () => void;
  readonly onSettleUpdate: () => void;
  readonly onWithdrawUpdate: () => void;
}

export const LOGIN_TEXT: Record<LoginState, string> = {
  pending: "读取中",
  applying: "正在应用",
  on: "已开启",
  off: "已关闭",
  unavailable: "不可用",
};

/** The one start-at-login action: it names the change, and it is usable only
 * once the system answered with a state a toggle can leave. */
export function loginToggle(state: LoginState): { label: string; enabled: boolean } {
  return {
    label: state === "on" ? "关闭开机启动" : "开启开机启动",
    enabled: state === "on" || state === "off",
  };
}

/** What the update line says, per state: the version when there is one, and
 * no raw refusal code or host reason. */
export function updateText(updater: UpdaterState): string {
  switch (updater.status) {
    case "idle":
      return updater.updateVersion ? `新版本 ${updater.updateVersion} 已下载，重启后完成安装。` : "尚未检查更新。";
    case "checking":
      return "正在检查更新…";
    case "available":
      return updater.updateVersion ? `发现新版本 ${updater.updateVersion}。` : "发现新版本。";
    case "downloading": {
      if (!updater.total) return "正在下载更新…";
      const percent = Math.min(100, Math.round(((updater.received ?? 0) / updater.total) * 100));
      return `正在下载更新 ${percent}%。`;
    }
    case "ready":
      return "更新已下载，重启后完成安装。";
    case "deferred":
      return "更新已就绪，完成手头工作后即可安装。";
    case "installing":
      return "正在安装，应用即将重启。";
    case "verifying":
      return "正在确认安装结果…";
    case "error":
      if (updater.recovery === "cancel") return "更新未完成，自动清理也未完成。";
      if (updater.recovery === "settle") return "更新结果尚未确认。";
      return "更新未完成。";
  }
}

export interface UpdateAction {
  readonly label: string;
  readonly run: (updater: HubUpdaterProps) => void;
}

/** The one action a state offers; busy states offer none. */
export function updateAction(updater: UpdaterState): UpdateAction | null {
  if (updater.status === "error") {
    if (updater.recovery === "settle") {
      return { label: "重新确认更新", run: (shell) => void shell.onSettleUpdate() };
    }
    if (updater.recovery === "cancel") {
      return { label: "重试撤回", run: (shell) => void shell.onWithdrawUpdate() };
    }
    return { label: "检查更新", run: (shell) => void shell.onCheckUpdate() };
  }
  switch (updater.status) {
    case "idle":
      return updater.updateVersion
        ? { label: "立即重启安装", run: (shell) => void shell.onRestartToUpdate() }
        : { label: "检查更新", run: (shell) => void shell.onCheckUpdate() };
    case "available":
      return { label: "下载更新", run: (shell) => void shell.onDownloadUpdate() };
    case "ready":
    case "deferred":
      return { label: "立即重启安装", run: (shell) => void shell.onRestartToUpdate() };
    default:
      return null;
  }
}

/** The preserved trial report, in plain Chinese: no internal paths. */
export function rollbackText(rollback: RollbackStatus | null): string | null {
  if (rollback === null || rollback.status === "idle") return null;
  if (rollback.status === "pending") {
    return rollback.cancelled ? "上次更新已取消。" : "上次更新正在确认。";
  }
  if (rollback.restored === false) return "上次更新未成功，恢复尚未完成。";
  if (rollback.restored === null) return "上次更新未成功，恢复结果待确认。";
  return rollback.previousVersion
    ? `上次更新未成功，已恢复到 ${rollback.previousVersion}。`
    : "上次更新未成功，已恢复到原来的版本。";
}
