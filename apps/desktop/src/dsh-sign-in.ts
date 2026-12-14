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

/** The one home-parent shape the `$HOME`-based command can actually address. */
const STANDARD_HOME_PARENT = /^\/Users\/(?!\.{1,2}$)[^/]+$/;

/**
 * Whether the host named the standard macOS data directory: absolute, ending exactly in
 * `/Library/Application Support/<app id>`, and parented directly by one `/Users/<name>` home.
 * The guard accepts only that single segment because the copied command expands `$HOME`; a
 * container, relocated, root-only or dot-segment parent would authorize elsewhere. No account
 * home is read or guessed, and no other location is accepted.
 */
export function isStandardDataDir(dataDir: string): boolean {
  if (!dataDir.startsWith("/")) return false;
  const root = dataDir.replace(/[\\/]+$/, "");
  if (!root.endsWith(STANDARD_DATA_SUFFIX)) return false;
  return STANDARD_HOME_PARENT.test(root.slice(0, root.length - STANDARD_DATA_SUFFIX.length));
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

export const SIGN_IN_HEADING = "登录 Foreman 账号";

/** The account stage's steps when an answer says authorization is required or expired. */
export function buildSignInGuide(environment: SignInEnvironment): FactoryGuide {
  const command = signInCommand(environment);
  if (command === null) {
    return {
      title: SIGN_IN_HEADING,
      steps: [
        { detail: "应用数据目录位置异常，请退出并重新打开应用；若仍异常请重装。" },
        { detail: "重新打开应用后，回到这里点击「重新检查账号」。" },
      ],
    };
  }
  return {
    title: SIGN_IN_HEADING,
    steps: [
      TERMINAL_STEP,
      {
        detail: "粘贴下方命令并按回车，在独立环境中启动 DSH 登录页。",
        command,
      },
      {
        detail: "在浏览器打开登录页，经账号菜单确认 Foreman 专用账号并完成登录。",
      },
      {
        detail: "登录后回到终端按 Ctrl+C 退出，再点击「重新检查账号」。",
      },
    ],
  };
}
