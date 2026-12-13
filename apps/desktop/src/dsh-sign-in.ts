/**
 * The account stage's one external sign-in surface: `dsh web` inside the dedicated Foreman
 * target. This module builds the command a person may copy — it never runs it, never opens a
 * browser, never reads a credential and never points at another DSH home.
 *
 * The host does not grant `HOME` to an app, so this module never reads it. It only proves that
 * the host's app data directory is the standard absolute macOS location for this bundle id;
 * the copied command uses the literal `$HOME` that the person's own Terminal expands. A data
 * directory outside that shape generates no command at all: misdirecting authorization into
 * another directory is worse than asking the person to reopen the app.
 */
import app from "../nsh.json";
import type { FactoryGuide } from "./engine-flow";
import { TERMINAL_STEP } from "./external-guidance";

export interface SignInEnvironment {
  /** `process.platform`: `"macos"` is the only supported host. */
  readonly platform: string;
  /** The host's own app data directory, `null` when it has none. */
  readonly dataDir: string | null;
}

/** The suffix NSH assigns to this app id under the macOS application-support directory. */
export const STANDARD_DATA_SUFFIX = `/Library/Application Support/${app.id}`;

/**
 * Whether the host named the standard macOS data directory: absolute, and ending exactly in
 * `/Library/Application Support/<app id>` after one non-empty parent segment. No account home is
 * read or guessed, and no other location is accepted.
 */
export function isStandardDataDir(dataDir: string): boolean {
  if (!dataDir.startsWith("/")) return false;
  const root = dataDir.replace(/[\\/]+$/, "");
  if (!root.endsWith(STANDARD_DATA_SUFFIX)) return false;
  const parent = root.slice(0, root.length - STANDARD_DATA_SUFFIX.length);
  return parent.startsWith("/") && parent.length > 1;
}

/**
 * The copyable command for `dsh web` in the dedicated target, or `null` when this build cannot
 * prove the standard data directory. A subshell keeps the person's own cwd and variables intact;
 * inside it, `$PWD` expands once so `HOME` and `DSH_HOME` name the same dedicated target, and the
 * `&&` chain runs DSH only after entering the workspace.
 */
export function signInCommand(environment: SignInEnvironment): string | null {
  const { platform, dataDir } = environment;
  if (platform !== "macos" || dataDir === null || !isStandardDataDir(dataDir)) return null;
  const target = `$HOME/Library/Application Support/${app.id}/foreman`;
  return `(cd "${target}" && export HOME="$PWD" DSH_HOME="$PWD/dsh-home" && cd workspace && dsh web)`;
}

/** The host's own facts, read at render time; tests inject their own environment instead. */
export function currentSignInEnvironment(): SignInEnvironment {
  return { platform: process.platform, dataDir: process.dataDir };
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
          detail: "应用的数据目录不在标准位置，因此这里只显示恢复步骤，以免在错误的目录中授权。请退出并重新打开应用；如果仍然出现，请重新安装应用。",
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
        detail: "复制下面这一行到终端；括号只在这次运行中生效，不会改变你原来的目录和环境。",
        command,
      },
      {
        title: "在网页中登录",
        detail: "网页界面启动后，如果浏览器没有自动打开，请按终端提示的地址在浏览器中打开；然后打开页面里的账号菜单或账户设置，选择登录，确认使用的是 Foreman 专用账号后完成授权。",
      },
      {
        title: "回到这里",
        detail: "看到网页里已登录后，回到终端按 Ctrl+C 退出，再回到这里选择「检查账号」。",
      },
    ],
  };
}
