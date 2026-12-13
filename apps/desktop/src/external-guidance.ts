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
  readonly title: string;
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
  title: "打开终端",
  detail: "按 ⌘ 空格，输入“终端”，再按回车。",
};

export const RETURN_STEP: ExternalGuidanceStep = {
  title: "回到这里",
  detail: "完成后回到应用，选择「重新检查」；应用会重新确认一次。",
};

export const RECOVERY_STEPS: readonly ExternalGuidanceStep[] = [
  {
    title: "换一个新的终端窗口",
    detail: "刚安装或切换过 Node 时，请打开一个新的终端窗口，让新的配置生效。",
  },
  RETURN_STEP,
];

/** The exact pin both DSH stages install, built from the lock they already read. */
export function dshInstallCommand(lock: { readonly dsh: string }): string {
  return `npm install -g @deepseek-ai/dsh@${lock.dsh}`;
}

export function dshInstallSteps(lock: { readonly dsh: string }): readonly ExternalGuidanceStep[] {
  return [
    TERMINAL_STEP,
    {
      title: "安装 DSH",
      detail: `DSH 负责连接 Foreman 账号。把 DSH ${lock.dsh} 安装到当前 Node 的全局目录。`,
      command: dshInstallCommand(lock),
    },
    RETURN_STEP,
  ];
}

function nodeInstallSteps(lock: { readonly node: string }): readonly ExternalGuidanceStep[] {
  return [
    TERMINAL_STEP,
    {
      title: "打开 Node.js 下载页",
      detail: `Node.js 用来运行 DSH。在终端里运行这一行，会用浏览器打开 ${lock.node} 的下载页。`,
      command: `open "https://nodejs.org/dist/v${lock.node}/"`,
    },
    {
      title: "安装下载好的安装包",
      detail: `选择 node-v${lock.node}.pkg，下载后双击，按提示完成；安装时会要求输入 Mac 密码。`,
    },
    RETURN_STEP,
  ];
}

function incompatibleNodeSteps(
  lock: { readonly node: string; readonly dsh: string },
  availability: ExternalAvailability,
): readonly ExternalGuidanceStep[] {
  const steps: ExternalGuidanceStep[] = [
    {
      title: "确认兼容范围",
      detail: `Node 需要 ${DESKTOP_NODE_RANGE}，参考版本是 ${lock.node}；当前选中的版本不在这个范围内。`,
    },
    {
      title: "切换或替换 Node.js",
      detail: `在你自己的版本管理器里切换到范围内的版本，或安装 ${lock.node} 替换当前版本。换了 Node 之后，DSH 也会在新的 Node 下运行。`,
    },
  ];
  if (availability.dshFound === true) {
    steps.push({
      title: "确认 DSH 仍然可用",
      detail: `DSH ${lock.dsh} 使用同一个 Node；切换后回到应用重新检查，DSH 需要在新版本下通过。`,
    });
  }
  steps.push(RETURN_STEP);
  return steps;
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
      heading: "更换兼容的 Node.js",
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
  summary: "账号授权在 Foreman 专用的 DSH 环境中由你本人完成。",
  items: [
    {
      term: "专用环境",
      detail: "请使用 Foreman 专用的 DSH 配置与工作区；日常使用的 DSH 不受影响。",
    },
    {
      term: "完成授权",
      detail: "按 DSH 的提示完成 DeepSeek 账号授权，账号信息由 DSH 保存。",
    },
    {
      term: "返回检查",
      detail: "回到这里选择「检查账号」；只有本次检查拿到的应答才算通过。",
    },
  ],
};
