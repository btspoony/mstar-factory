/**
 * The account stage's one external sign-in surface: `dsh web` inside the dedicated Foreman
 * target. This module builds the command a person may copy — it never runs it, never opens a
 * browser, never reads a credential and never points at another DSH home.
 *
 * The displayed command uses the standard macOS app directory through `$HOME`, so no personal
 * absolute path reaches the UI or the clipboard. When the host's real data directory is not that
 * standard location, no command is generated at all: misdirecting authorization into another
 * directory is worse than asking the person to reopen the app.
 */
import app from "../nsh.json";
import type { FactoryGuide } from "./engine-flow";
import { TERMINAL_STEP } from "./external-guidance";

export interface SignInEnvironment {
  /** `process.platform`: `"macos"` is the only supported host. */
  readonly platform: string;
  /** The host's own app data directory, `null` when it has none. */
  readonly dataDir: string | null;
  /** The account home `$HOME` expands to, `null` when the host does not expose it. */
  readonly home: string | null;
}

/** The standard macOS location this app id is assigned; one source for the check and the copy. */
export function standardDataDir(home: string): string {
  return `${home.replace(/[\\/]+$/, "")}/Library/Application Support/${app.id}`;
}

/**
 * The copyable command for `dsh web` in the dedicated target, or `null` when this build cannot
 * prove the standard data directory. The `&&` runs DSH only after entering the workspace, and
 * both the dedicated `HOME` and `DSH_HOME` are the same target the checks read.
 */
export function signInCommand(environment: SignInEnvironment): string | null {
  const { platform, dataDir, home } = environment;
  if (platform !== "macos" || dataDir === null || home === null) return null;
  if (dataDir.replace(/[\\/]+$/, "") !== standardDataDir(home)) return null;
  const target = `$HOME/Library/Application Support/${app.id}/foreman`;
  return `cd "${target}/workspace" && HOME="${target}" DSH_HOME="${target}/dsh-home" dsh web`;
}

/** The host's own facts, read at render time; tests inject their own environment instead. */
export function currentSignInEnvironment(): SignInEnvironment {
  return { platform: process.platform, dataDir: process.dataDir, home: process.env["HOME"] ?? null };
}

export const SIGN_IN_HEADING = "在浏览器中授权 Foreman 专用账号";

/** The account stage's steps when an answer says authorization is required or expired. */
export function buildSignInGuide(environment: SignInEnvironment): FactoryGuide {
  const command = signInCommand(environment);
  if (command === null) {
    return {
      title: SIGN_IN_HEADING,
      steps: [
        {
          title: "确认应用数据目录",
          detail: "应用尚未确认自己的标准数据目录，因此这里只显示恢复步骤，以免在错误的目录中授权。请退出并重新打开应用；如果仍然出现，请重新安装应用。",
        },
        {
          title: "重新检查账号",
          detail: "重新打开应用后，回到这里选择「检查账号」。",
        },
      ],
    };
  }
  return {
    title: SIGN_IN_HEADING,
    steps: [
      TERMINAL_STEP,
      {
        title: "启动专用 DSH 网页",
        detail: "复制下面这一行到终端；只有进入 Foreman 专用工作区成功时，才会启动 DSH 的网页界面。",
        command,
      },
      {
        title: "在网页中登录",
        detail: "浏览器会自动打开。打开页面里的账号菜单（或「设置 → 账户」），选择登录；在 DeepSeek 页面确认使用的是 Foreman 专用账号后完成授权。",
      },
      {
        title: "回到这里",
        detail: "授权标签页会回到本机并关闭。看到网页里已登录后，按 Ctrl+C 退出，再回到这里选择「检查账号」。",
      },
    ],
  };
}
