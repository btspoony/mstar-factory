/**
 * The read-only guidance model for an environment that is not yet usable. It is data: copy the
 * user may act on themselves, with no opener, callback or command runner, so rendering guidance
 * can never execute anything. Only the first blocker gets steps: a missing Node comes before a
 * missing DSH, and nothing sends a person toward DSH while Node still cannot run it.
 */
import releaseLock from "../../../packages/hub/src/release-lock.json";
import { DESKTOP_NODE_RANGE } from "./node-check";

/** The Hub release lock is the one pin evidence; the console reads it instead of restating it, so
 * a re-pin cannot leave the guidance naming a retired runtime. */
export const EXTERNAL_REFERENCE = { node: releaseLock.node, dsh: releaseLock.dsh } as const;

export type ExternalGuidanceKind = "missing" | "incompatible" | "unverified";

/** What the search answered about each executable; `null` when the report never named it. */
export interface ExternalAvailability {
  readonly nodeFound: boolean | null;
  readonly dshFound: boolean | null;
}

const UNKNOWN_AVAILABILITY: ExternalAvailability = { nodeFound: null, dshFound: null };

export interface ExternalGuidanceStep {
  readonly detail: string;
  /** A line the user may copy into their own terminal; the application only displays it. */
  readonly command?: string;
}

export interface ExternalGuidance {
  readonly kind: ExternalGuidanceKind;
  readonly heading: string;
  readonly steps: readonly ExternalGuidanceStep[];
  readonly references: { readonly node: string; readonly dsh: string };
}

export const TERMINAL_STEP: ExternalGuidanceStep = {
  detail: "按 ⌘ 空格，输入「终端」，按回车。",
};

export const RETURN_STEP: ExternalGuidanceStep = {
  detail: "装好后回到晨星工厂，自动复检。",
};

export const RECOVERY_STEPS: readonly ExternalGuidanceStep[] = [
  { detail: "若刚安装或切换过组件，请新开终端使其生效。" },
  { detail: "回到晨星工厂，点击「重新检查」。" },
];

/** The exact pin both DSH stages install, built from the lock they already read. */
export function dshInstallCommand(lock: { readonly dsh: string }): string {
  return `npm install -g @deepseek-ai/dsh@${lock.dsh}`;
}

export function dshInstallSteps(lock: { readonly dsh: string }): readonly ExternalGuidanceStep[] {
  return [
    TERMINAL_STEP,
    {
      detail: `粘贴下方命令，按回车全局安装 DSH ${lock.dsh}。`,
      command: dshInstallCommand(lock),
    },
    RETURN_STEP,
  ];
}

function nodeInstallSteps(lock: { readonly node: string }): readonly ExternalGuidanceStep[] {
  return [
    TERMINAL_STEP,
    {
      detail: `粘贴下方命令，按回车打开 Node.js ${lock.node} 下载页。`,
      command: `open "https://nodejs.org/dist/v${lock.node}/"`,
    },
    {
      detail: `下载 node-v${lock.node}.pkg 并双击安装（需输入 Mac 密码）。`,
    },
    RETURN_STEP,
  ];
}

function incompatibleNodeSteps(
  lock: { readonly node: string; readonly dsh: string },
  availability: ExternalAvailability,
): readonly ExternalGuidanceStep[] {
  const detail =
    availability.dshFound === true
      ? `将 Node.js 切换或替换为 ${DESKTOP_NODE_RANGE}（参考 ${lock.node}）；替换后 DSH ${lock.dsh} 也会改用新 Node。`
      : `将 Node.js 切换或替换为 ${DESKTOP_NODE_RANGE}（参考 ${lock.node}）；新版本会替换当前环境。`;
  return [{ detail }, { detail: "切换后回到晨星工厂，自动复检。" }];
}

/** The manual steps for one non-usable state; the reference versions are the lock's evidence. */
export function buildEnvironmentGuidance(
  kind: ExternalGuidanceKind,
  lock: { readonly node: string; readonly dsh: string } = EXTERNAL_REFERENCE,
  availability: ExternalAvailability = UNKNOWN_AVAILABILITY,
): ExternalGuidance {
  const references = { node: lock.node, dsh: lock.dsh };

  if (kind === "missing") {
    // The search names what it did not find; a report that never named it gets recovery copy that
    // claims neither executable is absent.
    if (availability.nodeFound === false) {
      return { kind, heading: "安装 Node.js", references, steps: nodeInstallSteps(lock) };
    }
    if (availability.dshFound === false) {
      return { kind, heading: "安装 DSH", references, steps: dshInstallSteps(lock) };
    }
    return { kind, heading: "重新确认环境", references, steps: RECOVERY_STEPS };
  }

  if (kind === "incompatible") {
    return {
      kind,
      heading: "更换 Node.js",
      references,
      steps: incompatibleNodeSteps(lock, availability),
    };
  }

  return { kind, heading: "重新确认环境", references, steps: RECOVERY_STEPS };
}

/**
 * Read-only explanations of the external setup the user performs themselves. Nothing here opens a
 * browser or a terminal, and nothing asks for a credential value.
 */

export interface AccountGuidanceItem {
  readonly term: string;
  readonly detail: string;
}

export interface AccountGuidance {
  readonly summary: string;
  readonly items: readonly AccountGuidanceItem[];
}

/** Where account authorization happens, and what the application does not own. */
export const ACCOUNT_EXTERNAL_GUIDANCE: AccountGuidance = {
  summary: "请在 Foreman 专用的 DSH 环境中完成账号授权。",
  items: [
    {
      term: "专用环境",
      detail: "使用 Foreman 专用的 DSH 配置与工作区。",
    },
    {
      term: "完成授权",
      detail: "在 DSH 中完成 DeepSeek 账号登录。",
    },
    {
      term: "返回检查",
      detail: "回到晨星工厂点击「检查账号」。",
    },
  ],
};
