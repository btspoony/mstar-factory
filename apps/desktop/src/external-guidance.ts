/**
 * The read-only guidance model for an environment that is not yet usable. It is data: copy the
 * user may act on themselves, with no opener, callback or command runner, so rendering guidance
 * can never execute anything.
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
  /** What the application will not do while the user prepares the environment. */
  readonly note: string;
}

const NOTE = "应用只读取检查结果,不会安装、升级、切换或修改你的 Node 和 DSH,也不会执行这里显示的命令。";

const RECHECK: ExternalGuidanceStep = {
  title: "回到应用重新检查",
  detail: "在外部完成准备后回到应用,选择“重新检查”;应用会重新执行一次完整的发现,旧结果不再算数。",
};

/** The manual steps for one non-usable state; the reference versions are the lock's evidence. */
export function buildEnvironmentGuidance(
  kind: ExternalGuidanceKind,
  lock: { readonly node: string; readonly dsh: string } = EXTERNAL_REFERENCE,
  availability: ExternalAvailability = UNKNOWN_AVAILABILITY,
): ExternalGuidance {
  const references = { node: lock.node, dsh: lock.dsh };

  if (kind === "missing") {
    const nodeStep: ExternalGuidanceStep = {
      title: "准备兼容的 Node",
      detail: `安装或切换到一个满足 ${DESKTOP_NODE_RANGE} 的 Node;参考版本是 ${lock.node}。`,
      command: "node --version",
    };
    const dshStep: ExternalGuidanceStep = {
      title: "准备 DSH",
      detail: `安装锁定的 DSH ${lock.dsh},并保持专用 profile 不变。`,
      command: "dsh --version",
    };
    // The search names what it did not find; a report that never named it gets copy that claims
    // neither executable is absent.
    if (availability.nodeFound === false && availability.dshFound === false) {
      return {
        kind,
        heading: "没有找到可用的 Node 和 DSH",
        references,
        note: NOTE,
        steps: [
          {
            title: "确认默认 shell 能找到两个工具",
            detail: "在终端里手动运行下面的命令,两个都能看到路径即可。",
            command: "command -v node; command -v dsh",
          },
          nodeStep,
          dshStep,
          RECHECK,
        ],
      };
    }
    if (availability.nodeFound === false) {
      return {
        kind,
        heading: "没有找到可用的 Node",
        references,
        note: NOTE,
        steps: [
          {
            title: "确认默认 shell 能找到 Node",
            detail: "在终端里手动运行下面的命令,能看到路径即可。",
            command: "command -v node",
          },
          nodeStep,
          RECHECK,
        ],
      };
    }
    if (availability.dshFound === false) {
      return {
        kind,
        heading: "没有找到可用的 DSH",
        references,
        note: NOTE,
        steps: [
          {
            title: "确认默认 shell 能找到 DSH",
            detail: "在终端里手动运行下面的命令,能看到路径即可。",
            command: "command -v dsh",
          },
          dshStep,
          RECHECK,
        ],
      };
    }
    return {
      kind,
      heading: "没有找到可用的外部运行时",
      references,
      note: NOTE,
      steps: [
        {
          title: "在一个新的默认 shell 里确认",
          detail: "启动文件可能等待输入或输出无法识别;应用不会因此猜测缺失或可用。",
          command: "command -v node; command -v dsh",
        },
        {
          title: "检查版本",
          detail: `Node 需要满足 ${DESKTOP_NODE_RANGE}(参考版本 ${lock.node});DSH 参考版本是 ${lock.dsh}。`,
          command: "node --version",
        },
        RECHECK,
      ],
    };
  }

  if (kind === "incompatible") {
    return {
      kind,
      heading: "当前选中的 Node 版本不兼容",
      references,
      note: NOTE,
      steps: [
        {
          title: "查看被选中的版本",
          detail: `应用不会替换你的选择。兼容范围是 ${DESKTOP_NODE_RANGE},参考版本是 ${lock.node}。`,
          command: "node --version",
        },
        {
          title: "用你自己的版本管理器切换",
          detail: "切换到兼容范围内已有的一版;应用不会替你切换,也不会改动你的 shell 配置。",
          command: "command -v node",
        },
        {
          title: "确认 DSH 仍然可用",
          detail: `DSH ${lock.dsh} 的 Node 兼容范围与此相同,切换到一个兼容版本后再确认。`,
          command: "dsh --version",
        },
        RECHECK,
      ],
    };
  }

  return {
    kind,
    heading: "无法确认当前环境",
    references,
    note: NOTE,
    steps: [
      {
        title: "在一个新的默认 shell 里确认",
        detail: "启动文件可能等待输入或输出无法识别;应用不会因此猜测缺失或可用。",
        command: "command -v node; command -v dsh",
      },
      {
        title: "检查版本",
        detail: `Node 需要满足 ${DESKTOP_NODE_RANGE}(参考版本 ${lock.node});DSH 参考版本是 ${lock.dsh}。`,
        command: "node --version",
      },
      RECHECK,
    ],
  };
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
  summary: "账号授权只在专用的 Foreman DSH 环境中由你本人完成；应用不会打开网页，也不会读取或保存凭据。",
  items: [
    {
      term: "专用环境",
      detail: "请在 Foreman 专用的 DSH 配置与工作区中完成授权；你日常使用的 DSH 不受影响。",
    },
    {
      term: "返回检查",
      detail: "在外部完成授权后回到这里选择「检查账号」。只有本次检查拿到的账号应答才算通过，之前的成功记录不能代替。",
    },
  ],
};
